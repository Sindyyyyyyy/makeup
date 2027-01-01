// submitReview - 顾客评价**自己某一单**已完成的服务
//
// 背景：化妆师在后台把预约标记成「已完成」之后，顾客端应该能给这次服务写一条评价。
// 评价**挂在预约文档上**（bookings.review），不另建 reviews 集合：
//   · listWeekSchedule（顾客端）和 adminGetBookings（后台）都返回整条预约文档，
//     review 会自动跟着回包走 —— 页面判断「有没有评价过」一次云函数调用都不用多打；
//   · 不用手动去云开发控制台建集合（users 集合当初就是因为这个坑过）。
// 一单一条评价：再次提交就是「修改」，服务端覆盖同一条记录。
//
// 身份只认 openid：cloud.getWXContext() 取，**绝不**从 event 里拿。
// 归属也在这里校验：doc._openid !== openid 一律拒绝。
//
// 首次评价之后会给化妆师发一条订阅消息（模板 E），告诉她有人评价了。
// 需要 config.json 里的 subscribeMessage.send 权限。
const cloud = require('wx-server-sdk');
const crypto = require('crypto');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();

// 评价正文最长字数。客户端 textarea 的 maxlength 也是 200，两边一致（服务端是硬约束）。
const MAX_REVIEW_LEN = 200;

// 星级：1~5 的整数。顾客不点星星就是 0（不落库）—— 星级是可选的，
// 老评价本来就没有这个字段，所以「没打分」必须是个合法的状态。
const MAX_RATING = 5;

// 兼容取 openid：优先官方 API cloud.getWXContext()，回退到 main 的 context 参数
function currentOpenid(context) {
  let wxCtx = {};
  try {
    wxCtx = typeof cloud.getWXContext === 'function' ? cloud.getWXContext() : {};
  } catch (e) {
    wxCtx = {};
  }
  return (wxCtx && wxCtx.OPENID) || (context && context.OPENID) || null;
}

// ============ 订阅消息（按仓库约定各抄一份，不共享模块）============
// 顾客评价完 → 通知化妆师「有人评价了」。
// 与 miniprogram/utils/notify.js 保持一致，改一处要改所有发消息的云函数。
const TPL_ARTIST_REVIEW = 'ijQASAXFJ3se01cPLe1yQypcQcPJg7ea68xxLD_WcV0';  // 顾客评价 → 化妆师

// 联调期填 'developer'（走体验版），上线前改成 'formal'。
// 订阅消息卡片点开后打开哪个版本：
//   'trial'   测试期用这个 —— 体验成员随时能打开，长期有效
//   'formal'  正式上线前改成这个 —— 线上普通顾客只认这个
//   'developer' 只在开发者工具扫码时有效，几分钟就过期，点卡片会提示
//              「开发版小程序已过期」，所以不要用它给顾客测。
const MINI_STATE = 'trial';

const PAGE_HOME = 'pages/index/index'; // 无前导斜杠，须与 app.json 注册项逐字一致

// thing 类型上限 20 字，超了整个消息发不出去（47003）
function clip(s, n) {
  return String(s == null ? '' : s).slice(0, n);
}

// 评价正文最长 200 字，但 thing 字段只吃 20 字 —— 截断成 19 字 + 一个省略号。
// 化妆师在通知里看到的是开头，完整内容在后台的「查看评价」里。
function clipReview(s) {
  const text = String(s == null ? '' : s);
  return text.length > 20 ? text.slice(0, 19) + '…' : text;
}

// 发订阅消息。永远不抛：43101（没订阅/额度用尽）是业务常态，不是异常。
// 调用方可以直接 await，失败只会拿到 false —— 评价流程毫发无损。
//
// ⚠️ 这个「永不抛」在**本文件**里更关键：main 整个被一个大 try/catch 包着，
// helper 一旦被换成裸的 cloud.openapi.subscribeMessage.send(...)，发送失败就会
// 冒泡进那个 catch，把一条**已经存成功的**评价报成「保存失败，请重试」，
// 顾客会以为没保存上，再点一次提交（内容已经写进去了，只是白跑一趟）。
//
// 常见错误码：
//   43101 未订阅/额度用尽（最常见，不用管）· 47003 模板参数不准确（字段名对不上）
//   47004 缺少模板参数 · 47006 模板参数为空 · 40037 模板 ID 错或被删
//   41030 page 路径不正确 · -501001 config.json 权限没生效/环境不对
// 运行时只 catch，不要按 errCode 分支：分支越多越容易有人后来加「重试」，
// 而重试会消耗额度并放大延迟。排障入口是下面这条日志。
async function sendSubscribeMessage(opts) {
  const { touser, templateId, page, data } = opts || {};
  if (!touser || !templateId) return false;
  try {
    const res = await cloud.openapi.subscribeMessage.send({
      touser,
      templateId,
      page,
      miniprogramState: MINI_STATE,
      data,
    });
    // 成功日志是故意留的：没有它，端到端验证时无法区分「没触发」和「触发但被拒」
    console.log('subscribeMessage ok', templateId, JSON.stringify(res || {}));
    return true;
  } catch (err) {
    const code = (err && (err.errCode || err.errcode)) || '';
    const text = [err && err.errMsg, err && err.message].filter(Boolean).join(' | ');
    console.warn('subscribeMessage 跳过', 'code=' + code, 'touser=' + touser, text);
    return false;
  }
}

// 化妆师的 openid 列表：users.admin 是「谁是化妆师」的唯一真相来源，实时查而不是缓存 ——
// adminLogout 把 admin 置 false 后，缓存副本会继续给她发消息而 users.admin 不会。
// users 文档的 key 就是 openid 本身（doc(openid)），所以不需要额外的字段来记谁是谁。
//
// 返回**数组**而不是单个：可以有多个 admin（多个微信号都输过密码），
// 她们都要收到通知，所以这里不能 limit(1) —— 那会随机只通知其中一个。
async function findArtistOpenids() {
  try {
    const res = await db.collection('users')
      .where({ admin: true })
      .field({ _openid: true })
      .limit(100)   // 上限只是防呆；一个化妆师的助理数远小于 100
      .get();
    // 去重：万一集合里有 _openid 重复的脏数据，同一个人会收到两条
    const ids = (res.data || []).map(d => d && d._openid).filter(Boolean);
    return Array.from(new Set(ids));
  } catch (err) {
    // users 集合必须手动在控制台建，不存在就是 -502005 —— 跳过发送，不阻断评价
    const text = [err && err.errMsg, err && err.message].filter(Boolean).join(' | ');
    console.warn('查询化妆师 openid 失败：', text);
    return [];
  }
}
// ================================================================

// ============ 界面语言 ============
// 客户端每次调用都带 lang。不认识的一律中文 —— 老版本客户端不带这个字段，
// 老版本云函数也不认识它，两个方向的失败模式都是「显示中文」，不会出错。
function normalizeLang(l) {
  return l === 'en' ? 'en' : 'zh';
}

// 按仓库约定这里不共享模块，各抄一份。
const MSG = {
  zh: {
    noIdentity: '服务端未获取到用户身份（openid 为空）。请确认微信开发者工具已登录微信账号，且本云函数已部署到小程序 app.js 配置的云环境。',
    badParams: '参数不完整',
    notFound: '预约不存在',
    notOwner: '无权评价该预约',
    notReviewable: '只有已完成的预约才能评价',
    emptyReview: '评价内容不能为空',
    tooLong: '评价最多 ' + MAX_REVIEW_LEN + ' 字',
    badRating: '评分只能是 1-5 星',
    serverError: '保存失败，请重试',
  },
  en: {
    noIdentity: 'Server could not identify the user. Please make sure the DevTools is signed in and this function is deployed to the right cloud environment.',
    badParams: 'Missing parameters',
    notFound: 'Booking not found',
    notOwner: 'You are not allowed to review this booking',
    notReviewable: 'Only completed bookings can be reviewed',
    emptyReview: 'The review cannot be empty',
    tooLong: 'A review can be at most ' + MAX_REVIEW_LEN + ' characters',
    badRating: 'The rating must be between 1 and 5 stars',
    serverError: 'Save failed, please retry',
  },
};

// ============ 评价送券 ============
// 顾客**第一次**评价某一单（prev 为空）时，如果「评价送券」功能开着，
// 就送她一张统一面额的券。两个条件都要满足：
//   ① 评价**这一刻**功能是开着的（她后来关了 → 就不送了）
//   ② 这一单**化妆（服务）那天**，功能也是开着的
// 条件②靠策略里的开关历史判断：取服务日期当天（含）之前的最后一次开关记录。
//
// 例：1月1日功能关着、有人化妆；1月5日功能打开、她才来评价 → 不送（服务那天是关的）。
//     1月5日功能开着、有人化妆；1月10日功能关了、她才来评价 → 也不送（评价时是关的）。
const POLICY_COLLECTION = 'couponPolicy';
const POLICY_DOC_ID = 'review_reward';

// 云函数运行时区不保证是东八区，统一按 UTC+8 算「今天」
function beijingToday() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// 日期加 n 天。构造和格式化用同一个时区，天数不会算歪。
function addDays(s, n) {
  const p = String(s || '').split('-').map(Number);
  if (p.length !== 3 || !isFinite(p[0]) || !isFinite(p[1]) || !isFinite(p[2])) return '';
  const d = new Date(p[0], p[1] - 1, p[2]);
  d.setDate(d.getDate() + n);
  const q = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${q(d.getMonth() + 1)}-${q(d.getDate())}`;
}

// 读策略（与 adminCoupons 的 readPolicy 是同一套，各抄一份）。
// 集合/文档不存在 = 化妆师还没设置过 → 功能关着，不送。
async function readReviewRewardPolicy() {
  try {
    const res = await db.collection(POLICY_COLLECTION).doc(POLICY_DOC_ID).get();
    const d = (res && res.data) || null;
    if (!d) return { enabled: false, amount: 0, days: 30, history: [] };
    return {
      enabled: !!d.enabled,
      amount: Number(d.amount) || 0,
      days: Number(d.days) || 30,
      history: Array.isArray(d.history) ? d.history : [],
    };
  } catch (e) {
    const text = String((e && (e.errMsg || e.message)) || '');
    if (text.includes('-502005') || text.includes('-502003') || /not exist/i.test(text)) {
      return { enabled: false, amount: 0, days: 30, history: [] };
    }
    throw e;
  }
}

// 服务日期那天功能开没开：取服务日期当天（含）之前的最后一次开关记录。
// 日期是 'YYYY-MM-DD' 字符串，字典序即时间序，直接比字符串就行。
function wasOnDuring(policy, serviceDate) {
  if (!policy || !serviceDate) return false;
  const history = (policy.history || []).slice().sort((a, b) => (
    a && b && a.date && b.date ? (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) : 0
  ));
  let state = false;
  let seen = false;
  for (const h of history) {
    if (!h || !h.date) continue;
    if (h.date > serviceDate) continue;   // 服务日期之后的开关，不算数
    seen = true;
    state = !!h.on;
  }
  return seen && state;
}

// ---- 券码生成（与 adminCoupons 的 randomCode 是同一套，各抄一份）----
// 字符集剔除易混的 0/O/1/I/l：券码要顾客照着敲进去的。
const CODE_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_LOWER = 'abcdefghijkmnpqrstuvwxyz';
const CODE_DIGIT = '23456789';
const CODE_ALPHABET = CODE_UPPER + CODE_LOWER + CODE_DIGIT;

function randomCode() {
  const pick = () => CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  let out = '';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    out = '';
    for (let i = 0; i < 10; i += 1) out += pick();
    if (/[A-Z]/.test(out) && /[a-z]/.test(out) && /[0-9]/.test(out)) return out;
  }
  // 兜底（50 次都凑不齐三类字母的概率约 1e-13）：手工补齐三类，仍保持 10 位
  const chars = out.split('');
  if (!/[A-Z]/.test(out)) {
    const i = chars.findIndex((c) => /[0-9]/.test(c));
    chars[i < 0 ? 0 : i] = CODE_UPPER[crypto.randomInt(0, CODE_UPPER.length)];
  }
  if (!/[a-z]/.test(out)) {
    const i = chars.findIndex((c) => /[A-Z]/.test(c));
    chars[i < 0 ? 0 : i] = CODE_LOWER[crypto.randomInt(0, CODE_LOWER.length)];
  }
  if (!/[0-9]/.test(out)) {
    const i = chars.findIndex((c) => /[a-zA-Z]/.test(c));
    chars[i < 0 ? 0 : i] = CODE_DIGIT[crypto.randomInt(0, CODE_DIGIT.length)];
  }
  return chars.join('');
}

// 给顾客写一张券（直接到她名下：redeemed=true，不用输券码）。
async function createRewardCoupon(amount, expireDate, openid) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = randomCode();
    const id = candidate.toUpperCase();
    let taken = false;
    try {
      const hit = await db.collection('coupons').doc(id).get();
      taken = !!(hit && hit.data);
    } catch (e) {
      const text = String((e && (e.errMsg || e.message)) || '');
      if (!(text.includes('-502003') || /not exist/i.test(text))) throw e;
      taken = false;
    }
    if (taken) continue;
    await db.collection('coupons').doc(id).set({
      data: {
        code: candidate,
        amount,
        expireDate,
        active: true,
        // 直接给她：不用输券码，redeemed 直接是 true
        redeemed: true,
        usedBy: openid,
        usedTime: new Date(),
        spent: false,
        spentTime: null,
        spentToken: '',
        spentBooking: '',
        source: 'review',   // 标记来源：后台统计「已送出多少张」用
        createTime: db.serverDate(),
      },
    });
    return candidate;
  }
  return null;
}

// 送券。**永远不抛**：评价已经存进库了，送券失败不该把一条成功的评价报成「保存失败」。
async function grantReviewCoupon(openid, booking) {
  try {
    const policy = await readReviewRewardPolicy();
    if (!policy.enabled) return null;                       // ① 评价时功能关着
    if (!wasOnDuring(policy, booking && booking.date)) return null;  // ② 化妆那天也开着
    const amount = Number(policy.amount) || 0;
    if (amount <= 0) return null;
    const days = Number(policy.days) > 0 ? Math.round(Number(policy.days)) : 30;
    const expireDate = addDays(beijingToday(), days);
    const code = await createRewardCoupon(amount, expireDate, openid);
    if (!code) return null;
    return { code, amount, expireDate };
  } catch (e) {
    console.warn('送评价优惠券失败', e && (e.message || e));
    return null;
  }
}
// ================================================================

exports.main = async (event, context) => {
  const msg = MSG[normalizeLang(event && event.lang)];
  const openid = currentOpenid(context);
  if (!openid) {
    console.error('submitReview: 未取到 openid');
    return { success: false, code: 'NO_OPENID', message: msg.noIdentity };
  }

  const bookingId = event && event.bookingId;
  if (!bookingId || typeof bookingId !== 'string') {
    return { success: false, message: msg.badParams };
  }

  const content = String((event && event.content) || '').trim();
  if (!content) {
    return { success: false, message: msg.emptyReview };
  }
  if (content.length > MAX_REVIEW_LEN) {
    return { success: false, message: msg.tooLong };
  }

  // 星级：可选。传了就必须是 1~5 的整数；不传 / 传 0 = 不打分（字段不落库）。
  // ⚠️ 0 是**合法值**，不是错误 —— 顾客没点星星时客户端就会发 0，
  // 要是把它当非法星级拒了，那些只想写字不想打分的评价就提交不了。
  // 服务端这道校验是硬约束 —— 客户端只是界面上的五颗星，什么都能传上来。
  const rawRating = event && event.rating;
  let rating = 0;
  if (rawRating !== undefined && rawRating !== null && rawRating !== '') {
    const n = Number(rawRating);
    if (n !== 0 && (!Number.isInteger(n) || n < 1 || n > MAX_RATING)) {
      return { success: false, message: msg.badRating };
    }
    rating = n;
  }

  try {
    const res = await db.collection('bookings').doc(bookingId).get();
    const doc = res && res.data;
    if (!doc) return { success: false, message: msg.notFound };
    // 只能评价自己的预约
    if (doc._openid !== openid) return { success: false, message: msg.notOwner };
    // 只能评价已完成的单。前端只给「已完成」的卡片显示评价按钮，
    // 但那只是第一层 —— 服务端这道才是硬约束（状态可能刚被 sweepOverdue 改过）。
    if (doc.status !== 'completed') {
      return { success: false, message: msg.notReviewable };
    }

    // 改评价时保留第一次评价的时间，只刷 updateTime。
    //
    // 这里用普通的 Date 而不是 db.serverDate()：仓库里 db.serverDate() 一律只出现在
    // data 的顶层字段，嵌在对象里（review.createTime）能不能被服务端识别没有先例可循，
    // 不拿线上数据赌。值是在云函数里算的，本来就是服务端时间。
    // 存进去是日期类型，读回来是 Date 对象，adminPanel.formatDateTime() 直接能格式化。
    const now = new Date();
    const prev = (doc.review && typeof doc.review === 'object') ? doc.review : null;
    const review = {
      content,
      createTime: (prev && prev.createTime) || now,
      updateTime: now,
    };
    // 选了星才写 rating：没选就整条 review 里没有这个字段，
    // 后台读的时候 review.rating 是 undefined（跟老评价一致，不会误显示 0 星）。
    if (rating > 0) review.rating = rating;
    await db.collection('bookings').doc(bookingId).update({
      data: {
        review,
        updateTime: db.serverDate(),
      },
    });

    // 评价完成通知（模板 E → 化妆师）。
    //
    // 只有**第一次**评价才通知（prev 为空 = 这一单此前没有评价）：
    // 改评价不再发消息 —— 额度稀缺（1 次授权 = 1 条消息），而且化妆师在后台
    // 能看到最新内容，不需要为一次修改再打扰她。
    //
    // 位置在 update() 之后：评价已经落库，通知只是附带的。
    // sendSubscribeMessage 永不抛，findArtistOpenids 出错也只返回空数组，
    // 所以这里失败绝不会掉进下面那个大 catch、不会把成功的评价报成「保存失败」。
    //
    // 额度：化妆师在后台点「开启提醒」时一次授权拿到这 1 条。她没点过就收不到
    // 消息（43101），但评价照常存进库，后台能看到。
    if (!prev) {
      const artists = await findArtistOpenids();
      if (artists.length) {
        const data = {
          // key 与公众平台模板详情页一一对应，改模板要改这里
          thing3: { value: clip(doc.styleName || '化妆预约', 20) },  // 评价项目
          thing2: { value: clipReview(content) },                   // 评价内容（20 字上限，长的截断）
        };
        // 并发发给每一个 admin。sendSubscribeMessage 永不抛，所以其中一个人失败
        // （比如她从没授权过 → 43101）不影响其他人收到，也不会冒泡进外层 catch。
        await Promise.all(artists.map(touser => sendSubscribeMessage({
          touser,
          templateId: TPL_ARTIST_REVIEW,
          page: PAGE_HOME,
          data,
        })));
      }
    }

    // 评价送券：只给**第一次**评价（prev 为空 = 这一单此前没有评价）。
    // 改评价不送 —— 跟「评价通知只发一次」是同一个判断（prev）。
    //
    // 位置在 update() 之后：评价已经落库，送券只是附带的。
    // grantReviewCoupon 内部永远不抛，送券失败绝不会把成功的评价报成「保存失败」。
    let reward = null;
    if (!prev) {
      reward = await grantReviewCoupon(openid, doc);
    }

    // 回传内容和星级：客户端要做的只是把本地那一条补上 review.content / review.rating，
    // 时间戳它用不上（后台那边是从库里原样读的），回传反而多一份要序列化的 Date。
    // rating 也回传：客户端要把它补进本地那条 review，否则关掉弹窗再打开
    // 星星又回到 0，看着像没保存上。
    // reward 也回传：有评价奖励券时，客户端要把券码告诉顾客。
    return { success: true, review: { content, rating }, reward };
  } catch (err) {
    const text = [err && err.errMsg, err && err.message].filter(Boolean).join(' | ');
    // 文档不存在：不是错误
    if (/-502003/.test(text) || /not exist/i.test(text)) {
      return { success: false, message: msg.notFound };
    }
    console.error('submitReview error:', err);
    return { success: false, message: msg.serverError };
  }
};
