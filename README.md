# EjyBookSource

Legado (阅读 3.0) 书源仓库。

## 书源列表

| 名称 | 文件 | Raw 订阅链接 |
| --- | --- | --- |
| 00小说网 (`23.224.90.121`) | `00shuge.json` | https://raw.githubusercontent.com/QyQj/EjyBookSource/main/00shuge.json |
| 书海阁 (`book.washai.net`) | `shuhaige.json` | https://raw.githubusercontent.com/QyQj/EjyBookSource/main/shuhaige.json |

## 书海阁（book.washai.net）

正文不在章节 HTML 里，而是页面加载后由 JS 调 `/book/queryReadPage` 拿 JSON；
书源用 `@js:` 规则自动取令牌、调接口、取 `contentHtml`。

### 登录（真实账号）

书源菜单 →「登录」是一个表单：邮箱/用户名 + 密码 + 记住登录。

- `POST /user/login`（`username`/`password`/`remember`）→ 返回 JWT
- 登录态写到 cookie `Authorization` 和 `FrontLogin`，同时写进登录请求头，
  之后每个请求都会带 `Authorization: <JWT>`
- 站点自带用户接口就是用这个请求头鉴权的（`/user/mergeReadHistory` 等）
- 表单里的「网页登录」按钮可以打开站点自己的登录页（也能顺手过 Cloudflare 验证）
- 登录/退出都有 `【书海阁】` 前缀的长提示；登录成功会再查一次 `/user/userinfo` 确认昵称
- 表单里自带「登录」按钮：客户端底部确认按钮不传表单值时就点它
- 「诊断」按钮会打出脚本实际拿到的字段名和值（密码打码），用来排查读不到输入框的问题
- 详情页简介末尾会显示 `✅ 已登录` / `⚠️ 未登录`，一眼确认凭证状态
- 「记住登录」是自标签按钮：标题 `☑ 记住登录` / `☐ 记住登录` 随状态变化；
  状态存在书源变量/cookie 里（表单 API 不可用时也能记住）
- 所有按钮带 `style.layout_flexBasisPercent=0.4`，渲染成带按压反馈的按钮（一行 2~3 个），
  不加这个样式会变成整行列表项，看不出点击

### Cloudflare

站点在 2026-12 初短暂开过整站挑战，之后恢复成部分导航请求挑战。书源自带三层降级：

1. 直接调接口（最快，一次请求）
2. 隐藏 WebView 渲染章节页，从 DOM 里抠正文
3. 弹出浏览器让用户过验证，完成后直接从 DOM 取正文（`startBrowserAwait(..., false)`）

> `startBrowserAwait` 第三个参数必须传 `false`，否则 Legado 会用 OkHttp 重取一次，
> 被 CF 挡住时拿回来的还是挑战页——这就是「登录页点了验证却没用」的原因。

### 阅读记录

站点章节页打开时会 `POST /user/addReadHistory {bookId, preContentId}`（`preContentId` 是上一章 id，
和网页端一致）。书源在拿到正文后跟着上报一次，前提是已登录；未登录不报。
这样账号里的「阅读历史」就会随阅读更新。

### 注意

- `cf_clearance` 绑 IP + UA：书源 `header` 的 UA 就是 WebView 的 UA，别中途改
- 限速约 1 次/秒，连续快速翻页可能 `429`
- 登录凭证过期后重新走一次表单登录即可

