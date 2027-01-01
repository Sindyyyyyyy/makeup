# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A WeChat Mini Program (微信小程序) for a makeup artist's appointment booking (化妆预约). Customers pick a date + one **time range** and submit a booking from the home page (首页); a day may have **several** time ranges (例如下午拆成 13:00-15:00 和 15:00-17:00，各接一位顾客). The makeup artist (admin) opens/closes ranges per date and manages booking status from the 化妆师后台, which occupies the *same* 首页 tab. All data lives in WeChat Cloud Development (云开发) — there is no server of its own and no build step.

## Architecture

Two halves that talk only through cloud functions:

- **Mini program** (`miniprogram/`) — plain WXML/WXSS/JS, no framework, no npm. Pages are registered in `miniprogram/app.json` (`pages/index`, `pages/profile`, `pages/adminLogin`, `pages/adminSlots`, `pages/adminStyles`, `pages/adminCosmetics`, `pages/adminNotices`, `pages/adminCoupons`) and nothing else may be added there without registering it. Shared UI lives in `miniprogram/components/` (`infoForm`, `adminPanel`, `scheduleGrid`); a page must declare them in its own `.json` `usingComponents`. A component directory's files must be named after the directory (`adminPanel/adminPanel.js`), **not** `index.js` — `usingComponents` paths are resolved literally. Static images live in `miniprogram/images/` (the tabBar icons plus `notice.jpg`, the bundled fallback for the 注意事项弹窗). WeChat's cloud quickstart leftovers (`pages/example`, `components/cloudTipModal`, `envList.js`, `images/`) were moved to `delete/` — see that folder's README; the tabBar icons in `images/tabbar/` were copied from there and recolored to the project palette with Pillow.

### 双端首页（顾客 ⇄ 化妆师）

`pages/index` is one page that renders **two mutually exclusive UIs**, picked by `data.adminMode`: the customer booking grid, or the artist dashboard (`components/adminPanel`). There is deliberately no separate admin *dashboard page* — it used to be a normal page reached via `wx.navigateTo`, which made the tab bar disappear; keeping it inside 首页 means the 首页/个人中心 bar is always there.

Login is a **separate non-tab page**, `pages/adminLogin` (`navigationStyle: custom`, so it has no bottom tab bar and only its own top-left back arrow). Tapping 化妆师入口 in 个人中心 goes there; it does **not** touch `admin_mode` — merely opening the page isn't logging in, and it would then have to be undone on cancel. Only a successful `adminLogin` sets `admin_mode: 'admin'` and `switchTab`s to 首页. Its back arrow `switchTab`s to 首页 and resets the mode to `customer` when there's no token.

### 免密登录（users.admin 标记）

The artist's identity is a boolean **`admin` field on her `users` doc**, not the password. `adminLogin` writes it `true`; the dashboard's 退出 button calls `adminLogout` to write it back `false`. One password entry, then passwordless forever until she explicitly logs out.

`adminLogin` takes an explicit `action`:

| `event.action` | auth required | behavior |
|---|---|---|
| `'login'` (default) | `password === ADMIN_PASSWORD` | sets `users.admin = true`, mints a token |
| `'refresh'` | `users[OPENID].admin === true` | mints a token with **no password** |

**Any missing or unrecognized `action` degrades to `'login'`, never to `'refresh'`** — a typo must not open the passwordless path. A wrong password returns immediately: it must never fall through to `refresh`. The `refresh` branch never reads `event.password`; the `login` branch never reads `users` to authorize.

> **Core invariant: `admin` can mint a token; a token can never mint `admin`.** Only the password sets it. This is what makes 退出 meaningful.

The local `admin_token` is just a **re-mintable cache** of that server identity. When it's gone or expired, `role.js`'s `refreshAdminToken()` asks the server "am I still the artist?" and gets a fresh one without a password. `adminPanel` calls it in `ready()` and again on `UNAUTHORIZED` (guarded by `_authChecked`, an instance field — never `data`, or a `setData` in `ready()` races the first render), so a cold start after 7 days silently re-mints instead of showing a password box.

`adminLogout` revokes **self only**: the target openid comes from `cloud.getWXContext()` and never from `event`, so no caller can revoke anyone else. It **deliberately does not check the token** — if it did, an expired token would make 退出 a no-op while `users.admin` stayed `true`. It's a strict self-downgrade, so skipping the check grants nothing; unauthenticated callers can at worst clear a flag that isn't theirs (a no-op).

**`admin` is server-owned.** It is written only by `adminLogin`/`adminLogout` and is deliberately absent from `userProfile`'s whitelist patches and from its `get` response. Adding it to the `get` response would tempt an `if (r.admin)` gate that authorizes nothing. `adminLogin` writes it with `update()`, falling back to `set()` **only** when the doc doesn't exist (`-502003`) — `set()` replaces the whole doc and would wipe `info`/nickname/avatar, which matters because 化妆师 may never have opened 个人中心.

`miniprogram/utils/role.js` is the single source of truth for "which side am I on" and must be used instead of touching storage directly:

- `isLoggedIn()` — is there an `admin_token` locally. Token-string presence only; **don't** decode `exp` client-side (no key to verify the signature, and the server's `UNAUTHORIZED` is authoritative).
- `currentMode()` — reads `admin_mode` only; it is a *view* preference, never an authorization signal.
- `setMode()`, `clearAdmin()` (drops both keys → lands on the customer side), `getToken()`, `saveToken()`, `setAdminSession()`, `refreshAdminToken()` — the **only** caller of `adminLogin{action:'refresh'}` in the app.
- `syncTabBar(mode)` — rewrites index 0's text/icons/nav title via `wx.setTabBarItem` (`home*.png` ⇄ `manage*.png`); tab pages only.

Since `currentMode()` ignores the token, a stale `admin_mode: 'admin'` with no token leaves 首页 showing the dashboard's 去登录 card. Recovery: tap 去登录, or 顾客端入口 in 个人中心 (which shows whenever `currentMode() === 'admin'`, token or not — otherwise there'd be no way out). `adminPanel.ensureSession()` intentionally does **not** switch back to the customer side on failure, for the same reason.

切换 between the two ends is a *view* switch, not a logout: 化妆师 bounces between 顾客端入口 and 化妆师入口 without re-entering the password.

`components/adminPanel` has no page lifecycle — `pages/index` drives it (`ready()` loads once; `index.onPullDownRefresh` calls `refresh()`, which must **return the whole promise chain** or the pull-down spinner stops before data lands). Methods must live under `methods` (top-level methods are silently dropped by `Component`, unlike `Page`). `logout()` revokes server-side first, then clears local state **regardless of outcome** — skipping the revoke leaves `users.admin` true (退出 becomes fake), while gating the clear on success traps her in the dashboard on a network blip. It differentiates the toast so a failed revoke is never reported as success.

### Tab bar

`app.json` defines a native two-item tabBar: `pages/index/index` (首页) and `pages/profile/profile` (个人中心). Tab pages are cached, so their `onLoad` runs only once — anything that must refresh on every visit belongs in `onShow` (`index` already reloads there, and re-reads `currentMode()` there because the artist may have switched sides from 个人中心). Navigate **between** tab pages with `wx.switchTab` only; `wx.navigateTo` fails on a tab page. `adminSlots`/`adminStyles` are not tabs and are reached from the dashboard via `wx.navigateTo`.
- **Cloud functions** (`cloudfunctions/<name>/index.js`) — one directory per function, each with its own `package.json` depending on `wx-server-sdk ~2.6.3`. Every function starts with `cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })`; the env ID is hardcoded once in `miniprogram/app.js` (`globalData.env`).

There is no custom component other than `components/infoForm`, `components/adminPanel` and `components/scheduleGrid`.

### 课程表组件 (components/scheduleGrid)

时段的周导航 + 3×7 网格 + 点格子弹出的妆造编辑弹窗 + 弹窗里的只读顾客信息弹窗，全部收在这一个组件里，**`components/adminPanel`（化妆师后台首页）是它唯一的宿主**。后台首页把它放在「开启提醒」行和统计卡之间，开关时段/设妆造/看顾客详情都不必再跳页；**起止时间不在这里改**（改到「时间管理」页 `pages/adminSlots`），弹窗里的时间只读显示。「操作说明」（`show-tips`）挂在这份课程表上。

网格的形状：一个「时段框」（某一天的上午/下午/晚上）里可能有**多个时间范围**，每个一个按钮竖着排，按钮高度按时间范围**时长**分摊（`style="flex: {{w.span}} 1 0px;"`，`span` 是分钟数）——只开一段占满整格，开两段各占一半。框高是原来的两倍（`.slot-cell{min-height:200rpx}`）。顾客端只显示可约/已占/我的，后台**全部显示**（化妆师要看到哪些还没开放）。

⚠️ **按钮的 `min-height` 必须 ≥ 按钮里文字的实际高度**（三行：开始/结束/状态 ≈ 72rpx，后台 ≈ 76rpx）。按钮用 `flex-basis:0` + `flex-grow` 分摊高度，容器高度一旦定死，`min-height` 给小了按钮会被压扁、文字溢出到按钮外面——现象是「多个时间挤在一起」。改字号或行高时这里要一起改。

**三段的高度不一样**（化妆师晚上不接妆）：行元素带 `part-{{slot.key}}` 类，用 `.part-morning .slot-cell` / `.part-afternoon .slot-cell` / `.part-evening .slot-cell` 分别设 `min-height`（顾客端与后台 300/300/100rpx，时间管理页 144/144/48rpx）。要调比例改这三行即可，`.slot-cell` 里的 200rpx 只是兜底基准。**晚上彻底不接单的话，去「时间管理」把晚上那段的时间范围删空**，比单纯调高度更干净。

约定（与 `infoForm` 同一套）：

- 组件方法**必须**挂在 `methods` 下，`attached()` 里做首拉（`adminListSlots` + `adminStyles`）。自定义组件样式默认 `styleIsolation: isolated`，所以宿主 adminPanel 的 `.btn-primary` / `.container` 与组件内的同名类互不干扰，两个 `.wxss` 里出现同名类是安全的。
- 宿主用 `selectComponent('#scheduleGrid').reload()` 驱动重拉；`reload` 返回 Promise，**只重拉时段表**（妆造库由 `styleCache` 在 `attached()` 时拉一次，见「调用次数」一节）。**取不到组件要容错**——首帧 `isAdmin` 还是 false 时子组件尚未渲染。
- 开关时段 / 保存妆造后**不要 `loadSlots()`**：云函数回传 `slotState`，用 `patchWindow()` 把它塞回本地缓存再重算网格。见「调用次数」一节。
- 令牌失效时组件**只 toast 并 `triggerEvent('authfail')`，绝不清本地登录状态**：后台首页的 `handleAuthFail()` 要先静默重签，组件自己 `removeStorageSync` 会把那扇门掐断。页面的 `handleAuthFail` 才调 `clearAdmin()`。
- `info-form` 由组件自己的 `.json` 注册（弹窗需要）。
- 格子右上角的 `⏱` 角标表示「这一天的这一段被单独调整过时间」，具体时间看格子上的起止时间。

### 操作说明（可折叠的「说明」卡片）

后台三处都有「💡 操作说明」卡片（`scheduleGrid` 的 `show-tips`、妆容管理页、化妆品管理页），**默认收起只露两行**，点标题行右边的三角展开、再点收起。展开状态是纯本地 `data.tipsExpanded`，不发任何云函数调用。

三条约定：

1. **正文整段存在 `data.tipsText` 里，是一个用 `\n` 连起来的字符串**，不是一个数组。`<text>` 组件会把 `\n` 渲染成换行，这样 `-webkit-line-clamp: 2` 才能精确地按「行」截断；拆成多个子 `<view>` 的话每个子节点会各占一个 flex item，截断粒度会变成「条」而不是「行」（而「条」的条数不等于「行」——一条可能折成两行）。想改文案就改那个数组。
2. **展开态用 `display: block` 切换，不要写 `-webkit-line-clamp: unset`** —— 各端对这个关键字的支持不一致，切 `display` 最稳。收起是 `.collapsed`（`-webkit-box` + `-webkit-line-clamp: 2` + `overflow: hidden`），展开是 `.expanded`（`display: block`）。
3. **「展开/收起」和三角方向都由 `tipsExpanded` 这一个布尔量驱动**（`{{tipsExpanded ? '收起' : '展开'}}`、`{{tipsExpanded ? '▲' : '▼'}}`），不要引入第二份状态。这三处都在后台、不参与 i18n，正文文案可以直接写中文。三角用 `▼`/`▲` 字符，跟项目里已有的 `◀ ▶ ‹ ›` 一致；不要为了好看去用图片或图标字体（会多一个资源依赖）。

### Cloud database collections

- `timeSlots` — one doc per `date` (`YYYY-MM-DD`), shape `{ date, windows: { '<时间范围id>': { open, booked, done, styles? } } }` where `styles` is a list of `{ name, price }` (the 妆造 options offered for that range). 文档里**不存时间**——时间在配置文档里（见「时间段是数据」一节）。Created lazily by `adminSetTimeSlot` (ranges without an entry are closed). 旧文档是平铺的 `{date, morning:{…}}`，读取时自动并进 `windows`（旧时段名直接当 id 用 → 旧预约仍然对得上）。**另有一篇 `_id='slot_times'` 的配置文档**（时间范围的起止时间）——它没有 `date` 字段，所以按日期查时段表的所有查询都不会命中它；`adminListSlots` 不带日期区间时会把没有 `date` 的文档滤掉。
- `bookings` — one doc per appointment: `_openid`, `date`, `slot`, `slotName`, `name`, `skinType`, `remark`, `styleName`, `stylePrice`, `finalPrice`（实付 = 原价 - 抵扣）, `couponCode`（用了哪张券，没有就是空串）, `couponAmount`（**实际抵扣**了多少）, `styleRefPhotos`, `status`, `createTime`, `updateTime`. `styleRefPhotos` 是「想画的妆容照片」（见「想画的妆容照片」一节），选填。`review` 是顾客对这一单的评价 `{ content, rating, createTime, updateTime }`（见「顾客评价」一节），只有「已完成」的单才有。`rating` 是可选的星级（1~5），没打分的评价**没有**这个字段。
- `users` — one doc per customer, keyed by `doc(openid)`: `_openid`, `avatarUrl`, `nickname`, `info`, `updateTime`, and the server-owned `admin` / `adminUpdateTime` (see 免密登录 below). `info` is the 个人信息表 written by `pages/profile`: `gender`, `skinType`, `sensitiveLevel`, `hasAcne`, `hasCosmeticSurgery`, `hasAllergy`, `allergyNote`, `photos` (array of cloud-storage fileIDs, ≤ 5). Two fields are conditional and the server enforces it, not just the UI: `sensitiveLevel` is kept only while `skinType === '敏感性'`, and `allergyNote` only while `hasAllergy === '有'` — a stale free-text value is dropped whenever its parent toggle turns off. **`admin` must never enter any whitelist patch or the `get` response — it is written only by `adminLogin`/`adminLogout`.** **This collection must be created manually in the cloud console** (permission: 仅创建者可读写) — the function turns the resulting `-502005` into a readable message but cannot create it itself. Without it, passwordless re-mint always fails and the artist re-enters the password every time.
- `noticeImages` — 化妆注意事项图片，一文档一张图：`lang`（`zh` / `en`，中英文各一组）、`fileID`（云存储 `notice/` 目录）、`sort`、`createTime`、`updateTime`。每种语言最多 5 张（服务端硬限制）。集合里还有一篇 `_id='meta'` 的标记文档（**没有 `lang` 字段**，所以任何按 `lang` 过滤的查询都命中不到它）：它的作用是标记「这个集合被化妆师管理过」——一旦存在，`getNoticeImage` 就不再回退旧图。详见「注意事项图（可多张、可自维护）」一节。**首次写入时云数据库会隐式创建集合**；万一环境关掉了自动创建，函数会把 `-502005` 翻译成「去控制台新建集合 noticeImages」的提示。
- `coupons` — 一张券码一条文档：`_id`（**归一化大写后的券码**，主键）、`code`（原始大小写混合的券码，给人看）、`amount`（面额，元）、`expireDate`（`YYYY-MM-DD`，`''` = 长期有效）、`active`、`redeemed`（**是否已被兑换**，布尔）、`usedBy`（兑换者 openid，仅在已兑换时有意义）、`usedTime`、`spent`（**是否已被用在一单上**，布尔）、`spentBooking`（用在哪一单）、`spentTime`、`spentToken`（占用凭证，回滚用）、`createTime`。**一张券只能被兑换一次**，所以「谁拿到了哪张券」不用第二个集合 —— 顾客的券 = `usedBy` 等于自己 openid 的那些文档。详见「优惠券」一节。

### Customer profile (头像/昵称/个人信息表)

`pages/profile` renders the WeChat avatar and nickname: `<button open-type="chooseAvatar">` and `<input type="nickname">` (both need 基础库 ≥ 2.21.2). The avatar temp path from `chooseAvatar` is uploaded to cloud storage immediately (`avatars/<timestamp>-<rand>.<ext>`) and only the resulting `fileID` is kept — the temp path is not durable. Bare-face photos go to `bareface/<timestamp>-<i>-<rand>.<ext>`, max 5, via `wx.chooseMedia`.

The `users` doc is the source of truth; `wx.setStorageSync('user_profile' / 'user_info', …)` are render caches only, to make the page open instantly.

**素颜照 fileID 只能上传者本人直接渲染，化妆师看不到。** `<image src="cloud://…">` 会按当前用户的 openid 校验存储桶的 ACL，桶若是「仅创建者可读写」，顾客能看自己的照片，化妆师后台却一片空白——代码和数据都没错，症状却像丢图。别去放宽桶权限（素颜照敏感，任何用户拿到 fileID 就能读别人的）。正确做法是 `adminGetUserProfile` 用 admin SDK 调 `cloud.getTempFileURL` 换成 https 临时链接再返回；admin SDK 绕过 ACL，桶权限保持不变。顾客端存回 `users` 的仍是 fileID，别把临时链接写进库（会过期）。这是存储 API 调用，不消耗云函数调用次数，但只在化妆师点开「详细信息」时触发，照片为空要直接短路。

Two `userProfile` actions write the doc, and they must stay separate: `save` (avatar + nickname) and `saveInfo` (the form). The form does **not** edit 昵称 — it shows the header's nickname as read-only text, because the two fields are the same `nickname` in the doc and letting both edit it invites drift. `openInfo` seeds `form.nickname` from the header so the display is never stale. All enum values are whitelisted server-side, and `photos` entries that are not `cloud://`/`http(s)://` URLs are dropped.

**`doc().set()` replaces the whole document — never use it to update a single field here.** The header save originally did, which silently wiped the form. Both actions now read first (`readDoc`) and use `update({ data })` when the doc exists, falling back to `set` to create it. Also note: cloud-function-side `set`/`update`/`add` all require the `{ data: {...} }` wrapper; passing bare fields fails with `parameter.data should be object instead of undefined`.

**昵称 is entered in exactly one place and read everywhere else.** It is set on `pages/profile` and nowhere else — `pages/profile`'s info modal and the booking modal on `pages/index` both render it as read-only text (`form-static`, dashed border) and read it via `userProfile` `{action:'get'}`, with `wx.getStorageSync('user_profile')` as the fast first paint. `pages/index` still *sends* it as `createBooking`'s `name` field so the admin booking list is unchanged; do not rename that field. An empty nickname blocks booking with 请先到个人中心设置昵称.

### 首次登录（头像昵称授权）

新用户第一次进小程序，个人中心「我的资料」卡里**只显示一个「登录」按钮**，头像和昵称都不显示；点一下登录按钮就同时授权微信头像和微信昵称，授权完才渲染头像和昵称。登录过之后回到老行为：点头像只换头像、点昵称只用微信昵称，各自独立授权。

**微信已经没有「一次授权拿头像+昵称」这个 API 了。** `wx.getUserProfile` 已于 2022-10-25 被官方收回，现在只会返回默认灰头像和「微信用户」，不能当主路径。所以「一键登录」只能用现行两块能力拼：头像走 `<button open-type="chooseAvatar">`，昵称走 `<input type="nickname">`（聚焦后键盘上方自带「使用微信昵称」）。**登录按钮本身就是 chooseAvatar 按钮**，点它直接调起微信头像选择器；选完之后代码把昵称输入框的 `focus` 置 true，键盘上那个「使用微信昵称」直接可点——两次授权连成一次登录。

- `loggedIn` = 有头像**或**有昵称。首屏先用 `storage` 的 `user_profile` 缓存判断（那只是渲染缓存，为了秒开），云端回包再校准。**`loggedIn` 只从 false 变 true** —— 云端回包不能把正在进行的登录流程打回「登录」态。
- 登录流程：`chooseAvatar` → 上传头像（`uploadAvatar`；临时路径会被清理，必须立刻换成 fileID）→ 切资料态 + 延迟 300ms 置 `nickFocus`（要等头像弹层彻底关掉，否则 iOS 上键盘弹不出来）→ **头像先落库**（顾客不填昵称就走人也不丢）→ 昵称输入后防抖 600ms 自动落库 → 提示「登录成功」。
- **保存必须串行。** 头像那次 save 和昵称那次 save 会连着发，并发时后到的请求会把先到的覆盖掉 —— 昵称='' 的那次若后到，`users.nickname` 就被抹掉了。`saveProfile()` 用一条 Promise 链串起来，真正干活的是 `doSave()`。
- **回包只覆盖「发出去那一刻」的值。** 等回包期间顾客又改了昵称，不能被这次回包冲掉：`doSave` 先记住 `sentAvatar`/`sentNickname`，回包后逐字段比对再决定要不要 setData，`dirty` 再用新基准线重算。
- 静默保存**失败一定要提示**：登录流程里的自动保存不弹「已保存」，但失败必须弹，否则顾客选好了头像却发现没存上而毫无提示。
- 登录态下「保存资料」按钮**不出现**（没什么可存）；登录完成后 `dirty=false`，按钮自动变灰。
- 文案在 `utils/i18n.js` 的 `profile.*`（zh/en 都要有，en 缺词会静默回退中文）。首页提示「未设置昵称」的两处文案也指向「个人中心登录」。

### 个人信息表组件 (components/infoForm)

`components/infoForm/` is the single copy of the form — used by `pages/profile` (title 个人信息, `require-complete=false`, so it saves partially-filled data), `pages/index` as the pre-booking confirmation and its 详细信息 button, and `pages/admin` with `readonly` for viewing a customer's data. All three register it in their page `.json` via `usingComponents`. The component owns editing and photo upload only; the parent decides where to store and what happens after. Custom components exist only here — don't add more casually.

`readonly` (admin only) makes chips/inputs/photo upload inert and swaps the footer for a single 关闭 button; the guards live in the JS handlers as well as the template. Data comes from the new `adminGetUserProfile` cloud function, which verifies the admin token (duplicated `verifyAdmin` block, per convention), validates the openid shape, and returns a **whitelisted** set of fields — never spread the raw `users` doc back. A missing record is `success:true, exists:false`, not an error, so the page shows "该顾客还没有填写个人信息".

`adminGetUserProfile` has **three entry modes**: `bookingId` (dashboard booking cards — 后台首页预约卡片的「详细信息」), `date`+`slot` (课程表里的「详细信息」按钮), and `openid` (按顾客查资料，不带参考图). The `date`+`slot` mode exists purely to save 云函数调用次数 — 时段管理 only knows `booked: true`, and the customer's `_openid` lives solely in `bookings`, so a two-call client flow (adminGetBookings → adminGetUserProfile) becomes one call that resolves the booking server-side. It queries `.where({date})` only and filters `slot` in memory on purpose: a `date`+`slot` composite query may demand a new index. Nothing in the page prefetches bookings on modal open — opening the slot modal costs **zero** cloud calls, and the profile is fetched only when she taps 详细信息. The `bookingId` mode exists because 「想画的妆容照片」存**预约**上、不在顾客资料上 —— 要知道是哪一单才拿得到参考图；它顺带让 openid 可以从预约文档里反推（服务端自己写的数据，比客户端传的可靠）。

**Booking is gated on a complete profile, and the rule lives in two places that must agree:** `miniprogram/utils/profileInfo.js` (`missingFields(info)`) for the client, and `missingProfileFields(nickname, info)` in `cloudfunctions/createBooking/index.js` for the server. Required: 昵称, 性别, 肤质, 大面积爆痘, 整容/医美, 化妆品/发品过敏, plus conditional 敏感性程度 (only when 肤质=敏感性) and 过敏说明 (only when 过敏=有). **素颜照是选填的** —— 预约时不上传也能提交（2026-12-31 改：此前客户端的 `requirePhoto` 与云函数各卡「至少 1 张」，两处已同时去掉，别再改回来）。Both sides take `nickname` + `info` as separate args — never pass the whole user doc to the field-level helpers, that mistake reads as "everything missing".

Client-only enforcement would be worthless here, so `createBooking` re-checks server-side and returns `{code:'PROFILE_INCOMPLETE', missing}`; the page responds by reloading the profile and reopening the form so the gaps are visible.

`pages/index` renders the component in two modes via `data.infoMode`: `confirm` (before submitting a booking — complete + photo required, submitText 确认并预约, and saving continues into `createBooking`) and `view` (the 详细信息 button on each booking card — always open, never blocked on completeness, saves only). `openInfoDetail` is what switches to `view`; `submitBooking` switches to `confirm`. One component instance, mode chosen by the bound props. **`view` 模式是**带预约 id** 的**（`data-id="{{item._id}}"`）：弹窗里改的「想画的妆容照片」属于那一单，所以 `openInfoDetail` 要从 `myBookings` 里找出这一单，把它的参考图当编辑起点（`detailStyleRefs`），改完再写回 `bookings`（见「想画的妆容照片」一节）。

### 中英文界面切换 (utils/i18n.js)

顾客端界面可在**个人中心「我的资料」卡片右上角**用 中/EN 开关切换，给外国顾客用。**只翻顾客端**（`pages/index`、`pages/profile`、`components/infoForm`）；化妆师后台（adminLogin / adminSlots / adminStyles / adminCosmetics / adminNotices / adminPanel / scheduleGrid）保持中文。开关只放在个人中心，是因为语言是**每个顾客自己的**偏好，不能让化妆师替所有顾客设定。

四条不变量，改动前务必读完：

1. **WXML 不能调用 JS 函数。** 所有文案必须先进 `data` 才能渲染：页面/组件把整份字典放进 `data.L`，模板写 `{{L.index.someKey}}`。往 WXML 里加中文常量等于把这一屏钉死在中文。
2. **存进数据库的枚举值本身就是中文**（性别 男/女、肤质 干性/油性/…、过敏 有/无），云函数按值做白名单校验 —— **改值等于改契约**。只翻「显示标签」：`label(kind, value)` 的映射表以**中文原值为 key**（key 就是数据库里的值，拼错不可能发生），中文侧是恒等映射。`infoForm` 的选项因此拆成「值 + 标签」两半：`item.value` 存库（`男`），`item.label` 显示（`Male`）。
3. **语言切换不引入订阅/发布机制。** 语言只能在个人中心改，而个人中心是 tab 页 → 切回首页时 `onShow` 必然触发 → 首页重读一次 `getLang()` 重渲染即可。组件（info-form）通过 `lang` **属性**接收，父页面 setData 后属性变更即触发重渲染。**不要**把 `lang` 挂进 infoForm 现有的 `'visible, info, nickname'` observer —— 那个 observer 会重置整个 form，语言一变就把用户正在填的表清空了。语言单独一个 observer，只换文案、绝不碰 form。
4. **只有 `setLang()` 落盘**（storage 的 `ui_lang`）。自动检测的结果**不写** —— 于是「用户没主动选过」时跟随微信系统语言，「主动选过」则以用户的选择为准。检测用 `wx.getAppBaseInfo().language`（要 2.24.7+，基础库低时函数不存在，必须先 `typeof` 判断），回退 `wx.getSystemInfoSync().language`；**非中英文一律回退中文**（客群是中文用户，日文/韩文微信不该看到英文界面）。

`utils/i18n.js` 的 API：`detectLang()` / `getLang()` / `setLang(lang)` / `getDict(lang?)` / `t(key, vars)` / `tIn(lang, key, vars)` / `label(kind, value)` / `labelIn(lang, kind, value)` / `listJoin(arr)` / `listJoinIn(lang, arr)`。`t()` 的回退链是 `en[key]` → `zh[key]` → `console.warn` + 返回 key —— **绝不把原始 key 漏到界面上**；另有一个启动期自检遍历 zh 树、警告 en 里缺的词条（zh 是完整的基准）。

`tIn`/`labelIn`/`listJoinIn` 是给**语言可能被钉死**的组件用的：后台两个宿主（adminPanel、scheduleGrid）给 info-form 传 `lang="zh"`，即便全局语言是英文，化妆师看到的顾客资料弹窗也必须是中文。这类地方**绝不能用全局的 `t()`/`label()`**。

`syncTabBar` 必须拆成两个函数：`wx.setNavigationBarTitle` **只作用于当前显示的页面**，在个人中心调 `syncTabBar` 会把个人中心的标题刷成首页的「我的化妆预约」。所以 `syncTabBar(mode)`（含标题，只在 `pages/index` 调）和 `syncTabBarItems(mode)`（只改 tab 文案/图标，个人中心用）分开。

`utils/slots.js` 里「上午/下午/晚上」三段仍是稳定标识符：行标题 `{{L.slot[slot.key]}}`（key ∈ morning/afternoon/evening）；状态 `{{L.status[item.status]}}`、星期几 `{{L.dow[item._idx]}}`（`_idx` 0..6 周一起）。**时间范围本身不是标识符**——它的 id 才是（`afternoon`、`w1`…），顾客端按钮上显示的是起止时间。`utils/profileInfo.js` **零改动**：`missingFields()` 返回的字段名**保持中文**（前后端各有一份，规则必须一致），只在显示处用 `label('field', m)` 翻。

云函数侧按仓库约定**各抄一份** `MSG = {zh:{…}, en:{…}}` + `normalizeLang(l)`（未知一律 zh）。客户端每次调用带 `lang`；部署顺序无所谓：旧函数收到 `lang` 忽略 → 显示中文，新函数没收到 `lang` → 也显示中文，**两个方向的失败模式都是温和的**。已本地化的：`userProfile` / `createBooking` / `cancelBooking` / `getNoticeImage` / `updateBookingPhotos`。`listWeekSchedule` 没做 —— 它的 message 只进 `console.error`，界面弹的是客户端自己的 `t('common.loadFailed')`。

> **已知限制：订阅消息仍然是中文。** 模板字段 `thing` 上限 20 字，`phrase` 是「限定五个中文汉字以内」——「Booking confirmed, please arrive on time」有 42 字，装不下；`phrase5` 更是纯中文字段。要支持英文必须在公众平台改模板字段类型，超出本次范围。

### 时间段是数据：默认日程 + 单日覆盖（一天可以有多段）

一天不再只有三个固定时段。**上午 / 下午 / 晚上每一段都可以有多个「时间范围」**——
例如下午拆成 13:00-15:00 和 15:00-17:00，各接一位顾客。网格里一个时段框里
竖着排这些时间范围，按钮高度按时间范围**时长**分摊：只开一段占满整格，
开两段各占一半。

权威值存在 `timeSlots` 集合的固定 `_id='slot_times'` 文档里：

```
{
  // 默认日程：没有单独调整的日期都沿用
  schedule: {
    morning:   [ { id:'morning', start:'09:30', end:'11:30' } ],
    afternoon: [ { id:'afternoon', start:'14:00', end:'17:00' } ],
    evening:   [ { id:'evening', start:'18:00', end:'21:00' } ],
  },
  // 单日覆盖：只写被单独改过的那天/那一段（空数组 = 这天这一段不接单）
  overrides: { '2026-12-12': { afternoon: [ { id:'w1', start:'13:00', end:'15:00' } ] } },
  seq: 3,                       // 时间范围 id 的生成计数器
  updateTime: <serverDate>
}
```

- **有效时间范围 = `overrides[date][part] ?? schedule[part]`**（单日覆盖优先；覆盖成空数组表示「这天这一段不接单」）。这条规则在 `miniprogram/utils/slots.js` 和各云函数里**各抄一份**，改一处要改几处——两个目录不共享文件系统，只能人工同步。
- **时间范围的 id 是稳定的**（`morning`/`afternoon`/`evening`/`w1`/`w2`…）。预约的 `bookings.slot` 存的就是这个 id：改了起止时间 id 不变，预约才不会掉；新加的时间范围由**服务端**分配新 id（客户端传空 id 即可）。
- 时间段字符串统一是 `'HH:MM-HH:MM'`（**一个**连字符）：订阅消息的 `fmtTime` / `fmtDateTime` 用 `split('-')[0]` 取开始时间，多一个连字符就会取错。
- 兜底默认值 `09:30-11:30 / 14:00-17:00 / 18:00-21:00` 只在「配置文档还不存在」时用得到，不是权威值。配置文档里**显式写的空数组**（这段不接单）**不**退回兜底值。
- `overrides` 只保留今天及以后的日期（写的时候顺手剪掉过期的），文档不会无限膨胀。
- `bookings.slotName` 存**下单那一刻的有效时间段**（快照）。

**旧数据自动迁移**：旧配置文档是 `{morning:{start,end}, afternoon:{…}, evening:{…}}`，
旧 `overrides` 是 `{date:{morning:{start,end}}}`，旧日期文档是 `{date, morning:{open,booked,done,styles}}`。
读取时（`normalizeConfig` / `normalizeDayDoc`）自动转成新结构，**id 沿用
morning/afternoon/evening** → 已有的旧预约仍然对得上，不会变成孤儿。
旧日期文档的 `windows` 映射在第一次写入时自动补上（`createBooking` 落单前先升级文档）。

**云函数 `adminSlotTimes`**（新目录，`verifyAdmin()` 按约定抄一份）管所有时间动作：

| `event.action` | 入参 | 行为 |
|---|---|---|
| `'get'` | — | `{ config, defaults }` |
| `'setSchedule'` | `schedule:{morning:[{id,start,end}],…}` | 改默认日程 → 写配置文档 → 同步预约 → 回传新 `config` |
| `'setDay'` | `date, part, ranges:[{id,start,end}]` | 给某天某段设**单日覆盖** → 同步该天的预约 |
| `'clearDay'` | `date, part` | 删掉单日覆盖（回到默认日程）→ 同步该天的预约 |

校验：`HH:MM` 合法、`start < end`、时长 ≥ 1 小时、**同一天各段之间不能有交集**
（相邻不算重叠）。删除一个还有有效预约的时间范围会被拒绝保存——留着预约却让
时段消失，化妆师会以为那一单没了。同步预约只查 `status in (pending, confirmed)`
（单字段查询，复合条件要索引），**按每条预约自己那天的有效时间范围写** `slotName`。
已完成/已取消/已拒绝的历史不动。

**入口**：`pages/adminSlots`（后台首页「时间管理」→）。页面里有两块：
① **默认日程**（三段各自的时间范围列表，改完点「保存默认日程」）；
② **简易课程表**（3×7 网格，只区分上午/下午/晚上）——点某一天的某个时段就弹出
小框，把那一段细分成几段（`setDay` / `clearDay`）。
**所有起止时间的修改都在这一页**，后台课程表（`components/scheduleGrid`）只管
开关预约、设妆造、看顾客详情，弹窗里的时间只读显示。

**读取路径不额外花云函数调用**：配置跟着 `listWeekSchedule`（顾客端）和
`adminListSlots`（后台）一起回来，`config` 字段（旧服务端返回的 `slotTimes`
客户端也认）。

### 开始时间即截止（顾客端）vs 结束时间翻篇（后台）

**两端的过期判定故意不一样，别互相「统一」：**

| 判据 | 含义 | 谁在用 |
|---|---|---|
| `isSlotStarted(date, start)` —— 按**开始**时刻 | 这个时段**已经开始**，不能再约 | 顾客端首页（`pages/index`）+ 服务端 `createBooking` + `sweepOverdue` 拒 pending + 后台课程表判「不可约」 |
| `isSlotExpired(date, end)` —— 按**结束**时刻 | 这个时段**已经结束**，这一格翻篇了 | 后台课程表（`components/scheduleGrid`）+ `sweepOverdue` 完成 confirmed |

- 顾客端的规矩：**过了开始时间就是「已超时」**。晚上 18:00-21:00 的时段，18:00 一到顾客端就显示「已超时」，不能再约——理由是**临时约对化妆师不利**（只剩一两小时，妆造根本做不完）。以前按结束时刻判，20:00 还能约 18:00-21:00，等于允许在时段进行中临时下单。
- 服务端 `createBooking` 必须用**同一个**判据（开始时刻）兜底，否则旧页面/改系统时间仍能下单。文案 `MSG.slotStarted`。
- 顾客端格子**只显示** `我的` / `已占` / `可约` 三种：没开放的、已经开始的、过去的日期都不显示（页面更清爽，化妆师说「顾客端只显示可约和已约的」）。**「我的」优先级最高**：已经约了的人过了开始时间也仍然看得到那一单（还要能取消、看详情）。
- 文案：`L.index.slotExpired` = 「已超时」/「Timed out」（顾客端）；后台的「时段已过」和「不可约」是另一套文案，别混用。
- 页面停留期间时段会自己开始：首页用**一个精确定时器**（不是轮询）到点本地重算，把还能约的格子翻成「已超时」——`applyTimeGuard()` / `scheduleGuard()` / `clearGuard()`，**不发云函数调用**；`onHide`/`onUnload` 要停掉定时器。
- 后台课程表的**「时段已过」仍按结束时刻判断**（过了结束时刻就翻篇）；但 2026-12-31 起新增了**「不可约」**，按**开始**时刻判断（见下面「时段过了自动结算」）。两者并存，别互相覆盖。

### 时段过了自动结算（三条规则，2026-12-31）

化妆师定的规则，以 11:00-12:30 这一段为例：

| | 触发时刻 | 结果 |
|---|---|---|
| ① 开始了还没人约 | **开始** | 该时段「不可约」（顾客端到点就不显示，服务端 `createBooking` 也拒） |
| ② 开始了还没确认 | **开始** | 预约自动 `rejected`（时段占用释放 `booked=false`） |
| ③ 已确认了 | **结束** | 预约自动 `completed`（时段 `done=true`） |

- 跑在 `sweepOverdue`（定时触发器，每 15 分钟一次）。⚠️ **这个文件里的 `beijingNow()` 必须自己定义**（云函数之间不共享模块，与 `createBooking` 各抄一份）—— 以前漏定义，定时器每次触发都抛 `ReferenceError`，**自动结算从来没有真正跑起来过**（「时段过了不会自动拒绝/自动完成」就是这个）。
- ② 的触发点从「结束时刻」改成「开始时刻」：开始之后再没人确认的单，化妆师多半是临时有事，直接拒掉比一直挂着「待确认」强。
- 状态更新一律用带 `status` 条件的 CAS（`updated===0` = 状态已被化妆师/顾客改过，跳过），手动路径与自动路径互斥，一单最多发一条订阅消息。自动拒绝**不发消息**（刻意保留，见「订阅消息」一节），自动完成发「提醒评价」。
- ① 是**显示层**规则，**不写库**：后台课程表按开始时刻把「已开始 + 没人约 + 还没翻篇」的格子显示成「不可约」（`toCell` 的 `unavailable` 字段），点击提示「该时段今天已经开始了，不能再开放预约」。顾客端仍然是「到点就不显示」，**不**显示「不可约」三个字。
- 起止时刻来自配置（单日覆盖优先）；配置里已经没有这个时间范围时，退回预约自带的 `slotName` 快照（`'11:00-12:30'`），认不出来就**不结算**（宁可不结算也不误杀）。
- 扫描要**翻页**（`MAX_PAGES`），不能只取一页 —— 待确认 + 已确认的预约超过 100 单时，只取一页会让排在后面的单永远结算不了。

### Booking slot lifecycle

Time ranges per day are **data** (see above), grouped into the three parts 上午/下午/晚上. A booking's `slot` field holds the **time-range id** (e.g. `afternoon`, `w1`) — not a part name, not a time string — so editing a range's start/end keeps the booking attached to it. The three parts are still defined in two places and must be kept in sync manually: `miniprogram/utils/slots.js` (`PART_DEFS` — the frontend source of truth) and the `PART_KEYS` constant at the top of each cloud function. The old `'8-11点'` / `'14-17点'` / `'18-21点'` slot-name strings are gone — the display name is now the configured range string.

Status state machine (enforced in `adminUpdateBooking` via `ACTION_MAP`):
`pending → confirmed → completed`, plus `pending → rejected`. Customers cancel via `cancelBooking`.

Known bug: the customer form sends only `name` and `styleName`, but `createBooking` runs `String(skinType).trim()`, which turns the missing `skinType` into the literal string `"undefined"` and persists it. `skinType` is currently not displayed anywhere, so it is latent. Fix with `String(skinType || '').trim()` if you touch that function.

Concurrency: `createBooking` claims a time range with a conditional single-document update (`{windows.<id>.open: true, windows.<id>.booked: false}` → `booked: true`, `done: false`) rather than read-then-write, and rolls the claim back if the `bookings` insert then fails. Preserve this if you refactor that path.

### 妆造 (makeup styles) pricing

Per-slot 妆造 options and prices are configured by the admin (后台首页课程表) and stored on the `timeSlots` doc, not on the booking. `createBooking` re-validates the chosen `styleName` against the slot's server-side list and **copies the price from the server** — the client never sends a price. If the slot has any styles configured, the customer must pick one.

### 想画的妆容照片（单次预约，不存个人资料）

顾客在预约前的「确认个人信息」弹窗里、素颜照**下方**，可以上传最多 **3 张**参考图（选填），告诉化妆师想要什么效果。

**它属于「这一次预约」，不属于个人资料。** 顾客每次想画的妆容大概率不同，所以每下一单都要重新传 —— 参考图存 `bookings.styleRefPhotos`（云存储 fileID 数组），**绝不进 `users.info`**。`userProfile` 云函数的 `normalizeInfo()` 是白名单式的，`styleRefPhotos` 不在返回结构里，所以它在结构上就写不进个人资料；**不要为了"方便"去改那个白名单**。同理，`MAX_STYLE_REF_PHOTOS` 也**不能**加进 `utils/profileInfo.js` 的 `emptyForm()` —— 那个键集合同时是 `sameForm()` 的比较范围，加进去会打乱「资料没改就跳过写入」的优化。

| 谁 | 在哪 | 怎么拿到图 |
|---|---|---|
| 顾客 | 预约确认弹窗（上传） | `infoForm` 组件，`show-style-refs` 属性打开；上传到 `style_refs/` 目录 |
| 顾客 | 首页「我的预约」卡片上的「详细信息」弹窗（**可改**） | 起点是这一单已存的图（`style-ref-seed`），改完写回 `bookings` |
| 化妆师 | 「详细信息」弹窗里、素颜照正下方 | `cloud://` fileID 会被桶的 ACL 挡住（桶是「仅创建者可读写」），必须由 `adminGetUserProfile` 用 admin SDK 换 https 临时链接 |

**卡片上不显示参考图**（`pages/index` 的「我的预约」卡片里没有缩略图）—— 参考图只在「详细信息」里看和改，顾客改的也是「这一单」的那组图。

组件里的状态是 `data.styleRefPhotos`（顾客上传的 fileID），**不在 `data.form` 里** —— `form` 是要存进 `users.info` 的个人资料。`onSubmit` 把它单独放在事件负载的 `styleRefPhotos` 键上（`slice()` 过的副本），父页面在第一个 `await` 之前取出来，直接带给 `createBooking`。

**只在弹窗「从关变开」时重置**，而且重置成的是父页面给的初始值 `styleRefSeed`，不是清空（组件 observer 里用实例字段 `_lastVisible` 判断）。资料回包导致 `info` 变化时**不能**重置 —— 否则服务端判定 `PROFILE_INCOMPLETE` 重开弹窗，顾客刚传的图就白传一次。

`styleRefSeed` 另有**一个独立 observer**（`styleRefSeed: function (seed) {...}`），父页面换了一单就换起点。父页面必须**先给 seed、后开弹窗**（两批 `setData`）：这样「刚打开时重置成种子」读到的 `this.data.styleRefSeed` 一定是新值，不会拿到上一单的照片。

**顾客改参考图要走一条专门的写回路径**：新云函数 `updateBookingPhotos`（`bookingId` + `styleRefPhotos`）。身份只认 `cloud.getWXContext()` 里的 openid，归属校验 `doc._openid !== openid` 一律拒绝，**且只允许改 `pending`/`confirmed` 的单**。图没动就别发请求（`sameList()` 比对，`sameForm()` 那个文件的同款工具函数）—— 云函数调用次数是稀缺的资源。

`adminGetUserProfile` 为了拿到参考图，**按预约 `_id` 查**（`event.bookingId`），openid 从**预约文档**里反推（服务端自己写的数据，比客户端传的可靠）；date+slot 那个入口本来就把预约查出来了，顺手换链接，**零额外数据库读取**。第三个入口（只传 openid）拿不到参考图 —— 没有预约就没有参考图。

### 顾客评价（已完成 → 评价 / 查看评价）

化妆师把预约标记成「已完成」之后，顾客端首页「我的预约」的卡片上出现 **评价** 按钮；评价完变成 **查看评价**（同一个弹窗，内容可改，改完「保存修改」）。已取消 / 已拒绝 / 待确认 / 已确认的卡片**一个按钮都不动**。

- **评价挂在预约文档上**：`bookings.review = { content, rating, createTime, updateTime }`，**不建 `reviews` 集合**。因为 `listWeekSchedule`（顾客端）和 `adminGetBookings`（后台）都**不带 projection 地返回整条预约文档**，`review` 自动跟着回包走 —— 页面判断「评价过没有」**一次云函数调用都不用多打**，也不用手动去控制台建集合。
- **五星评价**（可选）：顾客端评价弹窗里，「本次预约」**下面**、「评价内容」**上面**一行五颗星。点第 N 颗 = N 星，**再点同一颗 = 取消**（回到 0 = 不打分）。状态是 `data.reviewRating`（0~5 的整数），刻度数组是 `data.starScores`（`[1,2,3,4,5]`）；星星用 `bindtap` + `data-score`，**不用 radio**。选中星级存 `bookings.review.rating`（1~5 的整数）；**没选就不写这个字段**，所以老评价 / 没打分的评价读出来是 `undefined` 而不是 0 —— 后台靠 `wx:if="{{reviewRating}}"` 整行不显示。
- **顾客端**（`pages/index`）：弹窗直接用 `myBookings` 里的本地数据填（`openReview`），提交走新云函数 `submitReview`（`bookingId` + `content` + `rating`）。成功后就地打补丁 `myBookings.map(...)`，**不重拉整张列表**（补丁里要把 `rating` 一起写回，否则关掉弹窗再打开星星又回到 0）。
- **后台**（`components/adminPanel`）：「已完成**且**顾客评价过」的卡片才显示「查看评价」按钮（`item.hasReview`），点开弹框用本地数据填 —— 同样零额外调用。后台不参与翻译，文案直接写中文。评价弹窗里在「预约」下面只读显示星级（`reviewRating` + `starScores`，金色 `#F5B301`）。
- **服务端是硬约束**：`submitReview` 只认 `cloud.getWXContext()` 里的 openid，归属校验 `doc._openid !== openid` 一律拒绝，**且只允许评价 `status === 'completed'` 的单**。前端的按钮只是第一层 —— `sweepOverdue` 可能刚把状态改过。星级同样在服务端校验：**必须是不传或 1~5 的整数**，别的直接拒。
- 一单一条评价：再次提交就是「修改」，服务端覆盖同一条记录并保留第一次的 `createTime`、刷新 `updateTime`。
- `submitReview` 回传 `{ content, rating }`，**不回传时间戳** —— `db.serverDate()` 序列化回客户端会变成 `{$date: ...}`，客户端用不上；后台那边是从库里原样读的。
- **两端各有一次通知**（详见「订阅消息」一节）：这一单被标记完成（化妆师手动点「标记完成」，或 `sweepOverdue` 定时自动结算）→ 服务端给顾客发「提醒评价」；顾客提交**首次**评价 → 服务端 `submitReview` 给每个 admin 发「评价完成」。改评价不再发消息（省额度）。所以 `submitReview` 和 `sweepOverdue` 都需要 `config.json` 里的 `subscribeMessage.send` 权限。

### 优惠券（券码 → 顾客领取）

化妆师在后台「优惠券管理」页填面额 → 云函数生成一串 **10 位大小写 + 数字混合**的券码 → 化妆师把这串码给顾客 → 顾客在个人中心的「优惠券」弹窗里输入券码就领到这张券。**两个云函数、一个集合**：`coupons`（顾客端：`list` 我的券 / `redeem` 用券码兑换）、`adminCoupons`（后台：`list` / `create` 生成 / `delete`），共用集合 `coupons`。

- **券码归一化**：`_id` 是**大写后**的券码，顾客手输大小写不同也能对上（只查主键，不用建任何索引）；`code` 字段存**原始大小写混合**的那一串，是给人看、给人念的。字符集刻意剔掉易混的 `0/O/1/I/l` —— 券码是要顾客照着敲进去的，少一个「O 还是 0」的歧义就少一批输错的码；10 位 ≈ 58 bit 熵，撞码概率可以忽略（服务端仍然查一次重，`doc(id).set()` 前先确认没人用过）。
- **一张券只能兑换一次**：兑换用 `where({_id, redeemed:false}).update()` 做**原子占用**（不能「先查后写」—— 两个请求会都查到未兑换，然后都写进去），`stats.updated !== 1` 就是被别人抢先了。**「未兑换」用布尔字段 `redeemed` 表达，不用「`usedBy === ''`」这种空字符串哨兵** —— 空字符串等值匹配不在云数据库的文档承诺范围内，拿它当查询条件一旦不匹配就是「券全都不见了」的静默故障；布尔等值匹配是标准行为。`redeemed` 字段一定要写（`false`），缺字段同样匹配不上，券会被永久锁死。
- **openid 绝不回客户端**：顾客端和后台拿到的都只有一个 `redeemed` 布尔值；别人的券被兑换时只说「已被使用」，不说是谁的。自己的券重复兑换单独报 `ALREADY_MINE`。
- **顾客端弹窗做在 `pages/profile` 里**（不进 `components/`）：这个项目只有 `infoForm` / `adminPanel` / `scheduleGrid` 三个组件，不随便加第四个。顶部是券码输入框 + 兑换按钮，下面是排序切换 + 券列表。入口在「个人信息」入口**下面**，仅顾客视图可见（`wx:if="{{!isAdmin}}"`）；化妆师那边是另一个入口「优惠券管理」。
- **排序纯本地算，四档**：`按金额` = 面额大→小；`按到期时间` = 快到期→远期，长期有效（无到期日）排最后；**`已使用`** = 被用在某一单上的券（最近用掉的排最前）；**`已过期`** = 过期但还没被用掉的券（最近刚过期的排最前）。过期券**自动归到「已过期」**，用掉的**自动归到「已使用」**，都不混在前两档里 —— 分类在 `applyCouponView` 里按 `expired` / `spent` 过滤，排序比较函数只管档内顺序。后两颗按钮靠右（`margin-left:auto` 放在「已使用」上，「已过期」紧挨着它），前两档的券整行不暗，后两档的券**整行变暗色**（`opacity` 压暗 + 面额从粉改成灰）。点排序按钮**一次云调用都不发**。
- **券列表刻意不缓存**：券刚兑换、刚过期都要立刻看到（和注意事项图列表一个道理）。打开弹窗现拉一次（`coupons{action:'list'}`），兑换成功后**就地插入本地列表**，省掉一次重拉（一次兑换从 2 次调用降到 1 次）。
- **角标数字只读 storage 缓存**（`coupon_count`），和化妆品到期角标一个路子 —— 不为这个数字发云调用；数字在打开弹窗、兑换成功时更新。
- **后台只列「还没发出去」的券**：已被兑换的券**直接从后台消失** —— 它已经在顾客手里，再显示、再让化妆师去删，都是在动顾客的东西。所以 `adminCoupons{action:'list'}` 只返回 `redeemed === false` 的券（单字段查 + 内存排序，不建复合索引），页面顶上的「待领取 N 张」数的就是这些。**删除也只对未兑换的券开放**：`delete` 先原子地「停用」它（`where({_id, redeemed:false}).update({active:false})` —— 读和写之间被顾客领走就更新不到，于是走不到真正的删除），已被兑换的券一律拒删（`code:'REDEEMED'`）。
- **券文档的字段是分批加的，老券文档上可能缺字段**：`redeemed` / `spent` 是后来才加的，第一版生成的券文档上只有 `usedBy`（那时「是否已兑换」是拿 `usedBy` 推出来的）。三条纪律：① **判断归属、是否已兑换一律以 `usedBy` 为准**，不看 `redeemed` —— 老券上没有那个字段，看它会把「她的券」判成「别人的券」；② **任何 `where({redeemed:false})` / `where({spent:false})` 的原子占用之前，先把缺失的字段补齐** —— 缺字段的文档永远匹配不上，会被误报成「已被使用」；③ **后台列表不要用 `where({redeemed:false})` 查** —— 老券会被整批查丢（她的券凭空消失），改成扫一遍 + 内存过滤。
- **文案参与翻译**（`i18n.js` 的 `coupon.*`，zh/en 都要有，en 缺词会静默回退中文）；**后台那一侧保持中文**（和化妆品 / 注意事项管理一致）。
- **后台页** `pages/adminCoupons`：顶部「待领取 N 张」概览（列表里每张都是还没发出去的券）、默认到期日 = 今天 + 一年（可改，或切「长期有效」）、生成后高亮新券码 + 一键复制、列表每行「复制 / 删除」、删除要先弹窗确认（确认文案写的是「这串码作废了，顾客再也兑换不了」）。页面开了下拉刷新 —— 顾客领走一张之后下拉一下，列表就少一张。
- **部署**：两个新云函数都要「上传并部署：云端安装依赖」（`package.json` 里 `sax` 必须钉 `1.8.1`，见「云函数依赖冻结」一节）。`coupons` 集合由后台第一次生成券时隐式创建；万一环境关了自动创建，函数会把 `-502005` 翻译成「去控制台新建集合 coupons」。

### 优惠券在预约里抵扣（券 → 订单）

顾客在预约弹窗里选一张券，本单立刻显示 **原价 / 抵扣 / 实付**（例：168 元的妆造 + 10 元券 → 抵扣 10、实付 158），并把券码交给服务端，**抵扣金额由服务端算**（客户端算的只用来在下单前给她看）。

- **抵扣封顶在原价**：200 元的券用在 168 元的妆造上只抵 168，实付 0，绝不出现负数价格。客户端（`computePrice`）和云端（`claimCoupon`）是同一套规则。
- **服务端是权威**：`createBooking` 收 `couponCode`，校验 ①券存在 ②`active` ③**是她的券**（`redeemed === true` 且 `usedBy === openid`）④没过期 ⑤没被用掉（`spent !== true`），然后**原子占用**（`where({_id, spent:false}).update()`）—— 同一张券不能被两单同时用掉。任一条不满足就带一句人话报错（不是你的 / 已过期 / 已被使用 / 不存在）。
- **占用与回滚**：券先占用、再占用时段、最后写预约。**写预约失败 → 券和时段占用一起回滚**；时段没抢到 → 券也还回去。回滚靠 `spentToken`（随机串）精确定位，不会撤掉别人的占用。券上还记 `spentBooking`（用在哪一单）。
- **单没做成，券要还给她**：顾客取消（`cancelBooking`）、化妆师拒绝（`adminUpdateBooking` 的 reject）、定时自动拒绝（`sweepOverdue`）三条路都会把券 `spent` 置回 false（条件 `where({_id, spent:true})`）。「标记完成」是服务做过了，券照常消耗、不还。
- **用掉的券进「已使用」那一档**（客户端按 `spent` 分桶），历史留在那一单的抵扣明细上。个人中心的「N 张」角标只数**还能用**的券（用掉的、过期的不算），下单成功后自动减一。
- **预约弹窗里能选的券** = 她领了、没过期、没被用掉的，面额大的排前面；一张都没有时整行不显示（不给她一个空 picker）。**每次打开预约弹窗现拉一次券列表**，不缓存 —— 券刚过期、刚被用掉都要立刻看到（一次预约多一次云调用，额度撑得住）。
- **卡片上的显示**：顾客端与后台都显示 **实付**（`finalPrice`），并在下一行补「原价 ¥168 · 优惠券抵扣 ¥10」，让「实付是怎么来的」看得见；化妆师照着实付收钱。

### 评价送券（首次评价 → 送一张券）

顾客**第一次**评价某一单时，如果「评价送券」功能开着，就送她一张**统一面额**的券（所有人一样，不搞抽奖）。开关、面额、有效期都在化妆师后台的「优惠券管理」页里设。

- **策略存在 `couponPolicy` 集合的一篇文档**（`_id='review_reward'`）：`enabled`（开关）、`amount`（统一面额，元）、`days`（有效期天数）、`history`（**每次开关都记一笔** `{date, on}`）、`updateTime`。读写走 `adminCoupons{action:'getPolicy'|'savePolicy'}`。**只有开关状态变了才往 history 里记一笔** —— 只改面额不该污染开关历史。
- **两个时间条件都要满足**才送：① **评价那一刻**功能是开着的（她后来关了 → 就不送了）；② **这一单化妆（服务）那天**功能也是开着的 —— 靠 `history` 回看：取服务日期当天（含）之前的最后一次开关记录。
  例：1月1日功能关着、有人化妆；1月5日功能打开、她才来评价 → **不送**（服务那天是关的）。
  　　1月5日功能开着、有人化妆；1月10日功能关了、她才来评价 → **也不送**（评价时是关的）。
  日期是 'YYYY-MM-DD' 字符串，字典序即时间序，直接比字符串（和 `utils/expiry.js` 同一套口径）。
- **只送首次**：跟「评价通知只发一次」是同一个判断（`submitReview` 里的 `prev` 为空 = 这一单此前没有评价）。改评价不送。
- **券直接到她名下**：`redeemed: true` + `usedBy: openid`，顾客不用输券码，打开「我的优惠券」就能看到并用。券上带 `source:'review'` 标记来源，后台列表据此统计「已送出 N 张」（奖励券不占「待领取」列表 —— 它已经在顾客手里了）。
- **送券永远不抛**：`grantReviewCoupon` 内部自己 try/catch —— 评价已经落库了，送券失败不能把一条成功的评价报成「保存失败」（和订阅消息「永不抛」同一个道理）。失败就当没送成，不影响评价本身。
- **顾客端**：评价成功后弹出「送你一张 X 元优惠券，券码 …」，并把个人中心的「N 张」角标 +1。

### 注意事项图（可多张、可自维护）

图放在云存储 `notice/` 目录，**记录存在数据库集合 `noticeImages`**（`lang` + `fileID` + `sort`），化妆师自己在后台的「注意事项管理」页上传 / 替换 / 删除 / 排序，每种语言最多 5 张。顾客端云函数 `getNoticeImage` 用 admin SDK 把 fileID 换成 https 临时链接下发（桶保持「仅创建者可读写」，`cloud://` 直链顾客端会一片空白 —— 同素颜照那个坑）。**顾客端有两个入口，共用 `pages/index` 的一个弹窗**：

| 入口 | 触发 | 标题 |
|---|---|---|
| 刚预约成功 | `doCreateBooking` → `openNotice(true)` | 预约成功 |
| 预约卡片上的「注意事项」按钮 | `showNoticeTips()` → `openNotice(false)` | 化妆注意事项 |

- 第二个入口是补救用的：预约完那一下顾客没长按保存，之后就找不到了。「注意事项」按钮放在卡片上 **「详细信息」左边**，和「详细信息」「取消预约」同一行（只在 pending/confirmed 的卡片上出现 —— 注意事项是「去之前看」的东西，已完成的单没有意义）。
- 标题用 `data.noticeSuccess` 这一个布尔量切换，**不要**为两个入口各弹一个弹窗，也不要把标题写死在 WXML 里。
- 弹窗是四态：`noticeLoading`（转圈）/ `noticeImages`（正常，**数组**）/ `noticeError`（换链接失败 → 包内备用图 + 「重新加载」按钮）/ `noticeEmpty`（化妆师把这一组清空了，一张都没有）。⚠️ 四态共用一条 `wx:if / wx:elif / wx:elif / wx:else` 链，多一个分支就得同步改这条链。
- **多张时用 `<swiper>`**（`current="{{noticeIndex}}"`，`bindchange` 回写页码），底下给出「第几张 / 共几张」和「左右滑动查看更多」。图用 `mode="aspectFit"` —— 竖图不顶出弹窗、横图也不裁掉内容。**不要**把 swiper 塞进 `scroll-view`：横向滑动手势会和纵向滚动打架。
- swiper 高度**必须跟着屏幕走**（`.notice-swiper` 用 `52vh`，别写死 rpx）：写死高度在小屏上会把下面的「第几张 / 共几张」和「我知道了」顶出屏幕 —— 顾客只看到第一张、还看不到「可以滑动」的提示，**看起来就像「只有一张」**。同理，页码和提示必须在同一屏里，顾客才知道能左右滑。
- **只有刚从服务端取回来的链接可以塞给 `<image>`**。列表**不缓存**（见「调用次数」一节）：化妆师随时会换图，本地缓存里的旧列表会让顾客看到的张数整个是错的。取链接期间只转圈，**不要**先渲染上一份再换成新的。
- ⚠️ **绝对不要回退到 `this.data.noticeImages`**。页面实例在后台活过 2 小时后，data 里那份早已过期，回退过去就是拿失效链接渲染 —— 线上踩过：顾客点「注意事项」出来一张白图，报 `Failed to load image ... net::OK`（COS 对过期签名返回 XML 错误页，不是图片）。取不到就**留空 + 转圈**，等新链接。
- `<image binderror>` 是自愈入口：`onNoticeImageError()` 自动换一批新链接重试**一次**；再失败就把那一张从数组里剔掉（其余照常能看，剔到最后一张就转成 `noticeEmpty`），绝不自动重试成死循环。
- 长按保存靠 `<image show-menu-by-longpress>`，**只有 https 临时链接生效**，包内备用图 `/images/notice.jpg`（1080×1440，能看）长按不出菜单 —— 所以备用图只是「网络挂了也让她看得到」，不是终态。
- 换语言时 `applyLang()` 要把 `noticeImages` 清空：data 里那些链接指向的是**上一语言**的图，不清会先闪一张中文图。

**中英文是两组独立的图。** 顾客按自己的界面语言取对应那组，该组一张都没有时回退中文那组（英文版还没上传时的老行为）。后台管理页顶部有「中文 / English」切换。

**旧图迁移**：`getNoticeImage` 里那份硬编码 fileID（`notice/notice.jpg`）只在「集合从未被管理过」时兜底。化妆师第一次打开「注意事项管理」页时，`adminNoticeImages{action:'list'}` 会把它迁进数据库（连同 `_id='meta'` 标记一起写），此后她就能像管理别的图片一样删掉 / 替换它，`getNoticeImage` 也不再回退旧图。迁移来的那张在删除时**不删云存储文件**（它可能被别处引用）。

**云函数 `adminNoticeImages`**（`verifyAdmin()` 按约定抄一份）管所有后台动作：

| `event.action` | 入参 | 行为 |
|---|---|---|
| `'list'` | — | 返回两种语言的图片（各带临时链接）；集合为空时先迁移旧图 |
| `'add'` | `lang`, `fileID` | 新增一张；超过 5 张直接拒绝；fileID 必须匹配 `cloud://….jpg/png/webp/heic` |
| `'delete'` | `id` | 删记录 + 删云存储文件（迁移来的旧图除外） |
| `'move'` | `id`, `dir` | 上移 / 下移（交换相邻两张的 `sort`） |

客户端一律**就地打补丁**，不重拉整表：新增的追加到本地列表末尾，删除的直接从本地列表里剔掉，移动则是把两张的 `sort` 互换（与服务端同一套规则）。

### 调用次数：缓存与本地打补丁

免费额度每月 20 万次，不是随便花的。原则：**能本地改就别重拉，能并行就别串行；只有低风险数据才进缓存。**

**不缓存实时状态。** `bookings` / `timeSlots` 一律每次现拉 —— 刚放开的时段、刚确认的预约必须立刻看到，缓存会让化妆师对着过期的界面做决定。已有的节流口子在 `pages/index`（`LOAD_TTL` 60s，仅覆盖切 tab 往返）。

**只缓存一样东西**，在 `storage` 里，TTL 到期或写操作发生时自动失效：

- **妆造库** → `miniprogram/utils/styleCache.js`（TTL 5 分钟）。`scheduleGrid` 和 `pages/adminStyles` 共用一份，不再各拉一次。妆容管理页每次增删都经 `applyLocalStyles` → `saveStyles` 把新列表写回缓存（连时间戳一起刷新），所以「刚改完就返回时段管理」拿到的必然是最新的一份 —— 这就是 `scheduleGrid.reload()` 不需要 `withStyles` 参数的原因。手动下拉刷新传 `{maxAgeMs: 0}` 绕过缓存。缓存**只存妆造列表，不存令牌**，也不绕过服务端的 `UNAUTHORIZED`。

**注意事项图列表刻意不缓存。** 它以前是固定的一张图，缓存 90 分钟省一次云调用；现在图由化妆师随时可换，缓存里的旧数组会让顾客看到的「几张」整个是错的 —— 本地缓存根本不知道云端已经变了。要「看到的张数」永远对，就得每次现取；这个弹窗一天开不了几次，一次云调用换一份准确列表，额度完全撑得住。**同理，本地缓存里存着旧链接时不要先渲染旧的再换成新的**：顾客会以为「就是这一张」，比慢半秒更难解释 —— 所以取链接期间只转圈。

**改完就地打补丁，不要重拉整表。** 三个云函数会把刚写进去的那一条回传，客户端据此更新本地对象：

| 操作 | 云函数回传 | 客户端 |
|---|---|---|
| 确认/拒绝/标记完成 | `adminUpdateBooking` → `status` | `adminPanel.patchBookingStatus()` |
| 开关时段 / 保存妆造 | `adminSetTimeSlot` → `date`/`slot`/`slotState` | `scheduleGrid.patchCell()` |
| 妆造增删改 | `adminStyles` → `style`（含 `_id`） | `adminStyles.applyLocalStyles()` |
| 改时段起止时间 | `adminSlotTimes` → `slotTimes` | `scheduleGrid.patchCellTime()` / 时间管理页重建 `rows` |
| 写顾客评价 | `submitReview` → `review` | `pages/index` 就地改 `myBookings` 那一条 |
| 注意事项图片增删 / 排序 | `adminNoticeImages` → `image`（含 `id`） | `pages/adminNotices` 就地改本地 `all` 列表 |
| 生成优惠券 / 兑换优惠券 | `adminCoupons` → `coupon` / `coupons` → `coupon` | `pages/adminCoupons` 就地插入列表 / `pages/profile` 就地插入 `couponRaw` |

**顾客评价也不额外花云函数调用**：评价挂在预约文档上，`listWeekSchedule` / `adminGetBookings` 返回整条预约文档时 `review` 就跟着回来了。

**时段起止时间的配置不额外花云函数调用**：它跟着 `listWeekSchedule`（顾客端）和 `adminListSlots`（后台）一起回来。只有打开「时间管理」页时多一次 `adminSlotTimes{action:'get'}`，以及真正改时间时的 `set` / `setDate`。云函数内部的配置文档读不占额度。

云函数**不返回 `sort`**：`add` 用「当前条数」当 sort、`update` 压根不碰它，两种都得由客户端从本地列表推算（新增排末尾、修改保持原位）。所有客户端改动都写了兜底：响应里没有对应字段（部署的还是旧版云函数）就退回原来的全量拉取，行为和以前完全一样。

`adminSetTimeSlot` 的 `slotState` 同时充当**新版本检测** —— 旧版函数会静默丢掉 `styles` 且不回传该字段，`saveStyles` 见到它缺失就弹窗提示重新部署。

**别把 `booking` 从 `pages/index` 的 `myBookings` 里裁掉** —— 首页「我的预约」历史列表真的要渲染它，`listWeekSchedule` 一次返回已经合并了两次调用。

**资料节流时间戳放在 storage 而不是页面实例字段**（`utils/profileInfo.js` 的 `fetchedAt/markFetched/clearFetched`）：首页和个人中心是两个 tab，实例字段互相看不见，共用一个才能真正只拉一次。任何写入资料的地方都要 `clearFetched()`。

**`pages/index` 的 `onSaveInfo` 会跳过空写**：confirm（预约）路径下，若表单与 `user_info` 缓存逐字段相同（`sameForm`），就不发 `userProfile saveInfo` 直接下单。老顾客复购时这是纯浪费的一次写入。**view（「详细信息」）路径必须照常写库**，否则她改了资料看不到效果。本地缓存万一已经过期，`createBooking` 会返回 `PROFILE_INCOMPLETE` 并回显缺项，不会漏。

**`refresh()` 里令牌确认之后的两个请求要并发** —— 预约列表和课程表互不依赖，串行只是白等一个完整往返（`Promise.all`）。但 `ensureSession` 必须在前面，因为它决定后面还发不发。

### 订阅消息 (subscribe message)

一次性订阅，五条链路：化妆师确认/拒绝 → 顾客，新预约 → 化妆师，顾客取消 → 化妆师，标记完成 → 顾客（提醒评价），顾客评价 → 化妆师。**长期订阅不可用**（仅公共服务类目开放），所以授权必须散落在真实手势上。

| 收件人 | 触发 | 模板 |
|---|---|---|
| 顾客 | `adminUpdateBooking` 的 `confirmed`/`rejected` | 化妆师通过／拒绝（`date2` 预约时间 / `thing3` 预约项目 / `phrase5` 预约结果 / `thing6` 温馨提示） |
| 顾客 | `adminUpdateBooking` 的 `completed` **或** `sweepOverdue` 自动结算成 `completed` | 提醒评价（`date6` 服务日期 / `thing3` 服务项目 / `thing1` 温馨提示） |
| 化妆师 | `createBooking` 成功 | 顾客预约（`thing20` 预约人 / `time2` 预约时间 / `thing7` 预约项目 / `thing9` 温馨提示） |
| 化妆师 | `cancelBooking` 成功 | 顾客取消预约（`name1` 姓名 / `time4` 原预约时间 / `thing2` 原预约项目 / `thing13` 温馨提醒） |
| 化妆师 | `submitReview` 首次评价成功 | 评价完成（`thing3` 评价项目 / `thing2` 评价内容） |

**「提醒评价」模板的 `date6` 装的是「日期 + 开始时间」** —— `fmtDateTime()` 拼成 `2026-10-30 09:30:00`（与 `date2`/`time2`/`time4` 同一写法，平台认）。`thing1` 是固定文案「化妆完成，点击评价」（9 字），**不再捎带时段** —— 时段已经在服务日期里了，重复一遍既挤占 `thing` 的 20 字上限，读者也用不上。**文案必须按 ≤20 字写死**：`clip()` 会无声地砍掉最后一个字，21 字会变成「期待评」。

> ⚠️ **不要把整段时段区间塞进 `date`/`time` 字段。** `2026-10-30 09:30-11:30`（连字符）会被判非法 → **整条消息 47003 发不出去**（不是只丢时段），顾客连卡片都收不到。平台认可的区间写法是 `YYYY-MM-DD HH:mm:ss~YYYY-MM-DD HH:mm:ss`（分隔符 `~`，两端都带完整日期时间），但那在卡片上太长且要重复一遍日期，**统一只用开始时间**。

**「评价完成」模板的 `thing2` 只吃 20 字，而评价正文最长 200 字** —— `submitReview` 里的 `clipReview()` 截成 19 字 + 一个 `…`，化妆师在通知里看到的是开头，完整内容在后台的「查看评价」里。

**前三个模板都没有单独的「时段」字段，时段是搭在预约时间里的** —— `date`/`time` 两种类型都接受 `2026-10-20 09:30:00` 这种带时分的格式（平台示例即如此），所以「预约时间」一个字段就同时表达了日期和具体时段，不必再加字段。

注意时段文档里存的是**区间**（`slotName` = `'09:30-11:30'`），连字符写法整段塞进 `date`/`time` 字段会被判非法，所以**四个模板都只取开始时间**，拼成 `YYYY-MM-DD HH:mm:00`（「提醒评价」的 `date6` 也是这个写法）。开始时间的来源：`adminUpdateBooking`、`cancelBooking` 和 `sweepOverdue` 从预约文档自带的 `booking.slotName` 切（用文档里的值而非另抄常量，化妆师改时段起止时间时 `slotName` 会被 `adminSlotTimes` 同步更新，这里自动跟着准）；`createBooking` 从下单那一刻的**有效时间段**切（配置里的值，单日覆盖优先）。缺时段时退化成纯日期，消息仍能发出去。

**授权点**（`wx.requestSubscribeMessage` 必须由用户手势触发，放进 load/onShow/网络回调会报 `can only be invoked by user TAP action`）：

- 顾客：`pages/index` 的 `onSaveInfo()` **第一行**，门控 `infoMode === 'confirm'`。一次请求**两个**模板（`TPL_CUSTOMER_RESULT` 预约结果通知 + `TPL_CUSTOMER_REVIEW` 提醒评价），一个弹窗各得 1 条额度。不在 `doCreateBooking` 里请求 —— 那里已跨过一次 `await userProfile` 的异步边界，会丢手势上下文。也不在 `submitBooking` 里 —— 那里紧接着弹信息表，顾客可能放弃预约，授权就浪费了。
- 化妆师：`adminPanel` 里独立的「开启提醒」按钮，一次请求**三个**模板（`TPL_ARTIST_NEW` / `TPL_ARTIST_CANCELLED` / `TPL_ARTIST_REVIEW`）。**不要**搭 `doAction` 的顺风车：那里刚弹过 `wx.showModal`，dismiss 动画未结束就压系统弹窗，iOS 有概率吞手势；且点「确认」问「取消通知」语义错配，用户会习惯性拒掉额度。「标记完成」的流程一个字都不动 —— 提醒顾客评价的那条消息是在**服务端**发的，不依赖化妆师当场授权。

**额度语义：1 次授权 = 1 条消息**，可累积，额度为 0 时发送返回 `43101`。各模板的额度互相独立。顾客侧精确匹配——`ACTION_MAP` 里 `confirm`/`reject` 的 `from` 都只含 `pending`，确认后再拒绝会被状态机挡掉，一次预约最多触发一次模板2；「提醒评价」则是**每下一单 +1**（下单时一次授权两个模板）。化妆师点一次「开启」三个模板各顶一条，所以按钮文案是「开启 / 再开启一次」。**多个 admin 时额度是各自独立的** —— 每台手机都要各自点过一次「开启提醒」才收得到，她没点过就只是她那个 `43101`。`notifyEnabled` 只是 UI 提示，**不是服务端状态**，服务端不查它。

**评价通知只发一次** —— `submitReview` 里 `prev` 为空（这一单此前没有评价）才发，改评价不再打扰化妆师，省额度。

**模板 ID 每个在「客户端 `notify.js`」和「发它的那一个云函数」各抄一份，不共享模块** —— `miniprogram/utils` 不在云函数文件系统里，反之亦然；共享只能靠人工复制进每个部署目录，漏复制 = 加载期崩溃。现在发消息的云函数有五个：`createBooking` / `adminUpdateBooking` / `cancelBooking` / `submitReview` / `sweepOverdue`。字段的 key（`thing20`/`time2`/`phrase5`/`date6`/…）必须与公众平台模板详情页**逐字一致**，key 错了消息静默发不出去。`thing` 上限 20 字、`phrase` 纯中文且 ≤5 字，所以「已确认」「已拒绝」都能放进 `phrase5`。`thing6` 温馨提示按结果分派两条（确认「预约已确认，请准时到店」11 字 / 拒绝「化妆师临时有事，具体原因请与化妆师联系」19 字，都未触顶）；化妆师侧的 `thing9`/`thing13` 同理是固定文案。**都不要塞 `booking.remark`**（上限 500 字会撑爆 20）。

**`sendSubscribeMessage()` 永远不抛** —— 这是「通知失败不影响预约」的**结构性保证**，不是偷懒：这几个云函数各自被一个大 try/catch 包着（`createBooking` 里那个 catch 还负责 `add()` 失败时回滚时段占用，`submitReview` 里那个 catch 包着整条评价写入），helper 一旦被换成裸的 `cloud.openapi.subscribeMessage.send(...)`，发送失败就会冒泡进那个 catch，把一条**已成功的**预约报成「服务器错误」、或把一条**已经存进库**的评价报成「保存失败」。`sweepOverdue` 里更不能抛 —— 结算逻辑失败会让下个小时的定时器把同一单再翻一次。调用方可以无脑 `await`。

化妆师 openid 由 `findArtistOpenids()` 实时查 `users.where({admin: true})` 得到，**不缓存** —— `adminLogout` 把 `admin` 置 false 后缓存副本会继续给她发消息。这个字段只在这里被服务端读取，绝不进 `userProfile` 的白名单或 `get` 响应；openid 绝不返回给客户端。

**可以有多个 admin**：多个微信号都输过密码就会有多条 `admin: true`，**她们都要收到通知** —— 所以这里返回数组、**不能 `limit(1)`**（那会随机只通知其中一个，其中一人永远收不到）。`data` 只拼一次，在 `touser` 上分叉后用 `Promise.all` 并发发；因为 `sendSubscribeMessage` 永不抛，其中一人没授权（`43101`）不影响其他人收到。`limit(100)` 只是防呆，另做了 `_openid` 去重防止脏数据导致同一人收两条。

**`MINI_STATE` 决定订阅消息卡片点开后打开哪个版本**，五个云函数各抄一份：测试期 `'trial'`（体验版，体验成员随时能打开）；**正式上线前必须改成 `'formal'` 并重新部署五个函数**，否则线上普通顾客打不开。**绝不要用 `'developer'` 给顾客测** —— 开发版只在开发者工具扫码时有效、几分钟就过期，点卡片会提示「开发版小程序已过期，请在开发者工具中重新扫码」，而这个报错与通知本身发没发出去毫无关系，极易误判成发送失败。

五个云函数目录各有一份 `config.json` 声明 `permissions.openapi: ["subscribeMessage.send"]`（`createBooking` / `adminUpdateBooking` / `cancelBooking` / `submitReview` / `sweepOverdue`）。**`config.json` 只在上传时被读取**（必须选「上传并部署：云端安装依赖」），且权限有**约 10 分钟服务端缓存** —— 改完立刻测报「无权限」是正常的，别在这段时间里 debug。

**「标记完成 → 顾客（提醒评价）」有两条触发路径，发的是同一个模板** —— 化妆师手动点「标记完成」走 `adminUpdateBooking`，定时结算把 `confirmed` 自动翻成 `completed` 走 `sweepOverdue`。两条路径**互斥**：两边都用带 `status` 条件的 CAS 改状态（`updated === 0` 说明状态已被化妆师/顾客改过，就跳过），只有改成功的那一方会发消息 —— 所以一单最多一条提醒，正好对上顾客下单时那 1 次授权。`sweepOverdue` 因此也需要 `config.json` 里的 `subscribeMessage.send` 权限。

> 定时器是**每 15 分钟**跑一次（`config.json` 里 `"config": "0 */15 * * * * *"`），所以自动完成的单，提醒最晚比时段结束晚 15 分钟到；自动拒绝的单最晚比时段开始晚 15 分钟变成「已拒绝」。已经结算成 `completed` 的老单不会被重扫，**不会补发历史提醒**。

**`pending → rejected` 的自动结算路径不发通知** —— 顾客被自动拒绝时收不到消息（`TPL_CUSTOMER_RESULT` 只在 `adminUpdateBooking` 里发）。这是刻意保留的现状：自动拒绝的语义（时段已开始、化妆师没来得及处理）要不要告诉顾客属于产品决定，改之前先确认要发什么文案。

**排障入口：云开发控制台 → 云函数 → 日志 → 搜 `subscribeMessage`。** 用户在公众平台改了模板是头号故障源（症状是通知全收不到但预约功能完全正常，且**永远不会暴露给用户**，只出现在日志里）：删模板 → `40037`；改字段名 → key 变了 → `47003`；加字段 → 没传 → `47004`（**整条发不出去**）；`code=43101` 则是额度用尽/没授权，业务正常不用改代码；`-501001` 是 config.json 权限没生效。DevTools 模拟器不弹真授权窗，控制台「云端测试」调 `subscribeMessage.send` 返回 `-501001` 是**预期的假阳性**（不带小程序云调用上下文）——端到端只能真机验证。

### 云函数依赖冻结：sax 必须钉在 1.8.1（2026-12-31 线上事故）

**症状**：客户端报 `errCode: -504002 functions execute fail | errMsg: 145 code exit unexpected`，
调用约 2 秒后失败，函数日志里**没有业务报错**。这不是业务异常 —— 业务异常都被函数里的
try/catch 捕获、以 `{success:false, message}` 返回，不会走到这个码。145 是**函数进程在
加载阶段就崩了**（`require` 阶段就死，main 根本没跑）。

**根因**（腾讯云开发官方公告 2026-12-18 11:36，<https://docs.cloudbase.net/changelog/announcement/sax-2-nodejs16-function-deploy-issue>）：

```
wx-server-sdk@2.6.3
  └─ @cloudbase/node-sdk@2.9.1  (或 tcb-admin-node: "latest")
       └─ xml2js@^0.4.19
            └─ sax@">=0.6.0"      ← 没有主版本上限！
                 └─ 2026-12-18 起解析到 sax@2.x
```

sax 2.x 声明 `engines.node >= 22`，且在**模块加载阶段**用了 Node 18+ 才有的全局
`WritableStream`。本项目运行时是 **Nodejs16.13**（见 `uploadCloudFunction.sh`）→ 云端重装依赖后
冷启动加载失败 → 退出码 145。**存量没重新装依赖的函数不受影响** —— 只有「重新部署且选了
云端安装依赖」的那次才会中招。

**三条硬规则**：

1. **每个 `cloudfunctions/*/package.json` 必须同时有** `"dependencies": { "sax": "1.8.1" }`
   **和** `"overrides": { "sax": "1.8.1" }`。直依赖是给老 npm 兜底（overrides 要 npm ≥ 8.3
   才认），overrides 防的是「传递依赖里另有一份没被覆盖的 2.x」。**新增云函数时照抄这两行，
   不要删。** 已实测：钉死后整棵依赖树 167 个包**没有一个**与 Node 16 不兼容。
2. **运行时是 Nodejs16.13，已 EOL** —— 上面那个 pin 是它现在还活着的唯一原因。想升
   Node 18/20/22 得**删函数重建**（SCF 不允许事后改 runtime）。**重建前先把控制台里的
   `ADMIN_PASSWORD` / `TOKEN_SECRET` 环境变量抄下来** —— 这两个只在控制台配，代码里是硬编码
   兜底值，丢了化妆师密码就变了。`sweepOverdue` 的定时触发器写在 `config.json` 里，
   重新部署会恢复。
3. **部署一律选「上传并部署：云端安装依赖」**。不装依赖的部署 = 线上没有 node_modules =
   同样是 145 code exit unexpected（症状一模一样，别只盯着 sax 查）。

**自查**：本地跑一次真实解析，确认 sax 落在 1.8.1（生成的 package-lock.json 看完删掉，别提交）：

```bash
cd cloudfunctions/createBooking && npm install --package-lock-only
node -e "console.log(require('./package-lock.json').packages['node_modules/sax'].version)"  # 期望 1.8.1
```

### Auth model

- **Customers**: identity is the server-side `OPENID` only, via `cloud.getWXContext()` with a fallback to the `context` arg of `exports.main`. It is never accepted from `event`. Ownership is enforced server-side (`booking._openid !== openid`). The shared helper is copy-pasted into each function rather than shared — keep that convention.
- **Admin**: `adminLogin` checks a password and issues a 7-day HMAC-SHA256 token (`base64({exp}).sig`). The password (`ADMIN_PASSWORD`) and secret (`TOKEN_SECRET`) live in `process.env` with hardcoded fallbacks. Every `admin*` function carries a duplicated `verifyAdmin()` block; all admin calls pass `token` from `wx.getStorageSync('admin_token')`.
- **Known admin weaknesses (accepted, not yet fixed)**: the token payload carries **no identity** — it is `{exp}` only, so it is a bearer token (steal it and you have admin for up to 7 days) and there is no attribution between artists. Password changes don't revoke already-issued tokens. Fixing this means putting the openid in the payload and having `verifyAdmin` cross-check `users[openid].admin === true`. The `users.admin` flag added for passwordless entry does **not** close this on its own — it is a UX/identity-memory feature, not an auth-bound one.

## Commands

No build, lint, or test tooling exists in this repo.

Deploy all cloud functions (needs `npm i -g @cloudbase/cli`):
```bash
./uploadCloudFunction.sh cloudfunctions <envId>   # envId must match miniprogram/app.js
```

Deploy one function during development (right-click the function dir in DevTools → 上传并部署：云端安装依赖).

Run/preview: open the directory in WeChat DevTools (`project.config.json`, appid `wx66cb29bc53a16600`). The DevTools must be logged into a WeChat account or every function returns `NO_OPENID`. Use the `whoami` function to diagnose openid/context problems.

After changing `miniprogram/app.js` env or any cloud function, redeploy the functions before testing — stale deployments are the usual cause of "worked locally, fails in DevTools".

**部署后先验冷启动**：改过任何云函数的 `package.json`（尤其依赖）之后，第一次调用要确认
不是 `145 code exit unexpected` —— 那是加载期崩溃，main 根本没跑，再点多少次都是同一个错。
看「云开发控制台 → 云函数 → 日志」，有业务日志说明活过来了。

**部署顺序**：先发依赖改动的函数（`createBooking` 等），再发调用它们的函数 —— 本项目都是
客户端直调云函数，没有函数套函数，所以顺序其实无所谓，但**依赖改动的要第一个部署**，
否则旧函数还在崩的时候看不出来。
