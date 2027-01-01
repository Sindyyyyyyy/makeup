// pages/index/index.js - 首页 v2.0.0
// 按身份渲染两套完全不同的界面：顾客看预约课表，化妆师看管理后台。
// 视图模式由 utils/role.js 的 currentMode() 判定（admin_token 与 admin_mode 分离）。
const {
  PART_DEFS, computeWeekDates, isSlotStarted, toMinutes,
  normalizeConfig, normalizeDayDoc, windowsFor, buildPartRows, bookingStart, formatDate,
} = require('../../utils/slots.js');
const { emptyForm, toForm, missingFields, sameForm, sameList, fetchedAt, markFetched, clearFetched } = require('../../utils/profileInfo');
const { currentMode, syncTabBar, setMode } = require('../../utils/role.js');
const { TPL_CUSTOMER_RESULT, TPL_CUSTOMER_REVIEW, requestSubscribe } = require('../../utils/notify.js');
const { getLang, getDict, t, listJoin } = require('../../utils/i18n.js');
// 日期工具（todayStr）：判断券有没有过期用
const expiry = require('../../utils/expiry.js');

// 节流窗口：60 秒内不重复拉取同一批数据（云开发免费版每月仅 20 万次调用额度）
const LOAD_TTL = 60 * 1000;


// 「化妆注意事项」的临时链接**不再缓存**，每次打开弹窗都现取。
// 以前图是固定的一张，缓存 90 分钟省一次云调用；现在图由化妆师随时可换，
// 缓存里的旧数组会让顾客看到的「几张」整个是错的——她刚换完图，
// 顾客那边还停在旧列表上（本地缓存根本不知道云端已经变了）。
// 这个弹窗一天开不了几次，一次云调用换一份准确的列表，值。
// 云函数调用额度是每月 20 万次，预约量级完全撑得住。

Page({
  data: {
    // true=化妆师后台，false=顾客预约。决定整页渲染哪一套界面
    adminMode: false,
    // 三行（上午/下午/晚上）标题。时间是数据不是代码，loadSchedule 拿到配置后重建
slots: buildPartRows(null),
    weekOffset: 0,
    weekDates: [],
    weekRange: '',
    // grid[段索引][日期索引] = 那天这一段的**时间范围按钮数组**
    // 一个时段框里可能有多个时间范围，竖着排（例如下午拆成 13-15、15-17）
    grid: [[], [], []],
    myBookings: [],
    showModal: false,
    modalInfo: '',
    modalDate: '',
    modalSlot: '',
    modalStyles: [],
    selectedStyle: -1,
    // ============ 优惠券（预约时抵扣）============
    // couponOptions[0] 永远是「不使用优惠券」，后面才是她能用的券
    couponOptions: [],
    couponIndex: 0,
    // 本单价格：原价 / 抵扣 / 实付
    stylePrice: 0,
    discount: 0,
    finalPrice: 0,
    // 与个人中心共用同一个昵称字段（users.nickname）
    nickname: '',
    // 预约前置的个人信息确认（infoMode: confirm=预约前确认, view=随时查看更新）
    showInfo: false,
    infoMode: '',
    info: emptyForm(),
    // 弹窗的副标题（提示语）。view 模式要写清「改的是哪一单」——
    // 「想画的妆容照片」属于预约而不是个人资料，不说清楚她会以为改的是通用资料。
    infoHint: '',
    // 「详细信息」模式下正在改的那一单：_id 用来回写，参考图用来当编辑起点
    detailBookingId: '',
    detailStyleRefs: [],
    submitting: false,
    // 预约成功后的「注意事项」图。
    // noticeImages 只装**当前有效**的 https 临时链接数组（化妆师最多传 5 张，
    // 顾客可以左右滑动看）；空数组 = 还没有；
    // loading = 正在换一批；error = 换失败（弹窗里有重试按钮 + 包内备用图）；
    // empty = 化妆师把这一组清空了，一张都没有。
    // 注意：这里绝不留着旧链接 —— 临时链接约 2 小时过期，页面实例在后台活过
    // 2 小时再打开，拿旧链接渲染出来就是一张白图（线上踩过）。
    showNotice: false,
    // 弹窗是不是「刚下单成功」那一次弹的：
    //   true  → 标题「预约成功」（刚下完单）
    //   false → 标题「化妆注意事项」（从预约卡片上重新打开的）
    noticeSuccess: false,
    noticeImages: [],
    noticeIndex: 0,
    noticeLoading: false,
    noticeError: false,
    noticeEmpty: false,
    // 界面语言。'zh' | 'en'，以及整份文案字典 L（模板里写 {{L.index.xxx}}）
    lang: '',
    L: {},
    // 评价弹窗（只给「已完成」的预约）。同一个弹窗兼「写评价」和「看/改评价」，
    // reviewExists 决定按钮文案（提交评价 / 保存修改）。
    showReview: false,
    reviewBookingId: '',
    reviewBookingLabel: '',
    reviewContent: '',
    reviewExists: false,
    reviewSubmitting: false,
    // 五星评价：0 = 还没打分，1~5 = 几星。starScores 是渲染用的 5 个刻度（1~5）。
    // 老评价没有 rating 字段 → 打开弹窗时 rating 是 0，五颗星都是灰的。
    reviewRating: 0,
    starScores: [1, 2, 3, 4, 5],
  },

  onLoad() {
    this.applyLang();
    this.applyWeek(0);
    // 页面级节流状态：_loadedAt 是上次成功拉取的本地时间戳，_dirty 表示
    // 本地有过变更（下单/取消）需要下次进入时强制重拉
    this._loadedAt = 0;
    this._dirty = false;
    this.applyMode(currentMode());
  },

  onShow() {
    // 语言可能在个人中心改过。个人中心是 tab 页，切回首页必然走 onShow，
    // 所以这里重读一次语言即可，不需要订阅/发布机制。
    this.applyLang();
    // 模式每次切回来都要重算：可能在个人中心点了「化妆师入口/顾客端入口」。
    // 切回顾客端时 applyMode 会把 _loadedAt 清零，这里自然触发一次重拉。
    this.applyMode(currentMode());

    // 化妆师不需要顾客端课表和本人资料，别白打两次云函数
    if (this.data.adminMode) {
      // 从「时间管理」页返回时，后台的时段起止时间可能改了 → 课程表重拉一次
      const panel = this.selectComponent('#adminPanel');
      if (panel && panel.reloadScheduleGridIfNeeded) panel.reloadScheduleGridIfNeeded();
      return;
    }

    // tabBar 页面每次切回来都会触发 onShow。60 秒内且本地无变更时直接跳过，
    // 避免反复切 tab 每次都打两次云函数。下拉刷新仍可强制拉取。
    const fresh = Date.now() - (this._loadedAt || 0) < LOAD_TTL;
    if (this._dirty || !this._loadedAt || !fresh) {
      this.loadAll();
    } else {
      // 没重拉的话，内存里的课表可能已经旧了（切走的这段时间里某个时段开始了），
      // 本地重算一次并把到点翻转的定时器重新挂上。
      this.applyTimeGuard();
      this.scheduleGuard();
    }
  },

  onHide() {
    // 切走 tab / 退到后台：停掉定时器，回前台再挂
    this.clearGuard();
  },

  onUnload() {
    this.clearGuard();
  },

  // ============ 语言 ============
  // 语言存在本地（storage 的 ui_lang），没手动选过时跟随微信系统语言。
  // 整份字典进 data.L —— WXML 不能调用 JS 函数，只能这么渲染。
  // 切 tab 回来时 onShow 必然触发，所以语言一变这边一定会重渲染。
  applyLang() {
    const lang = getLang();
    if (lang === this.data.lang) return;
    // 换语言时把注意事项图清空：data 里那些 https 临时链接指向的是**上一语言**的图，
    // 不清掉的话英文界面会先闪一张中文图。清空后下次打开时按新语言重新取。
    this.setData({
      lang,
      L: getDict(lang),
      noticeImages: [],
      noticeIndex: 0,
      noticeLoading: false,
      noticeError: false,
      noticeEmpty: false,
    });
  },

  // 统一切换整页形态：顾客预约 ⇄ 化妆师后台，并让 tabBar 文案/图标跟着变
  applyMode(mode) {
    const adminMode = mode === 'admin';
    if (adminMode !== this.data.adminMode) {
      // 切到顾客端时，旧的课表数据已过期（化妆师期间可能有变动），强制重拉
      if (!adminMode) this._loadedAt = 0;
      this.setData({ adminMode });
    }
    syncTabBar(mode);
  },

  // adminPanel 组件在退出登录或令牌过期时通知宿主切回顾客端
  onModeChange(e) {
    const mode = (e.detail && e.detail.mode) || 'customer';
    setMode(mode);
    this.applyMode(mode);
    if (mode === 'customer') this.loadAll();
  },

  onPullDownRefresh() {
    if (this.data.adminMode) {
      // 组件没有页面生命周期，下拉刷新由宿主转交
      const panel = this.selectComponent('#adminPanel');
      const p = panel ? panel.refresh() : Promise.resolve();
      Promise.resolve(p).then(() => wx.stopPullDownRefresh());
      return;
    }
    this._dirty = true; // 绕过 onShow 的 TTL
    this.loadAll().then(() => wx.stopPullDownRefresh());
  },

  // ============ 日期/周 ============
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
    this.loadAll();
  },

  nextWeek() {
    this.applyWeek(this.data.weekOffset + 1);
    this.loadAll();
  },

  // ============ 时段开始时间守卫 ============
  // 页面停留期间时段会自己「开始」（顾客 17:00 打开首页，18:00 那一格还停在
  // 「可约」）。这里按**开始时刻**在本地把还能约的格子换成「已超时」，到点自动翻转，
  // **不发云函数调用** —— 只刷新显示状态。
  //
  // 只管顾客端。后台课程表按化妆师的决定仍按**结束**时间判断「时段已过」，
  // 两边规则不同是刻意的，不要在这里去动后台。

  // 把「已经开始」的时间范围从可约里去掉。
  // 直接用缓存的原始数据重算一遍网格（buildGrid 是纯函数），不发云函数调用 ——
  // 只刷新显示状态。
  applyTimeGuard() {
    if (!this._cfg) return;
    this.buildGrid();
  },

  // 定时到点重算：找出今天最近的、还没开始的时间范围开始时刻，到点再算一次。
  // 只排一个定时器（不是轮询），算完重新挂上，所以切走页面/长时间停留都不会漏。
  scheduleGuard() {
    this.clearGuard();
    if (this.data.adminMode) return;
    const grid = this.data.grid;
    const weekDates = this.data.weekDates;
    if (!grid.length || !weekDates.length) return;
    const now = new Date();
    const today = formatDate(now);
    let nextAt = null;
    grid.forEach((row) => row.forEach((list, d) => {
      (list || []).forEach((w) => {
        if (w.status !== 'available') return;
        const day = weekDates[d];
        if (!day || day.date !== today) return;
        const start = toMinutes(w.tStart);
        if (start === null) return;
        // 分钟数交给 Date 归一化（1080 分 = 次日 18:00，正好等于 18:00）
        const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, start, 0, 0);
        const ms = at.getTime();
        if (ms <= now.getTime()) return; // 已经开始的交给 applyTimeGuard
        if (nextAt === null || ms < nextAt) nextAt = ms;
      });
    }));
    if (nextAt === null) return;
    this._guardTimer = setTimeout(() => {
      this._guardTimer = null;
      this.applyTimeGuard();
      this.scheduleGuard();
    }, Math.max(0, nextAt - now.getTime()) + 50);
  },

  clearGuard() {
    if (this._guardTimer) {
      clearTimeout(this._guardTimer);
      this._guardTimer = null;
    }
  },

  // ============ 加载数据 ============
  async loadAll() {
    try {
      await this.loadSchedule();
    } catch (e) {
      console.error('加载失败', e);
      wx.showToast({ title: t('common.loadFailed'), icon: 'none' });
    }
  },

  async loadSchedule() {
    const weekDates = this.data.weekDates;
    if (!weekDates.length) return;

    // 统一走云函数，客户端不再直连数据库。
    // 网格和「我的预约」卡片都由这一次调用的返回渲染——服务端会把本人预约
    // 完整返回，不再单独调 listMyBookings（原来每次进首页是两次云函数调用）。
    const res = await wx.cloud.callFunction({
      name: 'listWeekSchedule',
      data: { dates: weekDates.map(d => d.date) },
    });
    if (!res.result || !res.result.success) {
      throw new Error((res.result && res.result.message) || '时段加载失败');
    }

    // 每天一份日期文档，记着哪些时间范围开放/被约了
    const tsMap = {};
    (res.result.timeSlots || []).forEach((r) => {
      const doc = normalizeDayDoc(r);
      if (doc && doc.date) tsMap[doc.date] = doc;
    });

    // 时段配置（默认日程 + 单日覆盖）。服务端随 listWeekSchedule 一起带回来，
    // 不为了取时间再多打一次云函数调用。缺字段时 normalizeConfig 退回默认值。
    // 新服务端返回 config，旧服务端返回 slotTimes，两个都认。
    const cfg = normalizeConfig(res.result.config || res.result.slotTimes);
    this._cfg = cfg;
    this._tsMap = tsMap;
    this._myBookings = res.result.myBookings || [];

    this.buildGrid();
    // 挂上「到点自动翻成已过时」的定时器（顾客 17:00 打开页面，18:00 那一格
    // 会自己从「可约」里消失，不用等她下拉刷新）
    this.scheduleGuard();
    this._loadedAt = Date.now();
    this._dirty = false;
  },

  // ============ 预约流程 ============

  // 按「日期 × 上/下午/晚上」算出网格。
  //
  // 一个时段框里可能有多个时间范围（化妆师把某天下午拆成 13:00-15:00 和
  // 15:00-17:00），每个时间范围一个按钮，竖着排在这个框里。按钮高度按时间
  // 范围的时长分摊：只开一段就占满整个框，开两段就各占一半。
  //
  // 顾客端只显示「可约 / 已占 / 我的」三种——没开放的时间范围不显示，
  // 页面更清爽。后台课程表则全部显示（化妆师要看到哪些还没开放）。
  buildGrid() {
    const cfg = this._cfg || normalizeConfig(null);
    const tsMap = this._tsMap || {};
    const weekDates = this.data.weekDates;

    // 本人本周仍占用中的预约（pending / confirmed）
    const myBkMap = {};
    (this._myBookings || []).forEach((b) => {
      if (!weekDates.some(d => d.date === b.date)) return;
      if (b.status !== 'pending' && b.status !== 'confirmed') return;
      myBkMap[`${b.date}_${b.slot}`] = b._id;
    });

    const grid = [[], [], []];
    PART_DEFS.forEach((part, pIdx) => {
      weekDates.forEach((day, dIdx) => {
        const doc = tsMap[day.date];
        const state = doc ? doc.windows : null;
        const list = windowsFor(cfg, day.date, part.key, state);
        const row = [];
        list.forEach((w) => {
          const mine = myBkMap[`${day.date}_${w.id}`];
          let status;
          if (mine) {
            status = 'mine';
          } else if (day.isPast) {
            return;                       // 过去的日期不显示
          } else if (w.booked) {
            status = 'taken';
          } else if (!w.open) {
            return;                       // 没开放的时间范围不显示
          } else if (isSlotStarted(day.date, w.start)) {
            return;                       // 已经开始的不能再约（临时约对化妆师不利）
          } else {
            status = 'available';
          }
          const span = toMinutes(w.end) - toMinutes(w.start);
          row.push({
            id: w.id,
            part: part.key,
            status,
            bookingId: mine || '',
            time: w.range,
            tStart: w.start,
            tEnd: w.end,
            styles: w.styles,
            // 按钮高度按时长分摊（分钟数），默认 60 防止算错时高度为 0
            span: span > 0 ? span : 60,
          });
        });
        grid[pIdx][dIdx] = row;
      });
    });

    // 我的预约：同一天按开始时刻倒序（晚的在前）
    const myBookings = (this._myBookings || [])
      .slice()
      .sort((a, b) => {
        if (a.date !== b.date) return a.date < b.date ? 1 : -1;
        const ra = bookingStart(cfg, a);
        const rb = bookingStart(cfg, b);
        return (rb == null ? -1 : rb) - (ra == null ? -1 : ra);
      })
      .map(b => ({
        ...b,
        // 预约自带的时间段快照才是权威值（化妆师改过时间它会跟着更新）
        slotLabel: b.slotName || b.slot,
        // 评价挂在预约文档上（bookings.review），本地就能判断「评价过没有」
        hasReview: !!(b.review && b.review.content),
      }));

    this.setData({ grid, myBookings, slots: buildPartRows(cfg) });
  },

  // 昵称与个人信息唯一来源是 users 文档（个人中心写入）：
  // 先读本地缓存秒开，再拉云端校准
  async loadProfile() {
    const cached = wx.getStorageSync('user_profile');
    const cachedInfo = wx.getStorageSync('user_info');
    if (cached && cached.nickname && cached.nickname !== this.data.nickname) {
      this.setData({ nickname: cached.nickname });
    }
    if (cachedInfo && typeof cachedInfo === 'object') {
      this.setData({ info: toForm(cachedInfo, this.data.nickname) });
    }
    // 节流：点格子→提交预约这一串手势会连着调两次 loadProfile，
    // TTL 内直接用本地缓存，不再发云函数。保存资料后时间戳会被清掉。
    // 时间戳存在 storage 里，个人中心那个 tab 也共用它——两个 tab 各发一次
    // userProfile{get} 是纯粹的重复，那边已经渲染好同一份 storage 缓存了。
    if (Date.now() - fetchedAt() < LOAD_TTL) return;
    try {
      const res = await wx.cloud.callFunction({
        name: 'userProfile',
        data: { action: 'get', lang: this.data.lang },
      });
      const r = res.result;
      if (!r || !r.success || !r.profile) return;
      markFetched();
      const nickname = r.profile.nickname || '';
      if (nickname && nickname !== this.data.nickname) this.setData({ nickname });
      const info = toForm(r.info, nickname);
      this.setData({ info });
      wx.setStorageSync('user_profile', {
        avatarUrl: (r.profile && r.profile.avatarUrl) || (cached && cached.avatarUrl) || '',
        nickname,
      });
      wx.setStorageSync('user_info', info);
    } catch (err) {
      // 拉不到就沿用缓存，不打扰顾客
      console.warn('获取个人资料失败', err);
    }
  },

  onSlotTap(e) {
    const { date, slot, part, time, status, styles } = e.currentTarget.dataset;
    if (status !== 'available') return;

    const list = Array.isArray(styles) ? styles : [];
    // 段名（上午/下午/晚上）取字典；存库的 slot 是时间范围的 id，不是段名
    const partName = (part && this.data.L && this.data.L.slot) ? (this.data.L.slot[part] || '') : '';
    this.setData({
      showModal: true,
      modalDate: date,
      modalSlot: slot,
      // 顾客下单前看得到准时间（哪一段、有多长），不会白跑一趟
      modalInfo: `${date} ${partName} ${time || ''}`.trim(),
      modalStyles: list,
      selectedStyle: list.length === 1 ? 0 : -1,
      // 上一次选的券**不能带进这一单**：每次打开预约弹窗都从头开始
      couponOptions: [],
      couponIndex: 0,
      stylePrice: 0,
      discount: 0,
      finalPrice: 0,
    }, () => this.computePrice());
    this.loadProfile();
    this.loadBookableCoupons();
  },

  // ============ 优惠券（预约时抵扣）============
  // 打开预约弹窗时拉一次「我有哪些券」。
  // **每次现拉，不缓存** —— 券刚过期、刚被用掉都要立刻看到；
  // 缓存里的旧列表会让顾客挑到一张用不了的券，下单时才报错，体验很差。
  // 一次预约多一次云调用，换来「券一定是最新的」，额度完全撑得住。
  async loadBookableCoupons() {
    try {
      const res = await wx.cloud.callFunction({
        name: 'coupons',
        data: { action: 'list', lang: this.data.lang },
      });
      const r = res.result;
      if (!r || !r.success) return;
      const today = expiry.todayStr();
      // 能用的券 = 没被用掉（spent）+ 没过期
      const usable = (r.coupons || [])
        .filter(c => !c.spent && !(c.expireDate && c.expireDate < today))
        .sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0));
      const options = [{
        label: t('index.couponNone'),
        code: '',
        amount: 0,
      }].concat(usable.map(c => ({
        label: `¥${c.amount} · ${c.code}`,
        code: c.code,
        amount: Number(c.amount) || 0,
      })));
      this.setData({ couponOptions: options, couponIndex: 0 }, () => this.computePrice());
    } catch (err) {
      // 拉不到券不该挡住下单：没有券一样能约
      console.warn('优惠券列表加载失败', err);
    }
  },

  // 本单价格：原价 - 抵扣 = 实付。
  // 抵扣**不超过原价**（200 元的券用在 168 元的妆造上只抵 168，实付 0）。
  // 服务端会用同一套规则再算一遍，这里只是让她在下单前就看到数。
  computePrice() {
    const { modalStyles, selectedStyle, couponOptions, couponIndex } = this.data;
    const style = selectedStyle >= 0 ? modalStyles[selectedStyle] : null;
    const price = style ? (Number(style.price) || 0) : 0;
    const coupon = couponOptions[couponIndex] || null;
    const faceValue = coupon && coupon.code ? (Number(coupon.amount) || 0) : 0;
    const discount = Math.min(faceValue, price);
    this.setData({ stylePrice: price, discount, finalPrice: price - discount });
  },

  onCouponPick(e) {
    const i = Number(e.detail.value);
    this.setData({ couponIndex: isNaN(i) ? 0 : i }, () => this.computePrice());
  },

  closeModal() {
    this.setData({ showModal: false });
  },

  noop() {},

  // 打开「注意事项」弹窗。success=true 是「刚下单成功」那一次弹的（标题「预约成功」）；
  // 预约卡片上的「注意事项」按钮走 success=false（标题「化妆注意事项」）。
  //
  // 每次都现取一份列表：**不读本地缓存**。化妆师随时可能换图，
  // 缓存里的旧列表会让顾客看到的张数整个是错的（她换了图，顾客还停在旧列表）。
  // 取链接期间只转圈，不先渲染上一份 —— 先渲染旧的再换成新的，
  // 顾客会以为「就是这一张」，比慢半秒更难解释。
  openNotice(success = false) {
    this._noticeRetried = false;
    this.setData({
      showNotice: true,
      noticeSuccess: !!success,
      noticeImages: [],
      noticeIndex: 0,
      noticeLoading: true,
      noticeError: false,
      noticeEmpty: false,
    });
    this.fetchNoticeImages();
  },

  // 预约卡片上的「注意事项」按钮：把那些注意事项图再弹一次。
  // 顾客第一次弹出来时没长按保存，之后就找不到了 —— 这个入口就是补救。
  showNoticeTips() {
    this.openNotice(false);
  },

  // 取一批新的 https 临时链接（云存储的临时链接约 2 小时后过期）。
  // 成功：直接渲染；失败：把弹窗切到 error 态，由顾客点「重新加载」。
  async fetchNoticeImages() {
    const lang = this.data.lang || 'zh';
    try {
      const res = await wx.cloud.callFunction({ name: 'getNoticeImage', data: { lang } });
      const r = res && res.result;
      if (!r || !r.success) throw new Error('notice image unavailable');
      // 新版云函数回 images 数组；老版只回单张 url。两个都兼容，
      // 免得云函数还没更新时顾客端直接瘫掉。
      const images = Array.isArray(r.images)
        ? r.images.filter(Boolean)
        : (r.url ? [r.url] : []);
      if (!images.length) {
        // 一张都没有不是错误：化妆师把这一组清空了
        this.setData({
          noticeImages: [], noticeIndex: 0,
          noticeLoading: false, noticeError: false, noticeEmpty: true,
        });
        return;
      }
      this.setData({
        noticeImages: images, noticeIndex: 0,
        noticeLoading: false, noticeError: false, noticeEmpty: false,
      });
    } catch (err) {
      console.error('getNoticeImage failed:', err);
      this.setData({ noticeLoading: false, noticeError: true });
    }
  },

  // <image> 加载失败：多半是链接已过期或网络抖动。
  // 自动换一批新链接重试**一次**；再失败就把这一张去掉（其余照常能看），
  // 不再自动重试 —— 免得链接一直有问题时变成死循环。
  onNoticeImageError(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    if (this._noticeRetried) {
      if (!isNaN(idx) && idx >= 0 && idx < this.data.noticeImages.length) {
        const images = this.data.noticeImages.slice();
        images.splice(idx, 1);
        // 删到最后一张就变成空态，别留个空白框给顾客看
        this.setData({ noticeImages: images, noticeIndex: 0, noticeEmpty: images.length === 0 });
      }
      return;
    }
    this._noticeRetried = true;
    // 不清屏：旧链接还在那儿，换一批新的直接覆盖掉
    this.fetchNoticeImages();
  },

  // 弹窗里的「重新加载」按钮
  retryNotice() {
    this._noticeRetried = false;
    this.setData({
      noticeImages: [], noticeIndex: 0,
      noticeLoading: true, noticeError: false, noticeEmpty: false,
    });
    this.fetchNoticeImages();
  },

  // 左右滑动看下一张注意事项（多张时才有意义）
  onNoticeSwipe(e) {
    const idx = Number(e.detail && e.detail.current);
    if (isNaN(idx) || idx === this.data.noticeIndex) return;
    this.setData({ noticeIndex: idx });
  },

  closeNotice() {
    this.setData({ showNotice: false, noticeLoading: false, noticeError: false, noticeEmpty: false });
  },

  onSelectStyle(e) {
    // 换了妆造 → 价格要跟着重算（券的抵扣是封顶的）
    this.setData({ selectedStyle: Number(e.currentTarget.dataset.idx) }, () => this.computePrice());
  },

  // 第一步：不是直接下单，而是先弹个人信息表让顾客确认/补全
  async submitBooking() {
    const { nickname, modalDate, modalSlot, modalStyles, selectedStyle } = this.data;
    if (!(nickname || '').trim()) {
      return wx.showToast({ title: t('index.nicknameRequired'), icon: 'none' });
    }
    if (modalStyles.length > 0 && selectedStyle < 0) {
      return wx.showToast({ title: t('index.styleRequired'), icon: 'none' });
    }

    await this.loadProfile();
    // 素颜照是选填的，不算缺项；其余必填项缺了才提示
    const missing = missingFields(this.data.info);
    if (missing.length) {
      // missingFields() 返回的是中文字段名（与云函数 createBooking 的规则必须一致），
      // 显示时翻译成当前语言的标签。分隔符也按语言走：中文「、」英文「, 」。
      wx.showToast({ title: t('common.missing') + listJoin(missing.slice(0, 2)), icon: 'none' });
    }
    // 「想画的妆容照片」属于这一次预约，每次都要重传 → 初始值给空数组。
    // 种子先给、弹窗后开：两批 setData，组件「刚打开时重置成种子」才拿得到新值。
    this.setData({
      infoMode: 'confirm',
      infoHint: t('index.confirmHint'),
      detailBookingId: '',
      detailStyleRefs: [],
    });
    this.setData({ showInfo: true });
  },

  // 预约卡片上的“详细信息”：随时查看/更新最新个人信息，不涉及下单。
  // 「想画的妆容照片」属于**这一单**，所以要知道是哪一单（data-id）。
  async openInfoDetail(e) {
    const id = (e && e.currentTarget && e.currentTarget.dataset.id) || '';
    const booking = this.data.myBookings.find((b) => b._id === id) || null;
    await this.loadProfile();
    const refs = booking && Array.isArray(booking.styleRefPhotos) ? booking.styleRefPhotos.slice() : [];
    this.setData({
      infoMode: 'view',
      // 写清是哪一单：参考图挂在预约上，不说清楚她会以为改的是个人资料
      infoHint: booking
        ? t('index.detailHintBooking', { date: booking.date, slot: booking.slotLabel })
        : t('index.detailHint'),
      detailBookingId: booking ? booking._id : '',
      detailStyleRefs: refs,
    });
    this.setData({ showInfo: true });
  },

  closeInfo() {
    this.setData({ showInfo: false });
  },

  // 第二步：个人信息确认（并补全）通过后才真正下单
  async onSaveInfo(e) {
    // 想画的妆容照片属于**这一次预约**，不存个人资料，单独传给 createBooking。
    // 必须在第一个 await 之前取出来：组件里的数组可能在 await 期间被重置。
    const styleRefPhotos = (e.detail.styleRefPhotos || []).slice();

    // 下单前最后一个手势在这里：把订阅额度拿到手，保证
    //   ① createBooking 之后化妆师确认/拒绝时能发出去（预约结果通知）；
    //   ② 化妆师点「标记完成」时能提醒她来评价（提醒评价）。
    // 两个模板一次授权，各得 1 条额度 —— 额度是各自独立的，不互相消耗。
    // ② 这一条尤其不能省：一次性订阅没有额度就发不出去，化妆师标记完成后
    // 顾客收不到提醒，只能自己刷首页才看到「评价」按钮。
    //
    // 为什么不在 doCreateBooking 里请求：那里已经在 onSaveInfo 里 await 过
    // userProfile，跨了一次真实异步边界，部分基础库上会丢失手势上下文报
    // can only be invoked by user TAP action；而且此刻顾客正盯着信息表，
    // 突然弹订阅框观感也差。
    //
    // 必须门控 infoMode==='confirm' —— onSaveInfo 同时服务于点「详细信息」
    // 的保存场景（infoMode='view'），那条路只是保存资料，不该被问订阅。
    // 模板 ID 为空时 requestSubscribe 直接 resolve，静默跳过。
    if (this.data.infoMode === 'confirm') {
      await requestSubscribe([TPL_CUSTOMER_RESULT, TPL_CUSTOMER_REVIEW]);
    }

    const form = e.detail.info || {};
    const isConfirm = this.data.infoMode === 'confirm';

    // 老顾客复购时这份表往往一个字都没改，而 saveInfo 是一次实打实的云函数
    // 调用，写进去的内容和库里完全一样。资料没变就跳过，直接去下单。
    //
    // 只在 confirm（预约）路径上跳过：「详细信息」那条路的保存**必须**落库，
    // 否则她改了资料会看不到任何效果。
    // 万一本地缓存其实已经过期而云端判定不完整，createBooking 会返回
    // PROFILE_INCOMPLETE，页面会重新拉一次云端并把缺项回显出来——不会漏。
    if (isConfirm && sameForm(form, wx.getStorageSync('user_info'))) {
      this.setData({ showInfo: false });
      await this.doCreateBooking(styleRefPhotos);
      return;
    }

    this.setData({ submitting: true });
    const formCmp = this.selectComponent('#infoForm');
    if (formCmp) formCmp.setSubmitting(true);
    try {
      const saveRes = await wx.cloud.callFunction({
        name: 'userProfile',
        data: { action: 'saveInfo', nickname: this.data.nickname, info: form, lang: this.data.lang },
      });
      if (!saveRes.result || !saveRes.result.success) {
        console.error('保存个人信息失败：', saveRes.result);
        wx.showToast({ title: (saveRes.result && saveRes.result.message) || t('common.saveFailed'), icon: 'none' });
        return;
      }
      const info = toForm(saveRes.result.info, this.data.nickname);
      this.setData({ info });
      wx.setStorageSync('user_info', info);
      // 资料刚变过，下次读资料必须回云端
      clearFetched();
      // 预约前确认才接着下单；单看详情只保存
      if (isConfirm) {
        this.setData({ showInfo: false });
        await this.doCreateBooking(styleRefPhotos);
        return;
      }
      // 单看详情：这一单的参考图也要落库。图没动就别发请求——
      // 云函数调用次数是稀缺的资源，不该为「没改」付费。
      if (this.data.detailBookingId && !sameList(styleRefPhotos, this.data.detailStyleRefs)) {
        const upRes = await wx.cloud.callFunction({
          name: 'updateBookingPhotos',
          data: {
            bookingId: this.data.detailBookingId,
            styleRefPhotos,
            lang: this.data.lang,
          },
        });
        if (!upRes.result || !upRes.result.success) {
          console.error('保存参考图失败：', upRes.result);
          wx.showToast({ title: (upRes.result && upRes.result.message) || t('common.saveFailed'), icon: 'none' });
          return;   // 弹窗不关，她可以直接重试
        }
        // 就地打补丁：不重拉整张预约列表
        const photos = upRes.result.styleRefPhotos || styleRefPhotos;
        this.setData({
          detailStyleRefs: photos,
          myBookings: this.data.myBookings.map((b) => (
            b._id === this.data.detailBookingId ? { ...b, styleRefPhotos: photos } : b
          )),
        });
      }
      this.setData({ showInfo: false });
      wx.showToast({ title: t('common.updated'), icon: 'success' });
    } catch (err) {
      console.error('保存个人信息异常：', err);
      wx.showToast({ title: (err && err.message) || t('common.saveFailedRetry'), icon: 'none' });
    } finally {
      if (formCmp) formCmp.setSubmitting(false);
      this.setData({ submitting: false });
    }
  },

  async doCreateBooking(styleRefPhotos = []) {
    const { nickname, modalDate, modalSlot, modalStyles, selectedStyle, couponOptions, couponIndex } = this.data;
    const style = selectedStyle >= 0 ? modalStyles[selectedStyle] : null;
    // 选中的那张券（第一项是「不使用优惠券」，它的 code 是空的）
    const coupon = couponOptions[couponIndex] || null;
    const couponCode = coupon && coupon.code ? coupon.code : '';

    this.setData({ submitting: true });
    try {
      const res = await wx.cloud.callFunction({
        name: 'createBooking',
        data: {
          date: modalDate,
          slot: modalSlot,
          name: (nickname || '').trim(),
          styleName: style ? style.name : '',
          // 想画的妆容照片：跟着这一单存，不进个人资料
          styleRefPhotos: styleRefPhotos || [],
          // 用了哪张券（空 = 不用券）。**抵扣金额由服务端算**，
          // 客户端算的只用来在下单前给她看。
          couponCode,
          lang: this.data.lang,
        },
      });
      if (res.result && res.result.success) {
        this.setData({ showModal: false });
        // 券用掉了 → 个人中心的「N 张」角标减一（那个数字只读 storage 缓存）
        if (couponCode) {
          const n = Number(wx.getStorageSync('coupon_count')) || 0;
          if (n > 0) wx.setStorageSync('coupon_count', n - 1);
        }
        this.openNotice(true);
        this.loadAll();
      } else if (res.result && res.result.code === 'NO_OPENID') {
        // 服务端拿不到身份，长文本用弹窗展示，避免 toast 截断
        wx.showModal({
          title: t('index.cannotSubmit'),
          content: res.result.message,
          showCancel: false,
        });
      } else if (res.result && res.result.code === 'PROFILE_INCOMPLETE') {
        // 服务端判定资料不完整（可能资料刚被改过、或前后端规则不同步）：
        // 重新拉一次云端，以云端为准把缺项回显在表里让用户当场补
        await this.loadProfile();
        this.setData({ showInfo: true });
        wx.showToast({ title: t('index.profileIncomplete'), icon: 'none' });
      } else {
        wx.showToast({ title: (res.result && res.result.message) || t('common.submitFailed'), icon: 'none', duration: 2500 });
        this.loadSchedule();
      }
    } catch (e) {
      console.error(e);
      wx.showToast({ title: t('common.submitFailed'), icon: 'none' });
    } finally {
      this.setData({ submitting: false });
    }
  },

  async cancelBooking(e) {
    const { id } = e.currentTarget.dataset;
    const that = this;
    wx.showModal({
      title: t('index.confirmCancelTitle'),
      content: t('index.confirmCancelContent'),
      confirmColor: '#C95B7C',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          const res = await wx.cloud.callFunction({
            name: 'cancelBooking',
            data: { bookingId: id, lang: that.data.lang },
          });
          if (res.result && res.result.success) {
            wx.showToast({ title: t('index.cancelled'), icon: 'success' });
            that.loadAll();
          } else {
            wx.showToast({ title: (res.result && res.result.message) || t('common.operationFailed'), icon: 'none' });
          }
        } catch (e) {
          console.error(e);
          wx.showToast({ title: t('common.operationFailed'), icon: 'none' });
        }
      },
    });
  },

  // ============ 评价 ============
  // 只有「已完成」的预约能评价。评价存在预约文档上（bookings.review），
  // 打开弹窗要用的数据本地就有 —— 一次云函数调用都不用打。
  openReview(e) {
    const id = (e && e.currentTarget && e.currentTarget.dataset.id) || '';
    const booking = this.data.myBookings.find((b) => b._id === id) || null;
    // 双保险：按钮只给已完成的单，但服务端还会再校验一次
    if (!booking || booking.status !== 'completed') return;
    const content = (booking.review && booking.review.content) || '';
    // 星级：老评价没有 rating 字段 → 0（不预选任何一颗星，让顾客自己点）
    const rating = Number((booking.review && booking.review.rating)) || 0;
    this.setData({
      showReview: true,
      reviewBookingId: booking._id,
      reviewBookingLabel: `${booking.date} ${booking.slotLabel}`,
      reviewContent: content,
      // 评价过 → 弹窗是「查看/修改」，按钮文案跟着变
      reviewExists: !!content,
      reviewRating: rating,
    });
  },

  closeReview() {
    this.setData({
      showReview: false,
      reviewBookingId: '',
      reviewContent: '',
      reviewExists: false,
      reviewRating: 0,
    });
  },

  // 点星星：点第 N 颗 = N 星；再点同一颗 = 取消（回到 0）。
  // 不用 radio：五个星星各是一个 tap 目标，小一点更好点，也不用管 radio 组的默认值。
  onReviewStar(e) {
    const score = Number(e && e.currentTarget && e.currentTarget.dataset.score) || 0;
    if (!score) return;
    this.setData({
      reviewRating: score === this.data.reviewRating ? 0 : score,
    });
  },

  onReviewInput(e) {
    this.setData({ reviewContent: e.detail.value });
  },

  async submitReview() {
    const content = (this.data.reviewContent || '').trim();
    if (!content) {
      // 空内容直接拦在本地，不浪费一次云函数调用
      return wx.showToast({ title: t('index.reviewRequired'), icon: 'none' });
    }
    const bookingId = this.data.reviewBookingId;
    if (!bookingId) return;
    // 先存下来：下面的 setData 会清掉 reviewExists
    const isUpdate = this.data.reviewExists;
    // 星级：0 = 没打分（不写这个字段），1~5 = 几星
    const rating = this.data.reviewRating || 0;

    this.setData({ reviewSubmitting: true });
    try {
      const res = await wx.cloud.callFunction({
        name: 'submitReview',
        data: { bookingId, content, rating, lang: this.data.lang },
      });
      if (res.result && res.result.success) {
        // 就地打补丁：不重拉整张预约列表（省一次 listWeekSchedule）
        this.setData({
          showReview: false,
          reviewContent: '',
          reviewExists: false,
          reviewRating: 0,
          myBookings: this.data.myBookings.map((b) => (
            b._id === bookingId ? { ...b, review: { content, rating }, hasReview: true } : b
          )),
        });
        // 评价送券：服务端发了券就把券码告诉她（toast 会截断，用弹窗）
        const reward = res.result.reward;
        if (reward && reward.amount) {
          // 个人中心的「N 张」角标 +1（那个数字只读 storage 缓存）
          const n = Number(wx.getStorageSync('coupon_count')) || 0;
          wx.setStorageSync('coupon_count', n + 1);
          wx.showModal({
            title: t('index.reviewRewardTitle'),
            content: t('index.reviewRewardContent', { amount: reward.amount, code: reward.code }),
            showCancel: false,
            confirmText: t('common.ok'),
          });
        } else {
          wx.showToast({
            title: isUpdate ? t('index.reviewUpdated') : t('index.reviewSubmitted'),
            icon: 'success',
          });
        }
      } else {
        // 服务端的拒绝理由（不是本人的单 / 不是已完成）直接透出来
        wx.showToast({
          title: (res.result && res.result.message) || t('common.saveFailed'),
          icon: 'none',
          duration: 2500,
        });
      }
    } catch (e) {
      console.error('提交评价失败', e);
      wx.showToast({ title: t('common.saveFailedRetry'), icon: 'none' });
    } finally {
      this.setData({ reviewSubmitting: false });
    }
  },
});