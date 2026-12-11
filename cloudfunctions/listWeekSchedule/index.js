const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();

const MAX_DATES = 31;

// ============ 时段配置 ============
// 权威值在 timeSlots 集合的 _id='slot_times' 文档里：
//   {
//     schedule: { morning:[{id,start,end}], afternoon:[...], evening:[...] },
//     overrides: { '2026-12-12': { afternoon:[{id,start,end}] } },
//     seq, updateTime
//   }
// 有效时间范围 = overrides[date][part] ?? schedule[part]。
// 与 miniprogram/utils/slots.js 是同一套规则（两个目录不共享文件系统，只能各抄一份）。
//
// 顾客端一次 listWeekSchedule 就把配置带回去——不为了取时间再多打一次云函数调用
// （免费额度每月 20 万次，不能随便花）。文档里的库读不占额度。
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

// 日期文档规整：旧的 {date, morning:{...}} 并进 windows 映射。
// 旧时段名直接当 id 用 → 旧预约（bookings.slot='afternoon'）仍然对得上。
function normalizeDayDoc(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const windows = {};
  PART_KEYS.forEach((k) => {
    const w = doc[k];
    if (!w || typeof w !== 'object') return;
    windows[k] = {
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
      windows[id] = {
        open: !!w.open,
        booked: !!w.booked,
        done: !!w.done,
        styles: Array.isArray(w.styles) ? w.styles : [],
      };
    });
  }
  return { date: doc.date || '', windows };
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

// 过期预约的自动结算已挪到定时触发的 sweepOverdue 云函数，
// 这里的读取路径不再做任何写操作。

exports.main = async (event, context) => {
  const { dates } = event;
  let wxCtx = {};
  try {
    wxCtx = typeof cloud.getWXContext === 'function' ? cloud.getWXContext() : {};
  } catch (e) {}
  const openid = (wxCtx && wxCtx.OPENID) || (context && context.OPENID) || null;

  if (!Array.isArray(dates) || dates.length === 0) {
    return { success: false, message: '缺少日期参数' };
  }
  if (dates.length > MAX_DATES) {
    return { success: false, message: '查询日期过多' };
  }
  const clean = dates.filter(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (clean.length === 0) {
    return { success: false, message: '日期格式不正确' };
  }

  try {
    // 时段开放情况属于公共数据
    const tsRes = await db.collection('timeSlots')
      .where({ date: db.command.in(clean) })
      .get();

    const timeSlots = (tsRes.data || [])
      .filter(d => d && d.date)
      .map(d => normalizeDayDoc(d));

    // 我的预约只能查自己的，服务端强制注入 _openid。
    // 返回完整文档：首页的网格和「我的预约」卡片都由这一份数据渲染，
    // 不需要再单独调一次 listMyBookings（那次调用也跑一遍全表结算，是主要开销来源）。
    let myBookings = [];
    if (openid) {
      const bkRes = await db.collection('bookings').where({
        _openid: openid,
      })
        // 只按日期倒序取；同一天内的时间范围先后由客户端按开始时刻排
        .orderBy('date', 'desc')
        .limit(50)
        .get();
      myBookings = bkRes.data;
    }

    return { success: true, timeSlots, myBookings, config: await readConfig() };
  } catch (err) {
    console.error('listWeekSchedule error:', err);
    return { success: false, message: '服务器错误：' + err.message };
  }
};
