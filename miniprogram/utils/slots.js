// utils/slots.js - 时段模型（顾客端与后台共用的一份定义）
//
// 【模型】一天可以开**多个时间范围**，分属上午/下午/晚上三段。
// 例如某天下午拆成 13:00-15:00 和 15:00-17:00 两段，各接一位顾客。
//
// 权威值存在数据库里（timeSlots 集合中 _id='slot_times' 的配置文档），
// 代码里只有「还没配置过」时的兜底默认值。
//
// 配置文档长这样：
//   {
//     schedule: {                      // 默认日程：没有单独调整的日期都沿用
//       morning:   [ {id:'morning', start:'09:30', end:'11:30'} ],
//       afternoon: [ {id:'afternoon', start:'14:00', end:'17:00'} ],
//       evening:   [ {id:'evening', start:'18:00', end:'21:00'} ],
//     },
//     overrides: {                     // 单日覆盖：只写被单独改过的那天/那一段
//       '2026-12-12': { afternoon: [ {id:'w1', start:'13:00', end:'15:00'} ] },
//     },
//     seq: 3,                          // 时间范围 id 的生成计数器
//     updateTime: <serverDate>
//   }
//
// 有效时间范围 = overrides[date][part] ?? schedule[part]（单日覆盖优先，
// 覆盖成空数组表示「这天这一段不接单」）。
// 这条规则在 cloudfunctions/* 里也各抄了一份，改一处要改几处——两个目录不共享
// 文件系统，只能人工同步。
//
// 【旧数据】旧版配置文档是 {morning:{start,end}, afternoon:{...}, evening:{...}}，
// overrides 也是 {date:{morning:{start,end}}}。normalizeConfig() 会把旧形状
// 自动转成新形状，id 沿用 morning/afternoon/evening —— 已经下过的旧预约
// 因此还对得上，不会变成孤儿。
//
// 【日期文档】timeSlots/{date} 存这一天的**状态**，不存时间：
//   { date:'2026-12-12', windows:{ 'afternoon': {open, booked, done, styles} } }
// 旧文档是 {date, morning:{...}, afternoon:{...}, evening:{...}}，
// normalizeDayDoc() 同样会自动转换（旧时段名直接当 id 用）。

// ============ 三段（上午/下午/晚上）============
const PART_DEFS = [
  { key: 'morning', name: '上午' },
  { key: 'afternoon', name: '下午' },
  { key: 'evening', name: '晚上' },
];
const PART_KEYS = PART_DEFS.map(p => p.key);

// 兜底默认值：只在配置文档还不存在时才会被用到
const DEFAULT_SLOT_TIMES = {
  morning: { start: '09:30', end: '11:30' },
  afternoon: { start: '14:00', end: '17:00' },
  evening: { start: '18:00', end: '21:00' },
};

const DOW_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const STATUS_TEXT = {
  pending: '待确认',
  confirmed: '已确认',
  cancelled: '已取消',
  rejected: '已拒绝',
  completed: '已完成',
};

// 时间段字符串统一是 'HH:MM-HH:MM'（**一个**连字符）。
// 订阅消息的 fmtTime / fmtDateTime 用 split('-')[0] 取开始时间，
// 多一个连字符就会取错，改格式前先看那三处。
function formatRange(t) {
  if (!t || !t.start || !t.end) return '';
  return `${t.start}-${t.end}`;
}

// 'HH:MM' → 从 00:00 起的分钟数。格式不对返回 null。
function toMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

// 'H:MM' → 'HH:MM'（picker 给的时间小时可能不带前导 0）
function normHM(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '').trim());
  if (!m) return '';
  return `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`;
}

// ============ 规整 ============

// 规整一个时间范围列表：补 id、校正时间格式、丢掉不认识的条目。
// 允许两种输入：
//   新格式 [{id,start,end}] / 旧格式 {morning:{start,end}, ...}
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
  // 旧格式：{morning:{start,end}}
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

// 把服务端返回的配置整理成规整的新结构：
//   { schedule:{morning:[...],afternoon:[...],evening:[...]},
//     overrides:{ 'YYYY-MM-DD': { morning:[...], ... } },
//     seq:number }
// 旧形状（旧 schedule 缺失 / overrides 是旧结构）在这里自动转换。
function normalizeConfig(raw) {
  const out = { schedule: {}, overrides: {}, seq: 0 };
  if (!raw || typeof raw !== 'object') {
    PART_KEYS.forEach(k => { out.schedule[k] = [{ id: k, ...DEFAULT_SLOT_TIMES[k] }]; });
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
    out.schedule[k] = [{ id: k, ...DEFAULT_SLOT_TIMES[k] }];
  });

  const ov = raw.overrides;
  if (ov && typeof ov === 'object') {
    Object.keys(ov).forEach((date) => {
      const day = ov[date];
      if (!day || typeof day !== 'object') return;
      const clean = {};
      PART_KEYS.forEach((k) => {
        if (!Object.prototype.hasOwnProperty.call(day, k)) return;
        const list = normalizeRangeList(day[k], k);
        // 空数组也是有效覆盖（这天这一段不接单），要保留
        clean[k] = list;
      });
      if (Object.keys(clean).length) out.overrides[date] = clean;
    });
  }

  out.seq = Number(raw.seq) > 0 ? Number(raw.seq) : (out.overrides ? countIds(out) : 0);
  return out;
}

// 统计配置里已经用掉的最大 id 序号（旧的 w1/w2… 继续往后排，不会撞号）
function countIds(cfg) {
  let max = 0;
  const scan = (list) => (list || []).forEach((r) => {
    const m = /^w(\d+)$/.exec(String(r.id || ''));
    if (m) max = Math.max(max, Number(m[1]));
  });
  PART_KEYS.forEach(k => scan(cfg.schedule[k]));
  Object.keys(cfg.overrides || {}).forEach(d => {
    PART_KEYS.forEach(k => scan(cfg.overrides[d][k]));
  });
  return max;
}

// 日期文档规整：旧的 {date, morning:{...}} 自动并进 windows 映射。
// 旧时段名直接当 id 用 → 旧预约（bookings.slot='afternoon'）仍然对得上。
// 两边都有时以 windows 为准（那是新结构，服务端已经在往里写）。
function normalizeDayDoc(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const out = { date: doc.date || '', windows: {} };
  PART_KEYS.forEach((k) => {
    const w = doc[k];
    if (!w || typeof w !== 'object') return;
    out.windows[k] = {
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
      out.windows[id] = {
        open: !!w.open,
        booked: !!w.booked,
        done: !!w.done,
        styles: Array.isArray(w.styles) ? w.styles : [],
      };
    });
  }
  return out;
}

// ============ 查询 ============

// 某一天某一段的有效时间范围列表（单日覆盖优先）
function partRanges(cfg, date, part) {
  const day = cfg && cfg.overrides && cfg.overrides[date];
  if (day && Object.prototype.hasOwnProperty.call(day, part)) {
    return Array.isArray(day[part]) ? day[part] : [];
  }
  return (cfg && cfg.schedule && cfg.schedule[part]) || [];
}

// 某一天三段的时间范围
function dayRanges(cfg, date) {
  const out = {};
  PART_KEYS.forEach((k) => { out[k] = partRanges(cfg, date, k); });
  return out;
}

// 某一天某一段有没有被单独调整过
function hasDayOverride(cfg, date, part) {
  const day = cfg && cfg.overrides && cfg.overrides[date];
  return !!(day && Object.prototype.hasOwnProperty.call(day, part));
}

// 按 id 在某一天里找时间范围（跨三段找）。返回 {part, range} 或 null。
function findRangeById(cfg, date, id) {
  if (!id) return null;
  const parts = dayRanges(cfg, date);
  for (const k of PART_KEYS) {
    const hit = (parts[k] || []).find(r => r.id === id);
    if (hit) return { part: k, range: hit };
  }
  return null;
}

// 把配置里的时间范围和日期文档里的状态合成一份（网格渲染用）。
// 返回 [{id, part, start, end, range, open, booked, done, styles, custom, span}]
// span 是时长（分钟），网格用它把一个时段框的高度按比例分给各个时间范围。
function windowsFor(cfg, date, part, state) {
  const ranges = partRanges(cfg, date, part);
  const custom = hasDayOverride(cfg, date, part);
  return ranges.map((r) => {
    const s = (state && state[r.id]) || {};
    const start = toMinutes(r.start);
    const end = toMinutes(r.end);
    const span = (start !== null && end !== null && end > start) ? (end - start) : 60;
    return {
      id: r.id,
      part,
      start: r.start,
      end: r.end,
      range: formatRange(r),
      open: !!s.open,
      booked: !!s.booked,
      done: !!s.done,
      styles: Array.isArray(s.styles) ? s.styles : [],
      custom,
      span,
    };
  });
}

// 网格的行标题：上午/下午/晚上 + 默认日程的时间跨度。
// 每天的时间范围可能各不相同（化妆师把某天下午拆成两段），行标题只能给一个
// 「默认」的跨度，具体某天以按钮上的时间为准。
function buildPartRows(cfg) {
  return PART_DEFS.map((p, i) => ({
    key: p.key,
    name: p.name,
    _idx: i,
    time: cfg ? partSpan(cfg, p.key) : '',
  }));
}

// 默认日程里某一段的整体跨度（行标题上显示的时间），例如 '13:00-17:00'。
// 单日调整过的时间不在这里体现（每一天都可能不一样，行标题放不下）。
function partSpan(cfg, part) {
  const list = (cfg && cfg.schedule && cfg.schedule[part]) || [];
  if (!list.length) return '';
  let minS = null;
  let maxE = null;
  list.forEach((r) => {
    const s = toMinutes(r.start);
    const e = toMinutes(r.end);
    if (s === null || e === null) return;
    if (minS === null || s < minS) minS = s;
    if (maxE === null || e > maxE) maxE = e;
  });
  if (minS === null) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(minS / 60))}:${p(minS % 60)}-${p(Math.floor(maxE / 60))}:${p(maxE % 60)}`;
}

// 一份预约的开始时刻（用来排序）。优先查配置里的时间范围，
// 查不到就从预约自带的 slotName 快照里切。
function bookingStart(cfg, b) {
  const hit = findRangeById(cfg, b.date, b.slot);
  if (hit) return toMinutes(hit.range.start);
  const snap = String((b && b.slotName) || '').split('-')[0];
  return toMinutes(snap);
}

// ============ 时间判定 ============

// 该时间范围是否已经过去（dateStr 为 YYYY-MM-DD；endTime 为 'HH:MM'；now 缺省取设备当前时间）
//
// 结束时刻来自配置（有效时间的 end），不再是写死的整数小时——
// 原来 SLOT_END_HOUR 上午写 11 点、实际时段到 11:30，白白少卖半小时。
function isSlotExpired(dateStr, endTime, now) {
  const end = toMinutes(endTime);
  if (end === null) return false;
  const cur = now || new Date();
  const today = formatDate(cur);
  if (dateStr < today) return true;
  if (dateStr > today) return false;
  return cur.getHours() * 60 + cur.getMinutes() >= end;
}

// 该时间范围是否已经**开始**（dateStr 为 YYYY-MM-DD；startTime 为 'HH:MM'；now 缺省取设备当前时间）
//
// 「开始时间即截止」：晚上 18:00-21:00 的时段，过了 18:00 顾客端就显示「已超时」，
// 不能再约——临时约对化妆师不利（只剩一两小时，妆造根本做不完）。
//
// 它和 isSlotExpired（按**结束**时刻）是两件事，别混用：
//   isSlotExpired → 这个时段已经结束（后台课程表用它判断这一格翻篇了）
//   isSlotStarted  → 这个时段已经开始（顾客端用它判断还能不能约）
// 后台的规则按化妆师的决定保持不变（仍按结束时间），只有顾客端按开始时间。
function isSlotStarted(dateStr, startTime, now) {
  const start = toMinutes(startTime);
  if (start === null) return false;
  const cur = now || new Date();
  const today = formatDate(cur);
  if (dateStr < today) return true;
  if (dateStr > today) return false;
  return cur.getHours() * 60 + cur.getMinutes() >= start;
}

function formatDate(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

// 根据周偏移计算周一~周日 7 天的日期信息
function computeWeekDates(weekOffset) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dow = (today.getDay() + 6) % 7;
  const monday = new Date(today);
  monday.setDate(today.getDate() - dow + (weekOffset || 0) * 7);
  const todayStr = formatDate(today);

  const weekDates = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    const dateStr = formatDate(d);
    weekDates.push({
      date: dateStr,
      dow: DOW_LABELS[i],
      dateLabel: `${d.getMonth() + 1}/${d.getDate()}`,
      isToday: dateStr === todayStr,
      isPast: dateStr < todayStr,
      _idx: i,
    });
  }
  return weekDates;
}

module.exports = {
  PART_DEFS,
  PART_KEYS,
  DEFAULT_SLOT_TIMES,
  DOW_LABELS,
  STATUS_TEXT,
  formatRange,
  toMinutes,
  normHM,
  normalizeRangeList,
  normalizeConfig,
  normalizeDayDoc,
  partRanges,
  dayRanges,
  hasDayOverride,
  findRangeById,
  windowsFor,
  buildPartRows,
  partSpan,
  bookingStart,
  formatDate,
  isSlotExpired,
  isSlotStarted,
  computeWeekDates,
};
