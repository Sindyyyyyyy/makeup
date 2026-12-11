// pages/adminSlots/adminSlots.js - 时间管理页
//
// 这里管两件事：
//
//   ① 默认日程：平时默认开放哪几个时间段。上午/下午/晚上每一段都可以有**多个**
//      时间段（例如下午拆成 13:00-15:00、15:00-17:00，各接一位顾客）。
//      每段至少 1 小时，同一天里彼此不能有交集。
//
//   ② 单日调整：页面里的简易课程表，点某一天的上午/下午/晚上，就地把那一段
//      细分成几段（不跳页）。没有单独调整的日期都沿用默认日程。
//
// 时间是数据不是代码：权威值在 timeSlots 集合的 _id='slot_times' 那篇配置文档里，
// 本页通过 adminSlotTimes 云函数读写它。
const { isLoggedIn, clearAdmin } = require('../../utils/role.js');
const {
  PART_DEFS, normalizeConfig, partRanges, hasDayOverride, buildPartRows,
  normHM, toMinutes, computeWeekDates,
} = require('../../utils/slots.js');

const TOKEN_KEY = 'admin_token';
const PART_NAMES = { morning: '上午', afternoon: '下午', evening: '晚上' };

// 分钟数 → 'HH:MM'
function hhmm(m) {
  const n = Math.max(0, Math.min(m, 24 * 60 - 1));
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}

// 新加一段的默认时间：接着上一段往后排 1 小时（没有上一段就从 09:00 开始）
function newRange(ranges, seq) {
  const last = ranges[ranges.length - 1];
  let start = 9 * 60;
  if (last && last.end) {
    const m = toMinutes(last.end);
    if (m !== null) start = m;
  }
  // 别越过 23:00（否则结束时间会溢出一天）
  if (start > 22 * 60) start = 9 * 60;
  return { id: '', _key: `n${seq}`, start: hhmm(start), end: hhmm(start + 60) };
}

Page({
  data: {
    isAdmin: false,
    loading: true,
    saving: false,
    // 默认日程：每一段（上午/下午/晚上）的默认时间段列表
    defaultRows: [],
    // 简易课程表
    weekOffset: 0,
    weekDates: [],
    weekRange: '',
    slots: buildPartRows(null),
    // grid[段索引][日期索引] = 那天这一段的时间范围（{id,start,end,custom}）
    grid: [[], [], []],
    // 编辑某一天某一段的弹窗
    showEditor: false,
    editDate: '',
    editPart: '',
    editPartName: '',
    editRanges: [],
    editCustom: false,
    editSaving: false,
  },

  onLoad() {
    this.setData({ isAdmin: isLoggedIn() });
    this.applyWeek(0);
    this._seq = 0;
  },

  onShow() {
    if (!this.data.isAdmin) return;
    this.loadConfig();
  },

  onPullDownRefresh() {
    if (!this.data.isAdmin) {
      wx.stopPullDownRefresh();
      return;
    }
    this.loadConfig().then(() => wx.stopPullDownRefresh());
  },

  // ============ 周导航 ============
  applyWeek(offset) {
    const weekDates = computeWeekDates(offset);
    this.setData({
      weekOffset: offset,
      weekDates,
      weekRange: `${weekDates[0].dateLabel} - ${weekDates[6].dateLabel}`,
    });
  },

  prevWeek() {
    this.applyWeek(this.data.weekOffset - 1);
    this.buildGrid();
  },

  nextWeek() {
    this.applyWeek(this.data.weekOffset + 1);
    this.buildGrid();
  },

  // ============ 读取配置（一次云调用）============
  async loadConfig() {
    this.setData({ loading: true });
    try {
      const res = await wx.cloud.callFunction({
        name: 'adminSlotTimes',
        data: { action: 'get', token: wx.getStorageSync(TOKEN_KEY) },
      });
      const r = res.result;
      if (!r || !r.success) {
        if (r && r.code === 'UNAUTHORIZED') {
          this.handleAuthFail();
        } else {
          wx.showToast({ title: (r && r.message) || '加载失败', icon: 'none' });
        }
        return;
      }
      // 新服务端返回 config，旧服务端返回 slotTimes，两个都认
      const cfg = normalizeConfig(r.config || r.slotTimes);
      this._cfg = cfg;
      this.setData({ defaultRows: this.buildDefaultRows(cfg) });
      this.buildGrid();
    } catch (e) {
      console.error('读取时段时间失败', e);
      wx.showToast({ title: '加载失败', icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  // 把配置里的默认日程摊成三行（每一行可以有多段）
  buildDefaultRows(cfg) {
    return PART_DEFS.map((p) => ({
      key: p.key,
      name: p.name,
      ranges: (cfg.schedule[p.key] || []).map((r) => ({
        id: r.id,
        _key: r.id || `n${this._seq++}`,
        start: r.start,
        end: r.end,
      })),
    }));
  },

  // 简易课程表：每格显示那天这一段实际生效的时间范围
  buildGrid() {
    const cfg = this._cfg || normalizeConfig(null);
    const dates = this.data.weekDates;
    const grid = [[], [], []];
    PART_DEFS.forEach((part, pIdx) => {
      dates.forEach((day, dIdx) => {
        const custom = hasDayOverride(cfg, day.date, part.key);
        const ranges = partRanges(cfg, day.date, part.key);
        grid[pIdx][dIdx] = ranges.map((r) => ({
          id: r.id,
          start: r.start,
          end: r.end,
          custom,
        }));
      });
    });
    this.setData({ grid, slots: buildPartRows(cfg) });
  },

  // ============ 默认日程编辑 ============
  updateDefault(part, fn) {
    const rows = this.data.defaultRows.map((r) => (
      r.key === part ? { ...r, ranges: fn(r.ranges) } : r
    ));
    this.setData({ defaultRows: rows });
  },

  onDefaultStartChange(e) {
    const { part, idx } = e.currentTarget.dataset;
    const v = normHM(e.detail.value);
    const i = Number(idx);
    this.updateDefault(part, (ranges) => ranges.map((r, k) => (k === i ? { ...r, start: v } : r)));
  },

  onDefaultEndChange(e) {
    const { part, idx } = e.currentTarget.dataset;
    const v = normHM(e.detail.value);
    const i = Number(idx);
    this.updateDefault(part, (ranges) => ranges.map((r, k) => (k === i ? { ...r, end: v } : r)));
  },

  addDefaultRange(e) {
    const { part } = e.currentTarget.dataset;
    this.updateDefault(part, (ranges) => [...ranges, newRange(ranges, this._seq++)]);
  },

  removeDefaultRange(e) {
    const { part, idx } = e.currentTarget.dataset;
    const i = Number(idx);
    this.updateDefault(part, (ranges) => ranges.filter((r, k) => k !== i));
  },

  // 保存默认日程（对所有没有单独调整的日期生效）
  async saveDefault() {
    if (this.data.saving) return;
    const schedule = {};
    this.data.defaultRows.forEach((r) => {
      schedule[r.key] = r.ranges.map((x) => ({ id: x.id || '', start: x.start, end: x.end }));
    });
    this.setData({ saving: true });
    try {
      const res = await wx.cloud.callFunction({
        name: 'adminSlotTimes',
        data: { action: 'setSchedule', schedule, token: wx.getStorageSync(TOKEN_KEY) },
      });
      const r = res.result;
      if (r && r.success) {
        this._cfg = normalizeConfig(r.config);
        this.setData({ defaultRows: this.buildDefaultRows(this._cfg) });
        this.buildGrid();
        const synced = r.synced ? `，${r.synced}个预约已同步` : '';
        wx.showToast({ title: `默认日程已保存${synced}`, icon: 'none', duration: 2500 });
      } else if (r && r.code === 'UNAUTHORIZED') {
        this.handleAuthFail();
      } else {
        wx.showModal({
          title: '保存失败',
          content: (r && r.message) || '操作失败',
          showCancel: false,
        });
      }
    } catch (e) {
      console.error(e);
      wx.showToast({ title: '操作失败', icon: 'none' });
    } finally {
      this.setData({ saving: false });
    }
  },

  // ============ 单日调整（弹窗）============
  openEditor(e) {
    const { date, part } = e.currentTarget.dataset;
    const cfg = this._cfg || normalizeConfig(null);
    const ranges = partRanges(cfg, date, part);
    this.setData({
      showEditor: true,
      editDate: date,
      editPart: part,
      editPartName: PART_NAMES[part] || '',
      editRanges: ranges.map((r) => ({
        id: r.id,
        _key: r.id || `n${this._seq++}`,
        start: r.start,
        end: r.end,
      })),
      editCustom: hasDayOverride(cfg, date, part),
      editSaving: false,
    });
  },

  closeEditor() {
    this.setData({ showEditor: false, editSaving: false });
  },

  noop() {},

  updateEditRanges(fn) {
    this.setData({ editRanges: fn(this.data.editRanges) });
  },

  onRangeStartChange(e) {
    const i = Number(e.currentTarget.dataset.idx);
    const v = normHM(e.detail.value);
    this.updateEditRanges((list) => list.map((r, k) => (k === i ? { ...r, start: v } : r)));
  },

  onRangeEndChange(e) {
    const i = Number(e.currentTarget.dataset.idx);
    const v = normHM(e.detail.value);
    this.updateEditRanges((list) => list.map((r, k) => (k === i ? { ...r, end: v } : r)));
  },

  addRange() {
    this.updateEditRanges((list) => [...list, newRange(list, this._seq++)]);
  },

  removeRange(e) {
    const i = Number(e.currentTarget.dataset.idx);
    this.updateEditRanges((list) => list.filter((r, k) => k !== i));
  },

  // 保存这一天这一段的时间范围
  async saveDay() {
    const { editDate, editPart, editRanges, editSaving } = this.data;
    if (editSaving) return;
    this.setData({ editSaving: true });
    try {
      const res = await wx.cloud.callFunction({
        name: 'adminSlotTimes',
        data: {
          action: 'setDay',
          date: editDate,
          part: editPart,
          ranges: editRanges.map((r) => ({ id: r.id || '', start: r.start, end: r.end })),
          token: wx.getStorageSync(TOKEN_KEY),
        },
      });
      const r = res.result;
      if (r && r.success) {
        this._cfg = normalizeConfig(r.config);
        this.buildGrid();
        this.setData({ showEditor: false });
        const synced = r.synced ? `，${r.synced}个预约已同步` : '';
        wx.showToast({ title: `已保存${synced}`, icon: 'none', duration: 2000 });
      } else if (r && r.code === 'UNAUTHORIZED') {
        this.handleAuthFail();
      } else {
        wx.showModal({
          title: '保存失败',
          content: (r && r.message) || '操作失败',
          showCancel: false,
        });
      }
    } catch (e) {
      console.error(e);
      wx.showToast({ title: '操作失败', icon: 'none' });
    } finally {
      this.setData({ editSaving: false });
    }
  },

  // 恢复默认日程：删掉这一天的单日覆盖
  async restoreDay() {
    const { editDate, editPart, editSaving } = this.data;
    if (editSaving) return;
    this.setData({ editSaving: true });
    try {
      const res = await wx.cloud.callFunction({
        name: 'adminSlotTimes',
        data: {
          action: 'clearDay',
          date: editDate,
          part: editPart,
          token: wx.getStorageSync(TOKEN_KEY),
        },
      });
      const r = res.result;
      if (r && r.success) {
        this._cfg = normalizeConfig(r.config);
        this.buildGrid();
        this.setData({ showEditor: false });
        wx.showToast({ title: '已恢复默认日程', icon: 'none' });
      } else if (r && r.code === 'UNAUTHORIZED') {
        this.handleAuthFail();
      } else {
        wx.showModal({
          title: '操作失败',
          content: (r && r.message) || '操作失败',
          showCancel: false,
        });
      }
    } catch (e) {
      console.error(e);
      wx.showToast({ title: '操作失败', icon: 'none' });
    } finally {
      this.setData({ editSaving: false });
    }
  },

  // 令牌失效：清掉已作废的本地身份，切到未登录提示。
  // 用 clearAdmin 而不是 removeStorageSync——role.js 是登录状态的唯一来源。
  handleAuthFail() {
    clearAdmin();
    this.setData({ isAdmin: false });
  },

  goBack() {
    wx.navigateBack();
  },
});
