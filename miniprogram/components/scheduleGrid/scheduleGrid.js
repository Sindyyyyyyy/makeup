// components/scheduleGrid/scheduleGrid.js - 课程表（唯一副本）
// 化妆师后台首页（components/adminPanel）里的课程表。
//
// 一个「时段框」（某一天的上午/下午/晚上）里可能有**多个时间范围**：
// 化妆师把某天下午拆成 13:00-15:00 和 15:00-17:00，两段各接一位顾客。
// 每个时间范围一个按钮，竖着排在这个框里，按钮高度按时间范围时长分摊：
// 只开一段 → 占满整个框；开两段 → 各占一半。
//
// 时间范围的**起止时间**在「时间管理」页改（pages/adminSlots）：
// 那里有一个简易课程表，点某一天的某个时段就能把它拆成几段。
// 这里只管开关预约、设妆造、看顾客详情。
//
// 方法必须放在 methods 下：Component 会静默丢弃顶层方法。
const {
  PART_DEFS, computeWeekDates, isSlotExpired, isSlotStarted,
  normalizeConfig, normalizeDayDoc, windowsFor, buildPartRows,
} = require('../../utils/slots.js');
const { isLoggedIn } = require('../../utils/role.js');
const styleCache = require('../../utils/styleCache.js');

const TOKEN_KEY = 'admin_token';

// 「操作说明」的正文。整段存成一个用 \n 连起来的字符串，而不是逐条 <view>：
// <text> 组件会把 \n 渲染成换行，这样 -webkit-line-clamp 才能精确地按「行」
// 截断（拆成多个子节点时它们会变成 flex item，截断粒度会变成「条」而不是「行」）。
const TIPS_TEXT = [
  '· 点击格子可开放/关闭该时段，并添加该时段可画的妆造与价格',
  '· 一个时段框里可以有多个时间段（例如下午拆成 13:00-15:00、15:00-17:00），竖着排',
  '· 开放后顾客即可预约该时段，并在下单时选择妆造',
  '· 已有预约的时段无法关闭，请先在预约列表中处理',
  '· 已完成的时段默认不可点击，妆造与状态均已锁定',
  '· 今天以前的时段除「已完成」外一律显示「时段已过」，不再接受修改',
  '· 时间段过了会自动结算：开始了还没人约的显示「不可约」；开始了还没确认的预约自动拒绝；已确认的过了结束时刻自动标完成',
  '· 当天已开始、没人预约的时段显示「不可约」；已过结束时刻的显示「时段已过」；已预约/已完成的仍保留原状态，方便查看和处理',
  '· 每个时间段的起止时间在「时间管理」里改：点某一天的上午/下午/晚上，就能把它拆成几段',
].join('\n');

// 网格单元格的统一形状。buildGrid 统一产出，弹窗和打补丁都读它。
//
// past 是「这一格不该再改了」，跟 open/booked/done 无关，显示成「时段已过」并置灰
// （和顾客端首页一致）。两种来源：
//   1. pastDate —— 整个日期已经过去了。除「已完成」外一律算。
//   2. expiredSlot —— 就是今天，且这个时间范围的结束时刻已过（如上午 11 点后再看
//      09:30-11:30）。没有预约的格子这时也翻篇了；已有预约或已完成的要留着，
//      她还得靠这一格看到「这天有人来过」并去处理。
//
// unavailable 是「不可约」：这个时间范围**已经开始**（过了开始时刻）却还没人预约。
// 临时约来不及，所以它不能再被约上 —— 顾客端到点就从可约列表里消失，
// 服务端 createBooking 也按开始时刻拒单；后台这边把它明确写成「不可约」，
// 而不是继续挂着「开放中」让人以为还能约。
// 服务端定时结算（cloudfunctions/sweepOverdue）同时按规则②把这类格子上
// 「待确认」的预约自动拒绝、按规则③把「已确认」的自动标完成，
// 所以这里显示的状态和库里的最终状态是一致的。
//
// custom 为真表示这一天的这一段被单独调整过时间，界面上标一个小钟。
function toCell(w, pastDate, expiredSlot, startedSlot) {
  const booked = !!w.booked;
  const done = !!w.done;
  const past = done ? false : (!!pastDate || (!!expiredSlot && !booked));
  return {
    id: w.id,
    part: w.part,
    open: !!w.open,
    booked,
    done,
    styles: Array.isArray(w.styles) ? w.styles : [],
    past,
    // 不可约 = 已开始 + 没人约 + 还没翻篇（past 优先显示「时段已过」）
    unavailable: !past && !booked && !done && !!startedSlot,
    // 只表示「就是今天且这个时间范围的结束时刻已过」，整个日期过去的格子不算，
    // 用来区分点击时给哪句提示
    expired: !!expiredSlot && !pastDate,
    time: w.range,
    tStart: w.start,
    tEnd: w.end,
    custom: !!w.custom,
    // 按钮高度按时间范围时长分摊（分钟数）
    span: w.span,
  };
}

Component({
  properties: {
    // 是否显示底部「操作说明」（后台首页为 false，时间管理页为 true）
    showTips: { type: Boolean, value: false },
    // 为 false 时不拉数据。挂载在已登录分支里就够用，保留以备宿主要做懒加载
    active: { type: Boolean, value: true },
  },

  data: {
    weekOffset: 0,
    weekDates: [],
    weekRange: '',
    slots: buildPartRows(null),
    // grid[段索引][日期索引] = 那天这一段的时间范围按钮数组（后台全部显示，
    // 化妆师要看到哪些还没开放）
    grid: [[], [], []],
    loading: false,
    // 妆造编辑弹窗
    showStyleModal: false,
    modalDate: '',
    modalSlot: '',
    modalPart: '',
    modalSlotName: '',
    // 弹窗里只读显示这一段的时间（改时间请到「时间管理」页）
    modalTimeRange: '',
    modalIsOpen: false,
    modalBooked: false,
    modalDone: false,
    modalStyles: [],
    quickStyles: [],
    saving: false,
    // 只读顾客信息弹窗
    showUserProfile: false,
    userInfo: null,
    userNickname: '',
    userInfoHint: '',
    // 「想画的妆容照片」的 https 临时链接（存在这一单上，不在顾客资料上）
    userStyleRefUrls: [],
    // 底部「操作说明」默认收起（只露两行），点标题右边的三角展开/收起
    tipsExpanded: false,
    tipsText: TIPS_TEXT,
  },

  lifetimes: {
    attached() {
      this.applyWeek(0);
      // 时段配置：默认日程 + 单日覆盖。服务端随 adminListSlots 一起带回来，
      // 不为了取时间再多打一次云函数调用。
      this._cfg = normalizeConfig(null);
      this._tsMap = {};
      if (this.data.active && isLoggedIn()) {
        this.loadSlots();
        // 妆造库不进弹窗就没用，但快捷按钮是弹窗里最常点的东西，先拉好省得她等
        this.loadStyleLibrary();
      }
    },
  },

  methods: {
    // 宿主调用：重新拉时段表。妆造库走 styleCache 的 5 分钟共享缓存——
    // 妆容管理页每次增删都会把新列表写回缓存（连时间戳一起刷新），所以
    // 「刚改完妆造就返回时段管理」拿到的必然是最新的一份，不必每次都绕过缓存。
    // 妆造库真过期时 getStyles 会自己去云端取，这里不用管。
    // 返回 Promise，宿主可 await。
    reload() {
      if (!this.data.active || !isLoggedIn()) return Promise.resolve();
      return this.loadSlots();
    },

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
      this.loadSlots();
    },

    nextWeek() {
      this.applyWeek(this.data.weekOffset + 1);
      this.loadSlots();
    },

    // 令牌失效：**不动登录状态**，只提示并把决定权交给宿主。
    // 后台首页的 handleAuthFail() 会先静默重签、失败才清身份；别的页面则直接
    // 切到未登录提示。组件自己 wx.removeStorageSync 会把重签这条路掐断。
    handleAuthFail() {
      wx.showToast({ title: '登录已过期，请重新登录', icon: 'none' });
      this.triggerEvent('authfail');
    },

    async loadSlots() {
      const weekDates = this.data.weekDates;
      if (!weekDates.length || !isLoggedIn()) return;
      this.setData({ loading: true });
      try {
        const res = await wx.cloud.callFunction({
          name: 'adminListSlots',
          data: {
            token: wx.getStorageSync(TOKEN_KEY),
            startDate: weekDates[0].date,
            endDate: weekDates[6].date,
          },
        });
        if (res.result && res.result.success) {
          const tsMap = {};
          (res.result.slots || []).forEach((s) => {
            const doc = normalizeDayDoc(s);
            if (doc && doc.date) tsMap[doc.date] = doc;
          });
          // 时段配置（默认日程 + 单日覆盖）跟着这次调用一起回来
          this._tsMap = tsMap;
          this._cfg = normalizeConfig(res.result.config || res.result.slotTimes);
          this.buildGrid();
        } else if (res.result && res.result.code === 'UNAUTHORIZED') {
          this.handleAuthFail();
        } else {
          wx.showToast({ title: (res.result && res.result.message) || '加载失败', icon: 'none' });
        }
      } catch (e) {
        console.error(e);
        wx.showToast({ title: '加载失败', icon: 'none' });
      } finally {
        this.setData({ loading: false });
      }
    },

    // 按「日期 × 上/下午/晚上」算出网格。
    // 每个时段框里排该天的**全部**时间范围（后台要把没开放的也显示出来，
    // 否则她不知道还能开哪一段）。
    buildGrid() {
      const cfg = this._cfg || normalizeConfig(null);
      const tsMap = this._tsMap || {};
      const dates = this.data.weekDates;
      const grid = [[], [], []];
      PART_DEFS.forEach((part, pIdx) => {
        dates.forEach((day, dIdx) => {
          const doc = tsMap[day.date];
          const state = doc ? doc.windows : null;
          const list = windowsFor(cfg, day.date, part.key, state);
          grid[pIdx][dIdx] = list.map((w) => toCell(
            { ...w, part: part.key },
            day.isPast,
            isSlotExpired(day.date, w.end),
            isSlotStarted(day.date, w.start),
          ));
        });
      });
      this.setData({ grid, slots: buildPartRows(cfg) });
    },

    // 按日期 + 时间范围 id 取出网格中的状态
    findCell(date, slot) {
      const dates = this.data.weekDates;
      const dIdx = dates.findIndex(d => d.date === date);
      if (dIdx < 0) return null;
      for (let p = 0; p < this.data.grid.length; p++) {
        const list = this.data.grid[p][dIdx] || [];
        const hit = list.find(c => c.id === slot);
        if (hit) return hit;
      }
      return null;
    },

    // ============ 操作说明（可折叠）============
    // 点标题行右边的三角展开/收起。纯本地状态，不发任何云函数调用。
    toggleTips() {
      this.setData({ tipsExpanded: !this.data.tipsExpanded });
    },

    // ============ 妆造编辑 ============
    // 点击格子：未开放 → 填写妆造并开放；已开放 → 编辑已开放时段的妆造
    onSlotToggle(e) {
      const { date, slot, part, past, expired, unavailable } = e.currentTarget.dataset;
      if (past) {
        // 已过去的日期 vs 就是今天但这个时段已经过了——两种都说得通，给不同的提示
        const title = expired ? '该时段今天已经过了' : '已过去的日期无需开放';
        return wx.showToast({ title, icon: 'none' });
      }
      // 不可约：时间范围已经开始，还没结束（结束之后归「时段已过」）。
      // 这时候再开放也没有意义——顾客端到点就看不到它了，服务端也拒单。
      if (unavailable) {
        return wx.showToast({ title: '该时段今天已经开始了，不能再开放预约', icon: 'none' });
      }
      const cell = this.findCell(date, slot);
      // 已完成的时段默认不可点击：妆造与状态都已归档，不再允许任何修改
      if (cell && cell.done) return;
      const open = !!(cell && cell.open);
      const partName = { morning: '上午', afternoon: '下午', evening: '晚上' }[part] || '';

      this.setData({
        showStyleModal: true,
        modalDate: date,
        modalSlot: slot,
        modalPart: part,
        // 弹窗标题带上这一格的时间（哪一段、多长），一眼能看出来
        modalSlotName: `${date} ${partName} ${cell ? cell.time : ''}`.trim(),
        modalTimeRange: (cell && cell.time) || '',
        modalIsOpen: open,
        modalBooked: !!(cell && cell.booked),
        modalDone: !!(cell && cell.done),
        modalStyles: (cell && cell.styles ? cell.styles : []).map(s => ({ name: s.name, price: String(s.price) })),
      });
      // 这里刻意不调任何云函数：打开弹窗只是一次本地渲染，
      // 顾客资料等她真的点「详细信息」再查（云函数调用次数是稀缺的）
    },

    // 「详细信息」：一次调用拿到「预约 + 顾客资料」。
    // 顾客 openid 只存在 bookings 里，客户端拿不到，所以由 adminGetUserProfile
    // 传 date+slot 让服务端自己去解析——比「先查 bookings 再查 users」少一次调用。
    async openFirstBookingDetail() {
      const { modalDate, modalSlot } = this.data;
      wx.showLoading({ title: '加载中', mask: true });
      try {
        const res = await wx.cloud.callFunction({
          name: 'adminGetUserProfile',
          data: { token: wx.getStorageSync(TOKEN_KEY), date: modalDate, slot: modalSlot },
        });
        const r = res.result;
        if (!r || !r.success) {
          if (r && r.code === 'UNAUTHORIZED') {
            this.handleAuthFail();
          } else {
            wx.showToast({ title: (r && r.message) || '读取失败', icon: 'none' });
          }
          return;
        }
        // 没有对应预约记录（历史脏数据：时段被占了但 bookings 里查无此单）
        if (!r.booking) {
          return wx.showToast({ title: '未找到该时段的预约记录', icon: 'none' });
        }
        this.setData({
          showUserProfile: true,
          userInfo: r.exists ? r.info : null,
          userNickname: (r.profile && r.profile.nickname) || '',
          // 参考图的 https 临时链接（空数组 = 顾客这次没传）
          userStyleRefUrls: r.styleRefUrls || [],
          userInfoHint: r.exists ? '顾客自己填写，以这里显示的为准' : '该顾客还没有填写个人信息',
        });
      } catch (e) {
        console.error('读取顾客资料失败', e);
        wx.showToast({ title: '读取失败', icon: 'none' });
      } finally {
        wx.hideLoading();
      }
    },

    closeUserProfile() {
      // 参考图也一起清掉：不然下次打开别人的资料时会残留上一次的图
      this.setData({ showUserProfile: false, userStyleRefUrls: [] });
    },

    closeStyleModal() {
      this.setData({ showStyleModal: false, showUserProfile: false, userStyleRefUrls: [] });
    },

    noop() {},

    // 妆造库 → 时段弹窗里的快捷按钮
    // 走 styleCache 的共享缓存：妆容管理页也在维护同一份库，原来两边各拉一次。
    // 缓存只存「妆造有哪些」，不存令牌，也不绕过服务端的 UNAUTHORIZED。
    async loadStyleLibrary() {
      try {
        const r = await styleCache.getStyles();
        if (r && r.success) {
          this.setData({
            quickStyles: (r.styles || []).map(s => ({ name: s.name, price: String(s.price) })),
          });
        } else if (r && r.code === 'UNAUTHORIZED') {
          this.handleAuthFail();
        } else if (r) {
          // 妆造库是可选依赖，报错只提示不阻塞时段管理
          const msg = r.message || '';
          if (msg.length > 18) {
            wx.showModal({ title: '妆造库提示', content: msg, showCancel: false });
          }
        }
      } catch (e) {
        console.error('loadStyleLibrary error:', e);
      }
    },

    addStyleRow() {
      if (this.data.modalBooked) {
        return wx.showToast({ title: '该时段已有预约，不能修改妆造', icon: 'none' });
      }
      if (this.data.modalStyles.length >= 10) {
        return wx.showToast({ title: '妆造最多添加 10 个', icon: 'none' });
      }
      this.setData({ 'modalStyles': [...this.data.modalStyles, { name: '', price: '' }] });
    },

    // 点击常用妆造：优先填入第一个空行，否则追加到末尾
    onQuickStyle(e) {
      if (this.data.modalBooked) {
        return wx.showToast({ title: '该时段已有预约，不能修改妆造', icon: 'none' });
      }
      const q = this.data.quickStyles[Number(e.currentTarget.dataset.idx)];
      if (!q) return;

      const list = this.data.modalStyles.slice();
      if (list.some(s => (s.name || '').trim() === q.name)) {
        return wx.showToast({ title: `「${q.name}」已在列表中`, icon: 'none' });
      }
      if (list.length >= 10) {
        return wx.showToast({ title: '妆造最多添加 10 个', icon: 'none' });
      }
      const emptyIdx = list.findIndex(s => !(s.name || '').trim());
      if (emptyIdx >= 0) {
        list[emptyIdx] = { name: q.name, price: q.price };
      } else {
        list.push({ name: q.name, price: q.price });
      }
      this.setData({ modalStyles: list });
    },

    removeStyleRow(e) {
      if (this.data.modalBooked) {
        return wx.showToast({ title: '该时段已有预约，不能修改妆造', icon: 'none' });
      }
      const idx = Number(e.currentTarget.dataset.idx);
      const list = this.data.modalStyles.slice();
      list.splice(idx, 1);
      this.setData({ modalStyles: list });
    },

    onStyleNameInput(e) {
      this.setData({ [`modalStyles[${e.currentTarget.dataset.idx}].name`]: e.detail.value });
    },

    onStylePriceInput(e) {
      this.setData({ [`modalStyles[${e.currentTarget.dataset.idx}].price`]: e.detail.value });
    },

    // 就地更新一个时间范围的状态。
    // adminSetTimeSlot 会在响应里回传它刚写进去的那个时间范围状态，
    // 所以「保存妆造」「关闭时段」不必再把整周时段表重拉一遍——
    // 把回传的状态塞回本地缓存再重算网格即可。
    patchWindow(date, slot, slotState) {
      const doc = this._tsMap[date];
      if (!doc) {
        this.loadSlots();
        return;
      }
      doc.windows = doc.windows || {};
      doc.windows[slot] = {
        open: !!slotState.open,
        booked: !!slotState.booked,
        done: !!slotState.done,
        styles: Array.isArray(slotState.styles) ? slotState.styles : [],
      };
      this.buildGrid();
    },

    // 校验并提交：保存妆造并开放该时段（已开放的时段则只更新妆造）
    async saveStyles() {
      const { modalDate, modalSlot, modalStyles, modalIsOpen, modalBooked, saving } = this.data;
      if (saving) return;

      // 已有预约的时段妆造只读，服务端同样会拦截
      if (modalBooked) {
        return wx.showToast({ title: '该时段已有预约，不能修改妆造', icon: 'none' });
      }

      if (modalStyles.length === 0) {
        return wx.showToast({ title: '请至少添加一个妆造', icon: 'none' });
      }
      const styles = [];
      for (const s of modalStyles) {
        const name = (s.name || '').trim();
        if (!name) return wx.showToast({ title: '妆造名称不能为空', icon: 'none' });
        const price = Number(String(s.price).trim());
        if (!isFinite(price) || isNaN(price) || price < 0) {
          return wx.showToast({ title: `「${name}」的价格无效`, icon: 'none' });
        }
        styles.push({ name, price });
      }

      this.setData({ saving: true });
      try {
        const res = await wx.cloud.callFunction({
          name: 'adminSetTimeSlot',
          data: {
            date: modalDate,
            slot: modalSlot,
            action: 'open',
            styles,
            token: wx.getStorageSync(TOKEN_KEY),
          },
        });
        if (res.result && res.result.success) {
          // 云函数会把刚写进去的那个时段原样回传（slotState）。有它就说明部署的
          // 是新版函数、确实认得 styles 字段；没有它就是还在跑旧版——旧版会静默
          // 丢掉 styles，顾客看到的时段是个没有妆造的空壳。
          const st = res.result.slotState;
          if (!st) {
            wx.showModal({
              title: '妆造未保存',
              content: '该时段已开放，但云函数没有回传保存结果，说明部署的仍是旧版本。\n'
                + '请在开发者工具中右键 adminSetTimeSlot 目录 → 上传并部署：云端安装依赖，然后重试。',
              showCancel: false,
            });
            return;
          }
          this.patchWindow(modalDate, modalSlot, st);
          wx.showToast({ title: modalIsOpen ? '妆造已更新' : '已开放预约', icon: 'success' });
          this.setData({ showStyleModal: false });
        } else if (res.result && res.result.code === 'UNAUTHORIZED') {
          this.handleAuthFail();
        } else {
          wx.showToast({ title: (res.result && res.result.message) || '操作失败', icon: 'none' });
        }
      } catch (e) {
        console.error(e);
        wx.showToast({ title: '操作失败', icon: 'none' });
      } finally {
        this.setData({ saving: false });
      }
    },

    // 仅关闭时段（妆造配置保留）
    async closeSlot() {
      const { modalDate, modalSlot, saving } = this.data;
      if (saving) return;
      this.setData({ saving: true });
      try {
        const res = await wx.cloud.callFunction({
          name: 'adminSetTimeSlot',
          data: {
            date: modalDate,
            slot: modalSlot,
            action: 'close',
            token: wx.getStorageSync(TOKEN_KEY),
          },
        });
        if (res.result && res.result.success) {
          wx.showToast({ title: res.result.message, icon: 'success' });
          this.setData({ showStyleModal: false });
          // 与 saveStyles 同理：关一格不必重拉整周
          if (res.result.slotState) {
            this.patchWindow(modalDate, modalSlot, res.result.slotState);
          } else {
            this.loadSlots();
          }
        } else if (res.result && res.result.code === 'UNAUTHORIZED') {
          this.handleAuthFail();
        } else {
          wx.showToast({ title: (res.result && res.result.message) || '操作失败', icon: 'none' });
        }
      } catch (e) {
        console.error(e);
        wx.showToast({ title: '操作失败', icon: 'none' });
      } finally {
        this.setData({ saving: false });
      }
    },
  },
});
