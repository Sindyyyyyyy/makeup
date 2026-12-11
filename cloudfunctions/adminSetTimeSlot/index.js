const cloud = require('wx-server-sdk');
const crypto = require('crypto');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();

// ============ 时段配置 ============
// 权威值在 timeSlots 集合的 _id='slot_times' 文档里：
//   {
//     schedule: { morning:[{id,start,end}], afternoon:[...], evening:[...] },
//     overrides: { '2026-12-12': { afternoon:[{id,start,end}] } },
//     seq, updateTime
//   }
// 有效时间范围 = overrides[date][part] ?? schedule[part]（单日覆盖优先）。
// 与 miniprogram/utils/slots.js 是同一套规则（两个目录不共享文件系统，只能各抄一份）。
const CONFIG_DOC_ID = 'slot_times';
const PART_KEYS = ['morning', 'afternoon', 'evening'];
const DEFAULT_TIMES = {
  morning: { start: '09:30', end: '11:30' },
  afternoon: { start: '14:00', end: '17:00' },
  evening: { start: '18:00', end: '21:00' },
};

function toMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function normHM(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '').trim());
  if (!m) return '';
  return `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`;
}

// 规整时间范围列表（认新旧两种形状）
function normalizeRangeList(raw, fallbackId) {
  const out = [];
  if (Array.isArray(raw)) {
    raw.forEach((r, i) => {
      if (!r || typeof r !== 'object') return;
      const start = normHM(r.start);
      const end = normHM(r.end);
      if (toMinutes(start) === null || toMinutes(end) === null) return;
      out.push({ id: String(r.id || `${fallbackId}${i + 1}`), start, end });
    });
    return out;
  }
  if (raw && typeof raw === 'object') {
    // 旧格式二：单个时间范围 {start,end}（旧 overrides 的形状）
    if (raw.start || raw.end) {
      const start = normHM(raw.start);
      const end = normHM(raw.end);
      if (toMinutes(start) !== null && toMinutes(end) !== null) {
        out.push({ id: fallbackId, start, end });
      }
      return out;
    }
    // 旧格式一：{morning:{start,end}, ...}
    PART_KEYS.forEach((k) => {
      const t = raw[k];
      if (!t || typeof t !== 'object') return;
      const start = normHM(t.start);
      const end = normHM(t.end);
      if (toMinutes(start) === null || toMinutes(end) === null) return;
      out.push({ id: k, start, end });
    });
  }
  return out;
}

// 读配置文档并转成新结构（旧形状自动转换）
function normalizeConfig(raw) {
  const out = { schedule: {}, overrides: {}, seq: 0 };
  if (!raw || typeof raw !== 'object') {
    PART_KEYS.forEach(k => { out.schedule[k] = [{ id: k, ...DEFAULT_TIMES[k] }]; });
    return out;
  }
  const hasSchedule = !!(raw.schedule && typeof raw.schedule === 'object');
  const src = hasSchedule ? raw.schedule : raw;
  PART_KEYS.forEach((k) => {
    const list = normalizeRangeList(src[k], k);
    if (list.length) {
      out.schedule[k] = list;
      return;
    }
    // 空数组 = 明确表示「这一段没有时间段」（当天不接单），要保留，
    // 不能退回兜底默认值 —— 否则「只接上午」这种设置会被悄悄改回去。
    if (hasSchedule && Array.isArray(src[k])) {
      out.schedule[k] = [];
      return;
    }
    // 配置文档里根本没有这一段 → 兜底默认值
    out.schedule[k] = [{ id: k, ...DEFAULT_TIMES[k] }];
  });
  const ov = raw.overrides;
  if (ov && typeof ov === 'object') {
    Object.keys(ov).forEach((date) => {
      const day = ov[date];
      if (!day || typeof day !== 'object') return;
      const clean = {};
      PART_KEYS.forEach(k => {
        if (!Object.prototype.hasOwnProperty.call(day, k)) return;
        clean[k] = normalizeRangeList(day[k], k);
      });
      if (Object.keys(clean).length) out.overrides[date] = clean;
    });
  }
  return out;
}

// 某一天某一段的有效时间范围（单日覆盖优先）
function partRanges(cfg, date, part) {
  const day = cfg.overrides && cfg.overrides[date];
  if (day && Object.prototype.hasOwnProperty.call(day, part)) {
    return Array.isArray(day[part]) ? day[part] : [];
  }
  return cfg.schedule[part] || [];
}

// 按 id 在某一天里找时间范围。返回 {part, range} 或 null。
function findRangeById(cfg, date, id) {
  if (!id) return null;
  for (const k of PART_KEYS) {
    const hit = partRanges(cfg, date, k).find(r => r.id === id);
    if (hit) return { part: k, range: hit };
  }
  return null;
}

// 读配置文档。文档还不存在（第一次用）时退回默认值。
async function readConfig() {
  try {
    const res = await db.collection('timeSlots').doc(CONFIG_DOC_ID).get();
    return normalizeConfig(res && res.data);
  } catch (e) {
    return normalizeConfig(null);
  }
}

// 日期文档规整：旧的 {date, morning:{...}} 自动并进 windows 映射。
// 旧时段名直接当 id 用 → 旧预约（bookings.slot='afternoon'）仍然对得上。
function normalizeDayWindows(doc) {
  const out = {};
  if (!doc || typeof doc !== 'object') return out;
  PART_KEYS.forEach((k) => {
    const w = doc[k];
    if (!w || typeof w !== 'object') return;
    out[k] = {
      open: !!w.open,
      booked: !!w.booked,
      done: !!w.done,
      styles: Array.isArray(w.styles) ? w.styles : [],
    };
  });
  const win = doc.windows;
  if (win && typeof win === 'object') {
    Object.keys(win).forEach((id) => {
      const w = win[id];
      if (!w || typeof w !== 'object') return;
      out[id] = {
        open: !!w.open,
        booked: !!w.booked,
        done: !!w.done,
        styles: Array.isArray(w.styles) ? w.styles : [],
      };
    });
  }
  return out;
}

// 妆造（样式）校验：名称 ≤ 20 字，价格 0~99999 元
const MAX_STYLE_NAME = 20;
const MAX_STYLE_COUNT = 10;
const MAX_PRICE = 99999;

function normalizeStyles(styles) {
  if (!Array.isArray(styles)) return null;
  if (styles.length > MAX_STYLE_COUNT) {
    return { error: `妆造最多添加 ${MAX_STYLE_COUNT} 个` };
  }
  const clean = [];
  for (const s of styles) {
    const name = String((s && s.name) || '').trim();
    if (!name) return { error: '妆造名称不能为空' };
    if (name.length > MAX_STYLE_NAME) return { error: `妆造名称不能超过 ${MAX_STYLE_NAME} 个字` };

    const rawPrice = typeof s.price === 'number' ? s.price : Number(String((s && s.price) || '').trim());
    if (!isFinite(rawPrice) || isNaN(rawPrice)) return { error: `妆造「${name}」的价格无效` };
    if (rawPrice < 0) return { error: `妆造「${name}」的价格不能为负` };
    if (rawPrice > MAX_PRICE) return { error: `妆造「${name}」的价格不能超过 ${MAX_PRICE} 元` };

    clean.push({ name, price: Math.round(rawPrice * 100) / 100 });
  }
  const names = clean.map(s => s.name);
  if (new Set(names).size !== names.length) return { error: '妆造名称不能重复' };
  return { styles: clean };
}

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

exports.main = async (event) => {
  if (!verifyAdmin(event)) {
    return { success: false, message: '权限验证失败，请重新登录', code: 'UNAUTHORIZED' };
  }

  const { date, slot, action, styles } = event;

  if (!date || !slot || !action) {
    return { success: false, message: '参数不完整' };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { success: false, message: '日期格式不正确' };
  }
  if (!['open', 'close'].includes(action)) {
    return { success: false, message: '无效操作' };
  }

  // styles 仅在开放时下发；传了就必须合法且至少一个
  let cleanStyles = null;
  if (styles !== undefined && styles !== null) {
    const parsed = normalizeStyles(styles);
    if (parsed.error) return { success: false, message: parsed.error };
    cleanStyles = parsed.styles;
    if (action === 'open' && cleanStyles.length === 0) {
      return { success: false, message: '请至少添加一个可画的妆造' };
    }
  }

  const open = action === 'open';

  try {
    // 这个时间范围必须真的存在于这一天的日程里（不能凭空传个 id 来开一个不存在的时段）
    const cfg = await readConfig();
    const hit = findRangeById(cfg, date, slot);
    if (!hit) {
      return { success: false, message: '这个时间范围已经不在日程里了，请刷新后再试' };
    }
    const slotRange = `${hit.range.start}-${hit.range.end}`;

    // 查找是否已有该日期记录
    const existing = await db.collection('timeSlots').where({ date }).limit(1).get();
    const record = existing.data && existing.data[0];
    const windows = normalizeDayWindows(record);
    const current = windows[slot] || {};

    const isBooked = !!current.booked;

    // 关闭时若该时段仍有预约，释放 booked 会造成重复预约，必须拦截
    if (!open && isBooked) {
      return {
        success: false,
        message: `该时段（${slotRange}）已有预约，请先在预约列表中取消或拒绝后再关闭`,
      };
    }

    // 已有预约时该时段已对顾客可见，妆造不可再增删改，否则已下单顾客看到的
    // 妆造/价格会与实际约定不符
    if (open && isBooked && cleanStyles) {
      return {
        success: false,
        message: `该时段（${slotRange}）已有预约，不能再修改妆造。如需调整，请先取消或拒绝该预约`,
      };
    }

    const nextState = {
      open,
      booked: open ? isBooked : false,
      done: !!current.done,
      // 没传 styles 时保持原样——「只开关时段不改妆造」是合法操作
      styles: cleanStyles || (Array.isArray(current.styles) ? current.styles : []),
    };

    if (record) {
      await db.collection('timeSlots').doc(record._id).update({
        data: {
          [`windows.${slot}`]: nextState,
        },
      });
    } else {
      // 新建：只有被开放的那一个时间范围有状态，其余时间范围默认关闭
      await db.collection('timeSlots').add({
        data: { date, windows: { [slot]: nextState } },
      });
    }

    const msg = open
      ? `已开放 ${slotRange} 预约`
      : `已关闭 ${slotRange} 预约`;
    return {
      success: true,
      message: msg,
      date,
      slot,
      part: hit.part,
      slotRange,
      slotState: nextState,
    };
  } catch (err) {
    console.error('adminSetTimeSlot error:', err);
    return { success: false, message: '服务器错误：' + err.message };
  }
};
