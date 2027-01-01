// pages/adminCoupons/adminCoupons.js - 优惠券管理
// 填面额 → 生成一串 10 位（大小写 + 数字混合）的券码 → 把这串码给顾客，
// 顾客在个人中心的「优惠券」弹窗里输入券码就领到这张券。
//
// 一张券只能被兑换一次（云端 usedBy 从 '' 变成某个 openid），
// 所以「发出去了没」在列表里一眼能看见，不用另外记一本账。
const { isLoggedIn, clearAdmin, getToken } = require('../../utils/role.js');
const expiry = require('../../utils/expiry.js');

// 「操作说明」的正文。整段存成一个用 \n 连起来的字符串（见 CLAUDE.md 的约定）：
// <text> 会把 \n 渲染成换行，-webkit-line-clamp 才能精确地按「行」截断。
const TIPS_TEXT = [
  '· 填好面额点「生成」，会得到一串 10 位大小写 + 数字混合的券码',
  '· 把券码发给顾客，顾客在个人中心 →「优惠券」里输入就能领到这张券',
  '· 顾客兑换之后，这张券会自己从列表里消失 —— 它已经在顾客手里，不会再被删掉',
  '· 到期日默认一年后，可以改；选「长期有效」表示永不过期',
].join('\n');

// toast 会截断长文本，这类提示改用弹窗完整展示
function showResult(res, okFallback) {
  const message = (res && res.message) || okFallback;
  if (message.length > 18) {
    wx.showModal({ title: '提示', content: message, showCancel: false });
  } else {
    wx.showToast({ title: message, icon: 'none' });
  }
}

function emptyForm() {
  return { amount: '', expireDate: '' };
}

Page({
  data: {
    isAdmin: false,
    loading: false,
    saving: false,

    list: [],        // 券列表（**只有还没被兑换的券**，已装饰：过期标记、到期说明）
    pendingCount: 0, // 待领取的券数（列表长度）
    grantedCount: 0, // 已经送出去多少张评价奖励券（统计用）

    // 评价送券策略：开关 + 统一面额 + 有效期（天数）
    policy: { enabled: false, amount: 10, days: 30 },
    policySaving: false,
    form: emptyForm(),
    noExpiry: false, // 长期有效：勾上就不带到期日
    today: '',       // <picker mode="date"> 的可选起点
    lastCode: '',    // 刚生成的券码，高亮出来等她复制

    // 底部「操作说明」默认收起（只露两行），点标题右边的三角展开/收起
    tipsExpanded: false,
    tipsText: TIPS_TEXT,
  },

  onLoad() {
    const today = expiry.todayStr();
    this.setData({
      isAdmin: isLoggedIn(),
      today,
      // 默认一年后到期，顾客端「按到期时间排序」才有意义
      'form.expireDate': expiry.addMonths(today, 12),
    });
    this.loadPolicy();
  },

  onShow() {
    if (this.data.isAdmin) this.loadList();
  },

  onPullDownRefresh() {
    if (!this.data.isAdmin) return wx.stopPullDownRefresh();
    this.loadList().then(() => wx.stopPullDownRefresh());
  },

  handleAuthFail() {
    clearAdmin();
    this.setData({ isAdmin: false, list: [] });
    wx.showToast({ title: '登录已过期，请重新登录', icon: 'none' });
  },

  goBack() {
    wx.navigateBack();
  },

  // ============ 评价送券策略 ============
  // 读设置：开关 + 统一面额 + 有效期
  async loadPolicy() {
    if (!this.data.isAdmin) return;
    try {
      const res = await wx.cloud.callFunction({
        name: 'adminCoupons',
        data: { action: 'getPolicy', token: getToken() },
      });
      const r = res.result;
      if (r && r.success && r.policy) {
        this.setData({ policy: r.policy });
      }
    } catch (e) {
      console.warn('读评价送券设置失败', e);
    }
  },

  // 开关只改本地状态，要点「保存设置」才生效（和表单里的面额一起提交）
  togglePolicy() {
    this.setData({ 'policy.enabled': !this.data.policy.enabled });
  },

  onPolicyInput(e) {
    const k = e.currentTarget.dataset.k;
    this.setData({ [`policy.${k}`]: e.detail.value });
  },

  async savePolicy() {
    if (this.data.policySaving) return;
    const { policy } = this.data;
    this.setData({ policySaving: true });
    try {
      const res = await wx.cloud.callFunction({
        name: 'adminCoupons',
        data: {
          action: 'savePolicy',
          enabled: policy.enabled,
          amount: policy.amount,
          days: policy.days,
          token: getToken(),
        },
      });
      const r = res.result;
      if (r && r.success) {
        wx.showToast({ title: r.message || '已保存', icon: 'success' });
        if (r.policy) this.setData({ policy: r.policy });
      } else if (r && r.code === 'UNAUTHORIZED') {
        this.handleAuthFail();
      } else {
        showResult(r, '保存失败');
      }
    } catch (e) {
      console.error(e);
      wx.showToast({ title: '保存失败', icon: 'none' });
    } finally {
      this.setData({ policySaving: false });
    }
  },

  // ============ 列表 ============
  async loadList() {
    if (!this.data.isAdmin) return;
    this.setData({ loading: true });
    try {
      const res = await wx.cloud.callFunction({
        name: 'adminCoupons',
        data: { action: 'list', token: getToken() },
      });
      const r = res.result;
      if (r && r.success) {
        const list = (r.coupons || []).map(c => this.decorate(c));
        this.setData({
          list,
          pendingCount: list.length,
          grantedCount: Number(r.grantedCount) || 0,
        });
      } else if (r && r.code === 'UNAUTHORIZED') {
        this.handleAuthFail();
      } else if (r) {
        showResult(r, '加载失败');
      }
    } catch (e) {
      console.error(e);
      wx.showToast({ title: '加载失败', icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  // 装饰成能直接渲染的形状：过期标记、到期说明。
  // 列表里**只有还没被兑换的券**（服务端过滤掉了已兑换的），
  // 所以这里不需要「已兑换 / 未兑换」状态 —— 列表里出现的每一张都还没发出去。
  decorate(c) {
    const today = expiry.todayStr();
    const expired = !!(c.expireDate && c.expireDate < today);
    return {
      _id: c._id,
      code: c.code,
      amount: c.amount,
      expireDate: c.expireDate || '',
      expired,
      expiryText: c.expireDate ? `${c.expireDate} 到期` : '长期有效',
    };
  },

  // ============ 生成 ============
  onAmountInput(e) {
    this.setData({ 'form.amount': e.detail.value });
  },

  onDateChange(e) {
    this.setData({ 'form.expireDate': e.detail.value });
  },

  setExpiryMode(e) {
    const v = e.currentTarget.dataset.v;
    if (v !== 'dated' && v !== 'never') return;
    this.setData({ noExpiry: v === 'never' });
  },

  async createCoupon() {
    if (this.data.saving) return;
    const raw = String(this.data.form.amount).trim();
    const amount = Number(raw);
    if (!raw || !isFinite(amount) || amount <= 0) {
      return wx.showToast({ title: '请输入正确的面额', icon: 'none' });
    }
    const expireDate = this.data.noExpiry ? '' : this.data.form.expireDate;

    this.setData({ saving: true });
    try {
      const res = await wx.cloud.callFunction({
        name: 'adminCoupons',
        data: { action: 'create', amount, expireDate, token: getToken() },
      });
      const r = res.result;
      if (r && r.success) {
        // 就地插入本地列表，省掉紧随其后的那次全量拉取
        const list = [this.decorate(r.coupon)].concat(this.data.list);
        this.setData({
          list,
          pendingCount: list.length,
          'form.amount': '',
          'form.expireDate': expiry.addMonths(expiry.todayStr(), 12),
          noExpiry: false,
          lastCode: r.coupon ? r.coupon.code : '',
        });
        wx.showToast({ title: '已生成', icon: 'success' });
      } else if (r && r.code === 'UNAUTHORIZED') {
        this.handleAuthFail();
      } else {
        showResult(r, '生成失败');
      }
    } catch (e) {
      console.error(e);
      wx.showToast({ title: '生成失败', icon: 'none' });
    } finally {
      this.setData({ saving: false });
    }
  },

  // ============ 复制 / 删除 ============
  copyCode(e) {
    const code = e.currentTarget.dataset.code || '';
    if (!code) return;
    wx.setClipboardData({ data: code, success: () => wx.showToast({ title: '券码已复制', icon: 'none' }) });
  },

  copyLast() {
    const code = this.data.lastCode || '';
    if (!code) return;
    wx.setClipboardData({ data: code, success: () => wx.showToast({ title: '券码已复制', icon: 'none' }) });
  },

  deleteCoupon(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.showModal({
      title: '删除优惠券？',
      // 列表里只有**还没被兑换**的券，所以删掉不会动到任何顾客手里的东西。
      // 但这串码就作废了，已经拿到码的顾客再也兑换不了。
      content: '删掉后这串券码就作废了，顾客再也兑换不了。',
      confirmText: '删除',
      success: (res) => {
        if (res.confirm) this.doDelete(id);
      },
    });
  },

  async doDelete(id) {
    try {
      const res = await wx.cloud.callFunction({
        name: 'adminCoupons',
        data: { action: 'delete', couponId: id, token: getToken() },
      });
      const r = res.result;
      if (r && r.success) {
        const target = this.data.list.find(x => x._id === id);
        const list = this.data.list.filter(x => x._id !== id);
        this.setData({
          list,
          pendingCount: list.length,
          // 删掉的正是刚生成的那张时，高亮的「复制券码」要跟着收起来
          lastCode: (target && target.code === this.data.lastCode) ? '' : this.data.lastCode,
        });
        wx.showToast({ title: '已删除', icon: 'success' });
      } else if (r && r.code === 'UNAUTHORIZED') {
        this.handleAuthFail();
      } else if (r && r.code === 'REDEEMED') {
        // 就在这一刻被顾客领走了：服务端已经拦住了，这一行也从列表里去掉
        const list = this.data.list.filter(x => x._id !== id);
        this.setData({ list, pendingCount: list.length });
        wx.showToast({ title: (r && r.message) || '这张券已被兑换，不能删除', icon: 'none' });
      } else {
        showResult(r, '删除失败');
      }
    } catch (e) {
      console.error(e);
      wx.showToast({ title: '删除失败', icon: 'none' });
    }
  },

  // ============ 操作说明 ============
  toggleTips() {
    this.setData({ tipsExpanded: !this.data.tipsExpanded });
  },
});
