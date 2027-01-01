const cloud = require('wx-server-sdk');
const crypto = require('crypto');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();

// ============ 优惠券集合 ============
// 与顾客端 coupons 云函数共用同一个集合（各抄一份约定，见 CLAUDE.md）：
//   _id        **归一化（大写）后的券码** —— 主键。生成时把原始码大写后当 _id，
//              这样顾客手输时大小写不同也能对上，而且只是主键查找，不用建索引。
//   code       原始**大小写混合**的券码 —— 化妆师念给顾客、顾客看到的那一串
//   amount     面额（元）
//   expireDate 到期日 'YYYY-MM-DD'，'' = 长期有效
//   active     是否可用
//   redeemed   **是否已被兑换**（布尔）——「未兑换」就是 redeemed === false
//   usedBy     兑换者的 openid（仅在 redeemed === true 时有意义）
//   usedTime   兑换时间
//
// ⚠️ 「未兑换」用**布尔字段** redeemed 表达，**不用「usedBy === ''」这种空字符串哨兵**：
// 空字符串等值匹配在云数据库里的行为不在文档承诺范围内，拿它当查询条件
// 一旦不匹配就是「券全都不见了」这种静默故障。布尔等值匹配是标准行为，稳。
const COLLECTION = 'coupons';

const MAX_AMOUNT = 99999;
const CODE_LEN = 10;

// ============ 评价送券策略 ============
// 一篇文档 '_id=review_reward'（集合 couponPolicy）：
//   enabled   现在开没开 —— 评价**那一刻**的状态关了就不送
//   amount    统一面额（元）—— 所有人一样，不搞抽奖
//   days      券的有效期（天）
//   history   每次开关都记一笔 {date, on} —— 用来判断「某一单化妆那天功能开没开」
//   updateTime
//
// 为什么要有 history：规则是「送券功能打开**后的化妆**才给送」。
// 只看当前开关，1月1日（关着）化的妆、1月5日（开着）才评价，会被误送；
// 有了 history 就能按**服务日期**回看那天的开关状态。
const POLICY_COLLECTION = 'couponPolicy';
const POLICY_DOC_ID = 'review_reward';
const MAX_POLICY_DAYS = 3650;
const MAX_HISTORY = 50;
// 策略还没设置过时用的默认值（功能默认是**关**的）
const DEFAULT_POLICY = { enabled: false, amount: 10, days: 30, history: [] };

// ============ 管理令牌校验（与 adminLogin 签发逻辑保持一致）============
const TOKEN_SECRET = process.env.TOKEN_SECRET || 'makeup-miniprogram-token-secret-v1';

function verifyAdmin(event, context) {
  const token = event && event.token;
  if (!token || typeof token !== 'string') return false;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expect = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex');
  const given = Buffer.from(sig, 'utf8');
  const expectBuf = Buffer.from(expect, 'utf8');
  if (given.length !== expectBuf.length || !crypto.timingSafeEqual(given, expectBuf)) return false;
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch (e) {
    return false;
  }
  return !!data && typeof data.exp === 'number' && Date.now() <= data.exp;
}
// ================================================================

// ---- 券码字符集 ----
// 大小写字母 + 数字，但**剔掉了容易看错的几个**（0/O、1/I/l/o）：
// 券码是要顾客照着敲进去的，少一个「O 还是 0」的歧义就少一批输错的码。
// 56 个字符 × 10 位 ≈ 58 bit 熵，撞码概率可以忽略。
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnpqrstuvwxyz';
const DIGIT = '23456789';
const ALPHABET = UPPER + LOWER + DIGIT;

// 生成 10 位大小写+数字混合的券码。
// 尽量随机，但**保证三类字符都出现**（纯随机会漏掉某一类，漏了就换一个位置补上）。
function randomCode() {
  const pick = () => ALPHABET[crypto.randomInt(0, ALPHABET.length)];
  let out = '';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    out = '';
    for (let i = 0; i < CODE_LEN; i += 1) out += pick();
    if (/[A-Z]/.test(out) && /[a-z]/.test(out) && /[0-9]/.test(out)) return out;
  }
  // 兜底（50 次都凑不齐的概率约 1e-13）：手工补齐三类，仍然保持 10 位
  const chars = out.split('');
  if (!/[A-Z]/.test(out)) {
    const i = chars.findIndex(c => /[0-9]/.test(c));
    chars[i < 0 ? 0 : i] = UPPER[crypto.randomInt(0, UPPER.length)];
  }
  if (!/[a-z]/.test(out)) {
    const i = chars.findIndex(c => /[A-Z]/.test(c));
    chars[i < 0 ? 0 : i] = LOWER[crypto.randomInt(0, LOWER.length)];
  }
  if (!/[0-9]/.test(out)) {
    const i = chars.findIndex(c => /[a-zA-Z]/.test(c));
    chars[i < 0 ? 0 : i] = DIGIT[crypto.randomInt(0, DIGIT.length)];
  }
  return chars.join('');
}

// 面额：> 0，最多两位小数
function parseAmount(v) {
  const n = typeof v === 'number' ? v : Number(String(v == null ? '' : v).trim());
  if (!String(v == null ? '' : v).trim() || !isFinite(n) || isNaN(n)) {
    return { error: '请输入正确的面额' };
  }
  if (n <= 0) return { error: '面额必须大于 0' };
  if (n > MAX_AMOUNT) return { error: `面额不能超过 ${MAX_AMOUNT} 元` };
  const rounded = Math.round(n * 100) / 100;
  if (Math.abs(rounded - n) > 1e-9) return { error: '面额最多两位小数' };
  return { amount: rounded };
}

// 到期日：空 = 长期有效；否则必须是能回环的 YYYY-MM-DD，且不能早于今天
function parseExpireDate(v, today) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return { expireDate: '' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return { error: '到期日格式不正确' };
  const p = s.split('-').map(Number);
  const d = new Date(p[0], p[1] - 1, p[2]);
  // 回环校验：2026-02-31 会被 new Date 悄悄进位成 3-03，这里挡住
  if (d.getFullYear() !== p[0] || d.getMonth() !== p[1] - 1 || d.getDate() !== p[2]) {
    return { error: '到期日格式不正确' };
  }
  if (s < today) return { error: '到期日不能早于今天' };
  return { expireDate: s };
}

// 云函数运行时区不保证是东八区，统一按 UTC+8 算「今天」
function beijingToday() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// createTime（db.serverDate()）转成毫秒，用来在内存里排序
function createMs(d) {
  const t = d && d.createTime;
  if (!t) return 0;
  const ms = new Date(t).getTime();
  return isNaN(ms) ? 0 : ms;
}

// 集合不存在时把 -502005 翻译成一句能照做的提示
function isCollectionMissing(err) {
  const msg = String((err && (err.errMsg || err.message)) || '');
  return msg.includes('-502005') || msg.includes('collection not exists');
}

const COLLECTION_MISSING_MSG =
  '数据库集合 coupons 不存在，请打开云开发控制台 → 数据库 → 新建集合，集合名填 coupons，然后重新部署本云函数。';

// 回给客户端的形状。**不含 usedBy**（那是 openid，不该出服务端），
// 只给一个 redeemed 布尔值，够化妆师看「这张券发出去了没」。
function toCouponDoc(doc) {
  const d = doc || {};
  return {
    _id: d._id || '',
    code: d.code || d._id || '',
    amount: Number(d.amount) || 0,
    expireDate: d.expireDate || '',
    active: d.active !== false,
    redeemed: !!d.redeemed,
    usedTime: d.usedTime || null,
    createTime: d.createTime || null,
  };
}

// 云数据库单次 .get() 最多返回 100 条，list 在云函数内部翻页取完
const PAGE_SIZE = 100;
// 一次列表最多扫多少条券文档。集合很小（工作室手工发的券），
// 扫完在内存里过滤「未兑换的」，函数内部的读不计费（只有调用次数计费）。
const MAX_SCAN = 1000;

// 取全部券文档（按 _id 稳定排序，只用单字段排序，不建复合索引）。
async function listAllCoupons() {
  const out = [];
  for (let page = 0; page * PAGE_SIZE < MAX_SCAN; page += 1) {
    const res = await db.collection(COLLECTION)
      .orderBy('_id', 'asc')
      .skip(page * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .get();
    const batch = res.data || [];
    out.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return out;
}

// ============ 评价送券策略 ============
// 读策略。集合/文档不存在 = 化妆师还没设置过 → 返回默认（功能关着）。
async function readPolicy() {
  try {
    const res = await db.collection(POLICY_COLLECTION).doc(POLICY_DOC_ID).get();
    const d = (res && res.data) || null;
    if (!d) return { ...DEFAULT_POLICY };
    return {
      enabled: !!d.enabled,
      amount: Number(d.amount) || 0,
      days: Number(d.days) || DEFAULT_POLICY.days,
      history: Array.isArray(d.history) ? d.history : [],
      createTime: d.createTime || null,
    };
  } catch (e) {
    const text = String((e && (e.errMsg || e.message)) || '');
    // 集合/文档不存在 = 还没设置过，属于正常情况
    if (text.includes('-502005') || text.includes('-502003') || /not exist/i.test(text)) {
      return { ...DEFAULT_POLICY };
    }
    console.warn('读评价送券策略失败', e && e.message);
    return { ...DEFAULT_POLICY };
  }
}

// 有效期（天）：1 ~ MAX_POLICY_DAYS 的整数
function parseDays(v) {
  const n = Number(String(v == null ? '' : v).trim());
  if (!isFinite(n) || isNaN(n) || Math.floor(n) !== n || n < 1 || n > MAX_POLICY_DAYS) {
    return { error: `有效期必须是 1 ~ ${MAX_POLICY_DAYS} 之间的天数` };
  }
  return { days: n };
}

// 保存策略：开关 + 面额 + 有效期。
// **只有开关状态变了才往 history 里记一笔** —— 只改面额不该污染开关历史
// （历史是用来回看「某天开没开」的）。
async function savePolicy(event) {
  const enabled = !!event.enabled;
  const amount = parseAmount(event.amount);
  if (amount.error) return { success: false, message: amount.error };
  const days = parseDays(event.days);
  if (days.error) return { success: false, message: days.error };

  const prev = await readPolicy();
  const history = Array.isArray(prev.history) ? prev.history.slice() : [];
  if (prev.enabled !== enabled) {
    history.push({ date: beijingToday(), on: enabled, at: Date.now() });
    // 只留最近 MAX_HISTORY 条，够回看很久了
    while (history.length > MAX_HISTORY) history.shift();
  }

  const policy = {
    enabled,
    amount: amount.amount,
    days: days.days,
    history,
    createTime: prev.createTime || db.serverDate(),
    updateTime: db.serverDate(),
  };
  await db.collection(POLICY_COLLECTION).doc(POLICY_DOC_ID).set({ data: policy });
  return {
    success: true,
    message: '已保存',
    policy: { enabled, amount: policy.amount, days: policy.days },
  };
}

exports.main = async (event) => {
  if (!verifyAdmin(event)) {
    return { success: false, message: '权限验证失败，请重新登录', code: 'UNAUTHORIZED' };
  }

  const { action } = event;
  if (!action) return { success: false, message: '参数不完整' };

  try {
    // ===== 券列表 =====
    if (action === 'list') {
      let all;
      try {
        all = await listAllCoupons();
      } catch (err) {
        if (isCollectionMissing(err)) throw new Error(COLLECTION_MISSING_MSG);
        throw err;
      }
      const coupons = all
        // 已停用的（删除时先停用再删，删失败的那一张）也不该出现在列表里
        .filter((d) => d && d.active !== false)
        // **未兑换**以 usedBy 为准，不查 redeemed:false ——
        // redeemed 是后来才加的字段，老券文档上没有它，
        // 按 redeemed:false 查会把老券整批查丢（她的券会凭空消失）。
        // 所以这里扫一遍再在内存里过滤：集合很小，函数内部读不计费。
        .filter((d) => !(d.redeemed || d.usedBy))
        // 新生成的排在前面。createTime 是 db.serverDate()，回包是 Date 对象
        .sort((a, b) => createMs(b) - createMs(a))
        .map(toCouponDoc);
      // 已经送出去多少张评价奖励券（统计用，不进列表：那些券已经到顾客手里了）
      const grantedCount = all.filter((d) => d && d.source === 'review').length;
      return { success: true, coupons, grantedCount };
    }

    // ===== 评价送券策略 =====
    if (action === 'getPolicy') {
      const p = await readPolicy();
      return {
        success: true,
        policy: { enabled: p.enabled, amount: p.amount, days: p.days },
      };
    }

    if (action === 'savePolicy') {
      return await savePolicy(event);
    }

    // ===== 生成一张券 =====
    if (action === 'create') {
      const parsed = parseAmount(event.amount);
      if (parsed.error) return { success: false, message: parsed.error };
      const today = beijingToday();
      const exp = parseExpireDate(event.expireDate, today);
      if (exp.error) return { success: false, message: exp.error };

      // 生成 + 查重：_id 是归一化（大写）后的码，撞了就换一个再试。
      // 撞码概率极低，但**必须查**——主键重复会直接写失败，化妆师看着像「生成失败」。
      let code = '';
      let id = '';
      let exists = false;
      for (let attempt = 0; attempt < 5 && !code; attempt += 1) {
        const candidate = randomCode();
        const candidateId = candidate.toUpperCase();
        let taken = false;
        try {
          const hit = await db.collection(COLLECTION).doc(candidateId).get();
          taken = !!(hit && hit.data);
        } catch (e) {
          // -502003 = 文档不存在 = 这个码没被用过
          const text = String((e && (e.errMsg || e.message)) || '');
          if (!(text.includes('-502003') || /not exist/i.test(text))) {
            if (isCollectionMissing(e)) throw new Error(COLLECTION_MISSING_MSG);
            throw e;
          }
          taken = false;
        }
        if (!taken) {
          code = candidate;
          id = candidateId;
        }
      }
      if (!code) return { success: false, message: '生成优惠券码失败，请重试' };

      // redeemed 一定要写 false（而不是不写）：顾客端兑换时用
      // where({redeemed: false}) 做原子占用，字段不存在就永远匹配不上，券会被锁死。
      // spent 同理：它表示「这张券已经被用在一单上」，预约时按它做原子占用。
      const doc = {
        code,
        amount: parsed.amount,
        expireDate: exp.expireDate,
        active: true,
        redeemed: false,
        spent: false,
        usedBy: '',
        usedTime: null,
        createTime: db.serverDate(),
      };
      // 用 doc(id).set() 而不是 add()：_id 由我们指定（归一化后的码），
      // set() 在 id 不存在时创建、在存在时覆盖 —— 前面的查重保证这里一定是新建。
      await db.collection(COLLECTION).doc(id).set({ data: doc });

      return {
        success: true,
        message: '已生成优惠券码',
        coupon: { ...toCouponDoc({ ...doc, _id: id }), _id: id },
      };
    }

    // ===== 删除一张券 =====
    // ⚠️ **只删还没被兑换的券。** 券一旦到了顾客手里，删掉就是在作废她的东西 ——
    // 所以这里宁可删不掉，也不删一张已经被领走的。
    if (action === 'delete') {
      const { couponId } = event;
      if (!couponId) return { success: false, message: '参数不完整' };
      let doc = null;
      try {
        const before = await db.collection(COLLECTION).doc(couponId).get();
        doc = before.data || null;
      } catch (e) {
        return { success: false, message: '优惠券不存在' };
      }
      // 「已被兑换」以 usedBy 为准（老券文档上没有 redeemed 字段）
      if (doc.redeemed || doc.usedBy) {
        return { success: false, code: 'REDEEMED', message: '这张券已被兑换，不能删除' };
      }

      // 老券可能没有 redeemed 字段（后来才加的）→ 先补上，
      // 否则下面 where({redeemed:false}) 匹配不上，会被误报成「刚被兑换」。
      if (doc.redeemed === undefined) {
        try {
          await db.collection(COLLECTION).doc(couponId).update({
            data: { redeemed: false, spent: false },
          });
        } catch (e) {
          console.warn('补写优惠券字段失败', couponId, e.message);
        }
      }

      // 先原子地「停用」它：条件里带 redeemed:false，读和写之间如果被顾客领走了，
      // 这里就更新不到（updated !== 1）—— 于是走不到真正的删除那一步。
      // 停用之后谁也兑换不了它，所以下面真正 delete 时它已经不会伤到任何顾客。
      const off = await db.collection(COLLECTION).where({
        _id: couponId,
        redeemed: false,
      }).update({
        data: { active: false },
      });
      if (!off || !off.stats || off.stats.updated !== 1) {
        return { success: false, code: 'REDEEMED', message: '这张券刚被兑换，不能删除' };
      }

      const res = await db.collection(COLLECTION).doc(couponId).remove();
      // 注意：云开发 doc().remove() 返回的计数是 stats.removed（不是 deleted）
      const removed = (res.stats && (res.stats.removed != null ? res.stats.removed : res.stats.deleted)) || 0;
      if (removed !== 1) {
        // 文档删掉了（异常），但券已经停用 —— 它不会再出现在后台列表里，
        // 顾客也兑换不了，等价于已删除，照样报成功。
        return { success: true, message: '已删除', coupon: { _id: couponId, code: doc.code || '' } };
      }
      return { success: true, message: '已删除', coupon: { _id: couponId, code: doc.code || '' } };
    }

    return { success: false, message: '无效操作' };
  } catch (err) {
    console.error('adminCoupons error:', err);
    const message = isCollectionMissing(err) || String(err.message || '').includes(COLLECTION_MISSING_MSG)
      ? COLLECTION_MISSING_MSG
      : '服务器错误：' + err.message;
    return { success: false, message };
  }
};
