// cloudfunctions/adminSlotTimes - 化妆师设置时间范围
//
// 「时间管理」页的全部读写都走这里。配置文档在 timeSlots 集合的
// _id='slot_times' 上（该文档没有 date 字段，所以按日期查时段表的所有查询
// 都不会命中它）。
//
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
// 有效时间范围 = overrides[date][part] ?? schedule[part]（单日覆盖优先）。
// 这段规则在 miniprogram/utils/slots.js 里也有一份，两边必须一致。
//
// 旧配置文档是 {morning:{start,end}, afternoon:{...}, evening:{...}}，
// 读的时候自动转成新结构（id 沿用 morning/afternoon/evening，旧预约还对得上），
// 第一次写入就变成新结构。
//
// 改时间时同步更新还没完成的预约（bookings.slotName）：时间是化妆师的作息，
// 顾客是照着时间来的，改了不跟着改顾客会白跑一趟。
const cloud = require('wx-server-sdk');
const crypto = require('crypto');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();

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

// ============ 时段配置 ============
const CONFIG_DOC_ID = 'slot_times';
const PART_KEYS = ['morning', 'afternoon', 'evening'];
const PART_LABELS = { morning: '上午', afternoon: '下午', evening: '晚上' };
// 兜底默认值：只在配置文档还不存在时用得到
const DEFAULT_TIMES = {
  morning: { start: '09:30', end: '11:30' },
  afternoon: { start: '14:00', end: '17:00' },
  evening: { start: '18:00', end: '21:00' },
};
// 单个时间范围的最短时长（分钟）。低于这个数就没法做一单化妆。
const MIN_DURATION = 60;
// 一天最多几个时间范围（防呆）
const MAX_RANGES = 12;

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

function rangeOf(r) {
  return `${r.start}-${r.end}`;
}

// 两段时间是否重叠（[start, end) 半开区间，相邻不算重叠）
function overlaps(a, b) {
  return toMinutes(a.start) < toMinutes(b.end) && toMinutes(b.start) < toMinutes(a.end);
}

// 规整一个时间范围列表：校正格式、丢掉坏数据。
// 两种输入都认：[{id,start,end}]（新）和 {morning:{start,end}}（旧）。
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

// 读配置文档并转成新结构（旧形状在这里自动转换）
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
      PART_KEYS.forEach((k) => {
        if (!Object.prototype.hasOwnProperty.call(day, k)) return;
        clean[k] = normalizeRangeList(day[k], k);
      });
      if (Object.keys(clean).length) out.overrides[date] = clean;
    });
  }
  out.seq = Number(raw.seq) > 0 ? Number(raw.seq) : countIds(out);
  return out;
}

// 已经用掉的最大 w 序号（旧的 w1/w2… 继续往后排，不会撞号）
function countIds(cfg) {
  let max = 0;
  const scan = (list) => (list || []).forEach((r) => {
    const m = /^w(\d+)$/.exec(String(r.id || ''));
    if (m) max = Math.max(max, Number(m[1]));
  });
  PART_KEYS.forEach(k => scan(cfg.schedule[k]));
  Object.keys(cfg.overrides || {}).forEach((d) => {
    PART_KEYS.forEach(k => scan(cfg.overrides[d][k]));
  });
  return max;
}

// 某一天某一段的有效时间范围（单日覆盖优先）
function partRanges(cfg, date, part) {
  const day = cfg.overrides && cfg.overrides[date];
  if (day && Object.prototype.hasOwnProperty.call(day, part)) {
    return Array.isArray(day[part]) ? day[part] : [];
  }
  return cfg.schedule[part] || [];
}

// 某一天三段的有效时间范围
function dayRanges(cfg, date) {
  const out = {};
  PART_KEYS.forEach(k => { out[k] = partRanges(cfg, date, k); });
  return out;
}

// 按 id 在某一天里找时间范围。返回 {part, range} 或 null。
function findRangeById(cfg, date, id) {
  if (!id) return null;
  const parts = dayRanges(cfg, date);
  for (const k of PART_KEYS) {
    const hit = (parts[k] || []).find(r => r.id === id);
    if (hit) return { part: k, range: hit };
  }
  return null;
}

// 读配置文档。文档还不存在时退回默认值（首次使用前就是这个样子）
async function readConfig() {
  try {
    const res = await db.collection('timeSlots').doc(CONFIG_DOC_ID).get();
    return normalizeConfig(res && res.data);
  } catch (e) {
    // 文档不存在（-502003）等情况都按「还没配置过」处理
    return normalizeConfig(null);
  }
}

// 写配置文档。整篇覆盖——这篇文档只归它自己用，没有别人往里写东西。
async function writeConfig(cfg) {
  await db.collection('timeSlots').doc(CONFIG_DOC_ID).set({
    data: {
      schedule: cfg.schedule,
      overrides: cfg.overrides || {},
      seq: cfg.seq,
      updateTime: db.serverDate(),
    },
  });
}

// 云函数运行时区不保证是东八区，统一按 UTC+8 计算「今天」
function beijingToday() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// 校验并规整一段的时间范围列表。
// allowedIds：这批范围里允许沿用的 id（= 改之前那一段的范围 id）。
// 不在名单里的 id 一律换成新 id，免得客户端乱传 id 把别的时段的预约挂错。
function buildRanges(raw, label, allowedIds, cfg) {
  if (!Array.isArray(raw)) return { error: `${label}的时间范围格式不正确` };
  if (raw.length > MAX_RANGES) return { error: `${label}最多 ${MAX_RANGES} 个时间范围` };
  const out = [];
  const used = {};
  for (const item of raw) {
    if (!item || typeof item !== 'object') return { error: `${label}的时间范围格式不正确` };
    const start = normHM(item.start);
    const end = normHM(item.end);
    const s = toMinutes(start);
    const e = toMinutes(end);
    if (s === null || e === null) return { error: `${label}的时间格式不正确（应为 HH:MM）` };
    if (s >= e) return { error: `${label}的开始时间必须早于结束时间` };
    if (e - s < MIN_DURATION) return { error: `${label}的每个时间范围至少需要 ${MIN_DURATION / 60} 小时` };

    let id = String(item.id || '');
    if (!id || !allowedIds.has(id) || used[id]) {
      id = `w${cfg.seq + 1}`;
      cfg.seq += 1;
    }
    used[id] = true;
    out.push({ id, start, end });
  }
  // 同一段里的时间范围不能有交集（相邻不算重叠）
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      if (overlaps(out[i], out[j])) {
        return { error: `${label}的 ${out[i].start}-${out[i].end} 和 ${out[j].start}-${out[j].end} 有重叠` };
      }
    }
  }
  return { ranges: out };
}

// 查还有效预约（pending / confirmed），用来判断某个时间范围能不能删。
// 只按 status 单字段过滤（复合条件查询要数据库索引），日期和时段在内存里筛。
async function findActiveBookings(dateFilter) {
  const today = beijingToday();
  try {
    const res = await db.collection('bookings')
      .where({ status: db.command.in(['pending', 'confirmed']) })
      .limit(100)
      .get();
    return (res.data || []).filter(b => (
      b && b.date >= today && (!dateFilter || b.date === dateFilter)
    ));
  } catch (e) {
    console.warn('findActiveBookings 查询失败:', e.message);
    return [];
  }
}

// 同步还没完成的预约的 slotName。
//
// **每条预约按它自己那天的有效时间范围写**：某天有单日覆盖时，那天的预约要写
// 覆盖值，不能跟着默认日程走。
//
// dateFilter 为 null 表示「今天及以后的所有日期」，给一个日期则只处理那一天。
async function syncBookings(cfg, dateFilter) {
  const targets = await findActiveBookings(dateFilter);
  let n = 0;
  for (const b of targets) {
    const hit = findRangeById(cfg, b.date, b.slot);
    if (!hit) continue;           // 这个时间范围已经不在日程里了，预约保持原样
    const range = rangeOf(hit.range);
    if (b.slotName === range) continue;
    try {
      await db.collection('bookings').doc(b._id).update({
        data: { slotName: range, updateTime: db.serverDate() },
      });
      n++;
    } catch (e) {
      console.warn('syncBookings 更新失败', b._id, e.message);
    }
  }
  return n;
}

// 把 overrides 里已经过去的日期剪掉，文档不会无限膨胀
function pruneOverrides(overrides) {
  const today = beijingToday();
  const out = {};
  Object.keys(overrides || {}).forEach((date) => {
    if (date >= today) out[date] = overrides[date];
  });
  return out;
}

exports.main = async (event) => {
  if (!verifyAdmin(event)) {
    return { success: false, message: '权限验证失败，请重新登录', code: 'UNAUTHORIZED' };
  }

  const action = (event && event.action) || 'get';

  try {
    // ============ 读取当前配置 ============
    if (action === 'get') {
      const cfg = await readConfig();
      const defaults = {};
      PART_KEYS.forEach(k => { defaults[k] = [{ id: k, ...DEFAULT_TIMES[k] }]; });
      return { success: true, config: cfg, defaults };
    }

    // ============ 改默认日程（三段一起改）============
    if (action === 'setSchedule') {
      const raw = (event && event.schedule) || {};
      const cfg = await readConfig();
      const next = { schedule: {}, overrides: pruneOverrides(cfg.overrides), seq: cfg.seq };
      for (const k of PART_KEYS) {
        const allowed = new Set((cfg.schedule[k] || []).map(r => r.id));
        const built = buildRanges(raw[k], PART_LABELS[k], allowed, next);
        if (built.error) return { success: false, message: built.error };
        next.schedule[k] = built.ranges;
      }
      // 默认日程整体（三段之间）也不能有交集：否则某天沿用默认日程时会撞车
      const all = [];
      PART_KEYS.forEach(k => { all.push(...next.schedule[k].map(r => ({ ...r, part: k }))); });
      for (let i = 0; i < all.length; i++) {
        for (let j = i + 1; j < all.length; j++) {
          if (overlaps(all[i], all[j])) {
            return {
              success: false,
              message: `${PART_LABELS[all[i].part]}的 ${all[i].start}-${all[i].end} 和 `
                + `${PART_LABELS[all[j].part]}的 ${all[j].start}-${all[j].end} 有重叠`,
            };
          }
        }
      }

      // 删掉的时间范围如果还有有效预约，就拒绝保存——留着预约却让时段消失，
      // 化妆师会以为那一单没了。
      const removedIds = [];
      PART_KEYS.forEach(k => {
        const before = new Set((cfg.schedule[k] || []).map(r => r.id));
        (next.schedule[k] || []).forEach(r => before.delete(r.id));
        before.forEach(id => removedIds.push(id));
      });
      if (removedIds.length) {
        const active = await findActiveBookings(null);
        const hit = active.find(b => removedIds.indexOf(b.slot) >= 0);
        if (hit) {
          return {
            success: false,
            message: `${hit.date} 的 ${hit.slotName || hit.slot} 还有预约，不能删掉这个时间范围`,
          };
        }
      }

      await writeConfig(next);
      const synced = await syncBookings(next, null);
      return { success: true, message: '默认日程已保存', config: next, synced };
    }

    // ============ 单日覆盖：某天某段单独设 ============
    if (action === 'setDay' || action === 'clearDay') {
      const date = event && event.date;
      const part = event && event.part;
      if (!date || !part) return { success: false, message: '参数不完整' };
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { success: false, message: '日期格式不正确' };
      if (!PART_KEYS.includes(part)) return { success: false, message: '无效时段' };

      const cfg = await readConfig();

      if (action === 'clearDay') {
        const day = cfg.overrides[date];
        if (!day || !Object.prototype.hasOwnProperty.call(day, part)) {
          return { success: true, message: '这一天本来就是默认日程', config: cfg };
        }
        delete day[part];
        if (!Object.keys(day).length) delete cfg.overrides[date];
        cfg.overrides = pruneOverrides(cfg.overrides);
        await writeConfig(cfg);
        const synced = await syncBookings(cfg, date);
        return { success: true, message: '已恢复默认日程', config: cfg, synced };
      }

      // 沿用 id 的白名单：这一天这一段**当前生效**的范围（单日覆盖 ?? 默认日程）
      const current = partRanges(cfg, date, part);
      const allowed = new Set(current.map(r => r.id));
      const next = { schedule: cfg.schedule, overrides: cfg.overrides, seq: cfg.seq };
      const built = buildRanges(event.ranges, `${date} ${PART_LABELS[part]}`, allowed, next);
      if (built.error) return { success: false, message: built.error };

      // 这一天的三段有效范围不能互相重叠
      const day = dayRanges(next, date);
      day[part] = built.ranges;
      const flat = [];
      PART_KEYS.forEach(k => { flat.push(...day[k].map(r => ({ ...r, part: k }))); });
      for (let i = 0; i < flat.length; i++) {
        for (let j = i + 1; j < flat.length; j++) {
          if (overlaps(flat[i], flat[j])) {
            return {
              success: false,
              message: `${PART_LABELS[flat[i].part]}的 ${flat[i].start}-${flat[i].end} 和 `
                + `${PART_LABELS[flat[j].part]}的 ${flat[j].start}-${flat[j].end} 有重叠`,
            };
          }
        }
      }

      // 删掉的时间范围如果还有有效预约，拒绝保存
      const removedIds = [];
      current.forEach(r => { if (!built.ranges.some(n => n.id === r.id)) removedIds.push(r.id); });
      if (removedIds.length) {
        const active = await findActiveBookings(date);
        const hit = active.find(b => removedIds.indexOf(b.slot) >= 0);
        if (hit) {
          return {
            success: false,
            message: `${hit.slotName || hit.slot} 还有预约，不能删掉这个时间范围`,
          };
        }
      }

      if (!next.overrides[date]) next.overrides[date] = {};
      next.overrides[date][part] = built.ranges;
      next.overrides = pruneOverrides(next.overrides);
      await writeConfig(next);
      const synced = await syncBookings(next, date);
      return { success: true, message: '已保存这一天的时间', config: next, synced };
    }

    return { success: false, message: '无效操作' };
  } catch (err) {
    console.error('adminSlotTimes error:', err);
    return { success: false, message: '服务器错误：' + err.message };
  }
};
