const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();

// ============ 优惠券集合 ============
// 一张券码一条文档：
//   _id        **归一化（大写）后的券码** —— 主键。顾客手输的大小写可能不同，
//              归一化之后是同一个码，查询就只是主键查找，不用建任何索引。
//   code       原始**大小写混合**的券码（给顾客看、给化妆师念的那一串）
//   amount     面额（元）
//   expireDate 到期日 'YYYY-MM-DD'，'' = 长期有效
//   active     是否可用（停用的码不能兑换）
//   redeemed   **是否已被兑换**（布尔）——「未兑换」就是 redeemed === false
//   usedBy     兑换者的 openid（仅在 redeemed === true 时有意义）
//   usedTime   兑换时间
//
// 一张券只能被兑换一次（redeemed 由 false 变成 true）。所以「谁拿到了哪张券」
// 不需要第二个集合：顾客的券 = usedBy 等于自己 openid 的那些文档。
// ⚠️ 「未兑换」用**布尔字段**表达，**不用「usedBy === ''」这种空字符串哨兵**：
// 空字符串等值匹配在云数据库里的行为不在文档承诺范围内，拿它当查询条件
// 一旦不匹配就是「券全都不见了」这种静默故障。布尔等值匹配是标准行为，稳。
// ⚠️ openid 绝不返回给客户端，回给客户端的只有 redeemed 这一个布尔值。
const COLLECTION = 'coupons';

// 单页最多返回多少张券。顾客手里的券不会超过这个数。
const MAX_LIST = 100;

// ============ 界面语言 ============
// 客户端每次调用都带 lang。不认识的一律中文 —— 老版本客户端不带这个字段，
// 老版本云函数也不认识它，两个方向的失败模式都是「显示中文」，不会出错。
function normalizeLang(l) {
  return l === 'en' ? 'en' : 'zh';
}

const MSG = {
  zh: {
    emptyCode: '请输入优惠券码',
    notFound: '优惠券码不存在',
    inactive: '该优惠券码已停用',
    expired: '该优惠券码已过期',
    used: '该优惠券码已被使用',
    alreadyMine: '你已经兑换过这张优惠券了',
    ok: '兑换成功',
    empty: '还没有优惠券，输入券码兑换一张吧 🌸',
    serverError: (e) => '服务器错误：' + e,
    collectionMissing: '数据库集合 coupons 不存在，请打开云开发控制台 → 数据库 → 新建集合，集合名填 coupons，然后重新部署本云函数。',
  },
  en: {
    emptyCode: 'Please enter a coupon code',
    notFound: 'Coupon code not found',
    inactive: 'This coupon code has been disabled',
    expired: 'This coupon code has expired',
    used: 'This coupon code has already been used',
    alreadyMine: 'You have already redeemed this coupon',
    ok: 'Redeemed',
    empty: 'No coupons yet — enter a code to get one 🌸',
    serverError: (e) => 'Server error: ' + e,
    collectionMissing: 'Database collection coupons does not exist. Open the Cloud console → Database → create a collection named coupons, then redeploy this function.',
  },
};

// ============ 身份 ============
// 顾客的身份只有 openid，且只从服务端上下文取 —— **绝不从 event 里取**，
// 否则谁都能传别人的 openid 把券领走。
// 与 createBooking 的 currentOpenid 一致：优先官方 API，回退 main 的 context 参数。
function currentOpenid(context) {
  let wxCtx = {};
  try {
    wxCtx = typeof cloud.getWXContext === 'function' ? cloud.getWXContext() : {};
  } catch (e) {
    wxCtx = {};
  }
  return (wxCtx && wxCtx.OPENID) || (context && context.OPENID) || null;
}

// 云函数运行时区不保证是东八区，统一按 UTC+8 算「今天」
function beijingToday() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// 券码归一化：去空白 + 转大写。与 adminCoupons 生成时用的 _id 是同一套规则。
function normalizeCode(v) {
  return String(v == null ? '' : v).trim().toUpperCase();
}

// 集合不存在时把 -502005 翻译成一句能照做的提示
function isCollectionMissing(err) {
  const msg = String((err && (err.errMsg || err.message)) || '');
  return msg.includes('-502005') || msg.includes('collection not exists');
}

// 回给客户端的形状。刻意**不含 usedBy**（那是 openid，不该出服务端）。
function toCouponDoc(doc) {
  const d = doc || {};
  return {
    _id: d._id || '',
    code: d.code || d._id || '',
    amount: Number(d.amount) || 0,
    expireDate: d.expireDate || '',
    // redeemed 以 **usedBy** 为准：老券文档上没有 redeemed 字段（那时是拿 usedBy
    // 推出来的），只看 redeemed 会把「已兑换」的老券说成「没兑换」
    redeemed: !!(d.redeemed || d.usedBy),
    // spent = 这张券已经被用掉（用在哪一单上了）。预约时只有 spent === false 的券能用
    spent: !!d.spent,
    usedTime: d.usedTime || null,
    // 券是什么时候被用掉的（「已使用」那一档按它排序：最近用掉的排最前）
    spentTime: d.spentTime || null,
  };
}

exports.main = async (event, context) => {
  const action = (event && event.action) || 'list';
  const lang = normalizeLang(event && event.lang);
  const msg = MSG[lang];

  const openid = currentOpenid(context);
  if (!openid) {
    console.error('coupons: 未取到 openid');
    return {
      success: false,
      code: 'NO_OPENID',
      message: '服务端未获取到用户身份（openid 为空）。'
        + '请确认：①微信开发者工具右上角已登录微信账号；'
        + '②本云函数已重新部署到小程序 app.js 中配置的那个云环境。',
    };
  }

  try {
    // ===== 我的券 =====
    if (action === 'list') {
      let res;
      try {
        // 只按单字段查（usedBy），**不 orderBy 别的字段**：where 之后再按另一个
        // 字段排序会要求建复合索引，而索引得手工在控制台建。
        // 排序在客户端做（金额 / 到期时间两个维度都由顾客自己选）。
        // usedBy 存的是 openid（非空字符串），等值匹配是标准行为，稳。
        res = await db.collection(COLLECTION).where({ usedBy: openid }).limit(MAX_LIST).get();
      } catch (err) {
        if (isCollectionMissing(err)) return { success: false, message: msg.collectionMissing };
        throw err;
      }
      return {
        success: true,
        coupons: (res.data || []).map(toCouponDoc),
      };
    }

    // ===== 用券码兑换 =====
    if (action === 'redeem') {
      const id = normalizeCode(event.code);
      if (!id) return { success: false, message: msg.emptyCode };

      let doc = null;
      try {
        const r = await db.collection(COLLECTION).doc(id).get();
        doc = (r && r.data) || null;
      } catch (err) {
        if (isCollectionMissing(err)) return { success: false, message: msg.collectionMissing };
        // 文档不存在（-502003）与集合不存在长得不一样，这里统一当成「没有这张券」
        const text = String((err && (err.errMsg || err.message)) || '');
        if (text.includes('-502003') || /not exist/i.test(text)) {
          return { success: false, message: msg.notFound };
        }
        throw err;
      }
      if (!doc) return { success: false, message: msg.notFound };
      if (doc.active === false) return { success: false, message: msg.inactive };
      if (doc.expireDate && doc.expireDate < beijingToday()) {
        return { success: false, message: msg.expired };
      }
      // 「有没有被领走」以 **usedBy** 为准（老券文档上没有 redeemed 字段，
      // 只看 redeemed 会把已领走的老券当成还能领的）
      if (doc.redeemed || doc.usedBy) {
        // 自己的券重复兑换 → 说清楚；别人的券 → 说「已被使用」，不泄露是谁的
        return {
          success: false,
          code: doc.usedBy === openid ? 'ALREADY_MINE' : 'USED',
          message: doc.usedBy === openid ? msg.alreadyMine : msg.used,
        };
      }

      // 老券可能没有 redeemed / spent 这两个字段（它们是后来才加的）。
      // 缺字段的话 where({redeemed:false}) 永远匹配不上 → 券会被判成「已被使用」。
      // 先补齐再做原子占用。
      const patch = {};
      if (doc.redeemed === undefined) patch.redeemed = false;
      if (doc.spent === undefined) patch.spent = false;
      if (Object.keys(patch).length) {
        try {
          await db.collection(COLLECTION).doc(id).update({ data: patch });
        } catch (e) {
          console.warn('补写优惠券字段失败', id, e.message);
        }
      }

      // 原子占用：条件里带上 redeemed:false，两个人同时兑换同一个码只有一个能成功。
      // 不能「先查后写」——两个请求会都查到未兑换，然后都写进去。
      // （条件只用 _id + redeemed 两个字段，跟 adminCosmetics 的扣减一个写法，
      //   不用 where + orderBy 那种可能要新建复合索引的组合。）
      // 顺带把 spent 写成 false：券刚领到手时肯定还没被用掉，
      // 这个字段必须**存在**，否则预约时 where({spent:false}) 匹配不上，券会锁死。
      const res = await db.collection(COLLECTION).where({
        _id: id,
        redeemed: false,
      }).update({
        data: { redeemed: true, usedBy: openid, usedTime: db.serverDate(), spent: false },
      });
      if (!res || !res.stats || res.stats.updated !== 1) {
        return { success: false, code: 'USED', message: msg.used };
      }

      return {
        success: true,
        message: msg.ok,
        coupon: toCouponDoc({ ...doc, redeemed: true, usedBy: openid }),
      };
    }

    return { success: false, message: '无效操作' };
  } catch (err) {
    console.error('coupons error:', err);
    const message = isCollectionMissing(err) ? msg.collectionMissing : msg.serverError(err.message);
    return { success: false, message };
  }
};
