# EjyBookSource

Legado (阅读 3.0) 书源仓库。

## 书源列表

| 名称 | 文件 | Raw 订阅链接 |
| --- | --- | --- |
| 书海阁 (`book.washai.net`) | `shuhaige.json` | https://raw.githubusercontent.com/QyQj/EjyBookSource/main/shuhaige.json |

## 书海阁（book.washai.net）

正文不在章节 HTML 里，而是页面加载后由 JS 调用 `/book/queryReadPage` 接口拿 JSON。

2026-12-14 站点升级了请求校验，现在取正文需要三层条件，书源都已用纯 JS 规则实现
（不依赖 WebCrypto / Java 类，Android Legado 和 iOS 源阅都能跑）：

1. **令牌** `novel_browser_token`（`v2.*`，10 分钟）：访问任意 HTML 页面下发/续期；
   请求要带同名 Cookie、`X-Browser-Token` 头、`X-Requested-With: XMLHttpRequest` 和本站 `Referer`
2. **浏览器证明（browser proof）**：
   - 书源首次运行时生成设备密钥（ECDSA P-256）和 `requestSecret`，存在书源变量里（cookie 兜底）
   - `POST /browser/proof/register` 登记公钥 → `GET /browser/proof/challenge` 取 challenge（顺带校准服务器时间）
     → `POST /browser/proof/verify` 提交 `ECDSA(challenge + "." + environment)` 签名，拿到 `novel_front_proof`（30 分钟）
3. **逐请求 HMAC 签名**：每个 `/book/*` 请求带
   `X-Browser-Proof-Time` / `X-Browser-Proof-Nonce` / `X-Browser-Proof-Signature`
   （`HMAC-SHA256(requestSecret, "GET\n路径?查询\ntimestamp\nnonce")`，Base64URL）

证明失效时正文规则会自动重做证明并重试；令牌过期会先访问首页续期再重试。

### 滑块安全验证

站点在风险较高时会要求完成滑块验证（`captchaRequired`，接口返回 `captchaUrl: /browser/captcha/slide`）。
脚本没法自动拖滑块，遇到时会：

- 先尝试隐藏 WebView 渲染章节页（页面自己的 JS 会跑证明）
- 仍不行就弹出浏览器页面，用户拖动滑块完成验证后返回，书源直接从 DOM 取正文

### 登录

书源菜单 →「登录」是一个表单：邮箱/用户名 + 密码 + 记住登录。

站点现在**密码登录前必须先过滑块验证**，所以点「登录」提交后会收到 `captchaRequired`，
书源会自动打开「网页登录」页：在页面里完成滑块验证并登录，返回后书源会读取
`Authorization` cookie 并保存为登录请求头，之后每个请求都会带 `Authorization: <JWT>`。

- 表单里的「网页登录」按钮也可以直接打开站点登录页
- 登录/退出都有 `【书海阁】` 前缀的长提示；登录成功会再查一次 `/user/userinfo` 确认昵称
- 表单里自带「登录」按钮：客户端底部确认按钮不传表单值时就点它
- 「诊断」按钮会打出脚本实际拿到的字段名和值（密码打码）以及 token / 阅读凭证状态
- 详情页简介末尾会显示 `✅ 已登录` / `⚠️ 未登录`，一眼确认凭证状态
- 「记住登录」是自标签按钮：标题 `☑ 记住登录` / `☐ 记住登录` 随状态变化
- 所有按钮带 `style.layout_flexBasisPercent=0.4`，渲染成带按压反馈的按钮

### 阅读记录

站点章节页打开时会 `POST /user/addReadHistory {bookId, preContentId}`（`preContentId` 是上一章 id，
和网页端一致）。书源在从接口拿到正文后跟着上报一次，前提是已登录；未登录不报。
这样账号里的「阅读历史」就会随阅读更新。

### 注意

- 令牌 10 分钟过期：章节 HTML 页请求会顺带续期，正文规则里也有自愈重试
- 浏览器证明 30 分钟过期：正文规则收到 `browserProofRequired` 会自动重新证明
- 限速约 1 次/秒，连续快速翻页可能 `429`
- 滑块验证可能需要用户手动过一次；过完后 30 分钟内一般不再要求
- `cf_clearance` / `novel_browser_device` 等 cookie 都靠 CookieJar 保存，不要关闭 `enabledCookieJar`
- 登录凭证过期后重新走一次网页登录即可
