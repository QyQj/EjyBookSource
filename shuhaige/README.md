# 书海阁（book.washai.net）Legado 书源

- 文件：`shuhaige.json`
- Raw 订阅链接：https://raw.githubusercontent.com/QyQj/EjyBookSource/main/shuhaige/shuhaige.json

Legado 3.0 书源。正文不在章节 HTML 里，而是页面加载后由 JS 调用 `/book/queryReadPage` 接口拿 JSON。
书源用 `@js:` 规则**模拟浏览器脚本**完成「取令牌 → 浏览器证明 → 签名 → 调接口 → 取 `contentHtml`」，
密码学部分为纯 ES5 实现，Android Legado（Rhino）和 iOS 源阅都能跑。

> 2026-12-14 站点升级：令牌升级为 `v2`（10 分钟），并新增 **browser proof**（设备密钥 + ECDSA 挑战）
> 与**逐请求 HMAC 签名**；登录前和风险较高时还要求**滑块安全验证**。旧版「四条件直接调接口」已全部 403。
>
> 2026-12-18 再次升级：正文接口新增**阅读会话** `X-Read-Session`（来自章节页 bootstrap 的 `readSession`）
> 与**阅读心跳**（`/user/activity/pulse`）。缺会话返回 `readSessionRequired`，心跳过期返回 `readHeartbeatRequired`。

## 站点接口与协议事实（2026-12-21 逆向结果）

| 项 | 值 |
| --- | --- |
| 正文接口 | `GET /book/queryReadPage?bookId=&bookIndexId=&contentFormat=html` |
| 正文位置 | `data.contentHtml`（`<p>` 段落）；`contentFormat=text` 时是 `data.content` |
| 目录 | HTML 目录页 `/book/indexList-{id}.html`，100 章/页，`link[rel=next]` 翻页 |
| 令牌 | 任意 HTML 页面响应 `Set-Cookie: novel_browser_token=v2.<ts>.<nonce>.<sig>`，`Max-Age=600`（10 分钟） |
| 设备 cookie | `novel_browser_device`（HttpOnly，180 天）、`novel_presence_device_id`（1 年） |
| 接口必带（基础） | `Cookie: novel_browser_token=…` + `X-Browser-Token: …`（同值）+ `X-Requested-With: XMLHttpRequest` + 本站 `Referer` |
| 接口必带（证明） | `novel_front_proof` cookie + `X-Browser-Proof-Time` / `X-Browser-Proof-Nonce` / `X-Browser-Proof-Signature` |
| 接口必带（阅读会话） | `X-Read-Session: <readSession>`（章节页 `<script id="readPageBootstrap">` JSON 里的 `readSession`，`v1.<ts>.<hex>.<bookId>.<sig>`） |
| 缺 token | `403 {"code":403,"msg":"请求无效"}` |
| 缺/错证明签名 | `403 {"browserProofRequired":true,"code":403,"msg":"需要浏览器验证"}` |
| 缺/旧阅读会话 | `403 {"code":403,"msg":"页面阅读会话已失效，请刷新页面","readSessionRequired":true}` |
| 需要阅读心跳 | `403 {"code":403,"msg":"需要继续阅读","readHeartbeatRequired":true}` |
| 需要滑块 | `403 {"captchaRequired":true,"captchaUrl":"/browser/captcha/slide",...}`（`purpose` 可能是 `login`） |
| 阅读授权 | 章节 HTML 页 / 接口成功时下发 `novel_read_grant`（HttpOnly，15 分钟） |
| 搜索 / 发现 / 详情 / 目录 | 普通服务端渲染 HTML，CSS 规则直接取，不需要证明/会话 |

### 令牌（`novel_browser_token` v2）

- 格式 `v2.<过期时间戳>.<nonce>.<签名>`，`Max-Age=600`（10 分钟）
- 任意 HTML 页面（首页、详情、目录、章节页）请求都会 `Set-Cookie` 下发/续期
- 接口要求 Cookie 与 `X-Browser-Token` 头同值，外加 `X-Requested-With: XMLHttpRequest` 和本站 `Referer`

### 浏览器证明（browser proof，`front_guard.js` / `front_request.js`）

1. 生成 ECDSA P-256 密钥对 + 32 字节随机 `requestSecret`（base64url）
2. `POST /browser/proof/register` body `{publicKey:{kty:"EC",crv:"P-256",x,y}, requestSecret}`
   —— 绑定到当前 `novel_browser_device`，同一设备重复登记会覆盖公钥
3. `GET /browser/proof/challenge` → `{challenge, serverTime}`（`serverTime` 用于校准本机时钟偏差）
4. `POST /browser/proof/verify` body `{challenge, environment, signature}`
   - `environment` = `base64url(JSON.stringify(浏览器环境指纹))`（UA、屏幕、时区、webgl、canvas、媒体/CSS 能力等）
   - `signature` = `base64url(ECDSA-P256-SHA256(challenge + "." + environment))`，WebCrypto 的 raw `r||s`（IEEE P1363）
   - 成功响应 `Set-Cookie: novel_front_proof=v1.…; Max-Age=1800`（30 分钟）
   - 环境字段缺失/明显异常（例如 `webgl:null`）会直接触发 `captchaRequired`
5. 之后每个 `/book/*` 请求带：
   - `X-Browser-Proof-Time`：Unix 秒（须贴近服务端时间，偏差过大会被判 `browserProofRequired`）
   - `X-Browser-Proof-Nonce`：`base64url(18 字节随机)`
   - `X-Browser-Proof-Signature`：`base64url(HMAC-SHA256(requestSecretBytes, METHOD + "\n" + pathWithQuery + "\n" + time + "\n" + nonce))`
   - 路径必须是**含查询串**的完整 path（如 `/book/queryReadPage?bookId=…&bookIndexId=…&contentFormat=html`）
6. 证明 cookie 过期/缺失 → 接口返回 `browserProofRequired`；重新 `register → challenge → verify` 即可（复用原密钥）

### 滑块安全验证（`/browser/captcha/slide`）

- `GET /browser/captcha/slide`（带 `X-Browser-Token` + `X-Requested-With`）→ `{id, masterImage, tileImage, imageWidth, imageHeight, tileWidth, tileHeight, tileY}`
- `POST /browser/captcha/slide/verify` JSON `{id, x, y, durationMs, bookId, purpose, points}` → `code==200` 即通过
- 通过后重试 `/browser/proof/verify`（或登录请求）
- **风控标记是绑在 `novel_browser_device` cookie 上的**：实测同设备重新 proof / 换密钥都不解除，换一个新设备 cookie 才会恢复
- 书源不自动解滑块：`captchaRequired` 时降级到隐藏 WebView / 弹出浏览器。弹出页面（WebView）里通常已有新的设备 cookie
  和页面自己的证明，所以**往往不需要拖滑块、页面直接就能读**；用户返回后 WebView 的 cookie 会同步回 CookieStore，
  书源会用同步后的 cookie 再调一次接口拿干净的 `contentHtml`（见第 3 节）
- 源阅等客户端可能**不回传 WebView cookie**：此时返回后仍是风控，书源会清掉本地 `novel_browser_device` /
  `novel_front_proof` cookie，访问首页拿新设备，再用原密钥重新证明并重试（真站验证可恢复正文）。
  这是“弹出页面已经完成验证/可以直接读”之后的凭证对齐，不是跳过验证

### 阅读会话（readSession）与阅读心跳（`/user/activity/pulse`）

- 章节 HTML 页的 `<script type="application/json" id="readPageBootstrap">` 里带 `readSession`：
  `v1.<签发时间戳>.<32位hex>.<bookId>.<签名>`，与书绑定；**每次打开章节页都会签发新的**
- 调 `/book/queryReadPage` 时必须带 `X-Read-Session: <readSession>`，否则 `403 readSessionRequired`
- 使用旧会话（已经打开过更新的章节页、却拿旧 `readSession` 调接口）会被直接判 `captchaRequired`，
  所以**永远用最近一次章节页里的 `readSession`**
- 站点用 `reading_tracker.js` 每 ~90 秒向 `POST /user/activity/pulse` 上报阅读时长（JSON，带 `X-Browser-Token` +
  `X-Requested-With`，不走 `/book/*` 所以不需要证明签名）。接口返回 `readHeartbeatRequired` 时，
  页面会先 flush 一次心跳（`eventType: "active"`）再重试接口
- 关键坑：**章节页请求不能带 `X-Requested-With: XMLHttpRequest`**——站点把它当 XHR，bootstrap 里就不下发
  `readSession`（表现为页面有 `readPageBootstrap` 但没有 `readSession` 字段）。所以全局 `header` 不要放这个头，
  只在接口/证明/心跳这些真正的 XHR 里加
- 风控：短时间内连续读多章（例如几秒内 2~4 章）会直接触发 `captchaRequired`，正常阅读速度不会

### 失败响应与自愈

| 响应 | 含义 | 书源动作 |
| --- | --- | --- |
| `code==200 && data` | 成功 | 返回 `contentHtml` |
| `browserProofRequired` | 证明缺失/过期/签名错/时间偏 | 自动 `register → challenge → verify` 后重试（复用密钥） |
| `readSessionRequired` | 阅读会话缺失/过期/被新页面顶掉 | 重新抓章节页取新 `readSession` 后重试一次 |
| `readHeartbeatRequired` | 需要阅读心跳 | `POST /user/activity/pulse` 补报一次后重试（`start` → `active`，seq 递增） |
| `{"code":403,"msg":"请求无效"}` | token 过期或设备 cookie 失效 | 先 `GET /` 暖 token 重试；仍失败再重做证明 |
| `captchaRequired` | 风控要滑块（绑设备 cookie） | 不重试；降级隐藏 WebView / 弹出浏览器，返回后用同步的新 cookie 重试接口 |
| `429` | 限速 | 提示，不连续重试 |

## 规则是怎么实现的

### 1. 请求头（`header` = `@js:`）

每次请求前读 cookie 里的令牌，拼成请求头：

- 有令牌：带 `X-Browser-Token` / `Cookie: novel_browser_token=…`（**不带 `X-Requested-With`**，见上文阅读会话的坑）
- 有 `Authorization` cookie：带 `Authorization` 头
- 全局 `Accept` 固定含 `text/html`，保证首页/目录/详情/章节页这些请求顺带把令牌续上

`header` 里的 `java` 是 BaseSource，**没有 ajax**，所以这里只读 cookie、不发网络请求；
它也不知道本次请求的 URL，所以**签名不放在 header 里**，而是由正文规则自己发接口请求。
`X-Requested-With: XMLHttpRequest` 只由正文规则在接口/证明/心跳请求里显式添加。

### 2. 章节地址（`ruleToc.chapterUrl`）

TOC 里是相对章节链接，用 `##正则##替换` 改写成绝对 HTML 地址：

```
@css:a@href##^(?:https?://book\.washai\.net)?/book/(\d+)/(\d+)\.html$##https://book.washai.net/book/$1/$2.html
```

**不直接改写成接口地址**：接口需要逐请求签名，而 Legado 抓 `chapterUrl` 时用的全局 header 拿不到 URL；
改抓章节 HTML 页还能顺带续期 10 分钟的 token。正文规则会自己拼接口地址并签名，
并且同时兼容旧目录缓存里仍是接口地址的 `chapterUrl`。

### 3. 正文（`ruleContent.content` = `@js:`）

1. `src` 若本身已是 `code==200` 的接口 JSON，直接返回 `contentHtml`（快路径）
2. 从 `src`（章节 HTML）的 `readPageBootstrap` JSON 里解析 `readSession`；
   拿不到（例如旧目录缓存里 `chapterUrl` 还是接口地址）就先 `GET` 一次章节页取新会话（顺带续 token）
3. 从 URL 正则取 `bookId`/`bookIndexId`，`fetchApi()`：
   - 没 token 先 `GET /` 暖一个（`Accept: text/html`）
   - 有凭证就按 `proofHeaders()` 算 HMAC 签名头，带 `X-Read-Session`、`Referer` 调接口
   - `browserProofRequired` → `ensureProof()`（登记 → challenge → ECDSA 签名 → verify）后重试
   - `readSessionRequired` → 重新抓章节页换新 `readSession` 后重试一次
   - `readHeartbeatRequired` → `sendPulse()` 向 `/user/activity/pulse` 补报阅读心跳（状态存 `washai_pulse`）后重试一次
   - `{"code":403,"msg":"请求无效"}`（token 过期）→ 暖 token 后重试；仍失败再重做证明
   - `captchaRequired` → 返回标记，走浏览器降级（同设备重试/重 proof 均无效）
4. 凭证存书源变量 `washai_proof`：`{d(hex), x, y, s(base64url), off(服务器时间偏移ms)}`；
   写不进书源变量时存 cookie `washai_proof`（URL 编码 JSON）；心跳会话存 `washai_pulse`
5. 浏览器降级：先 `java.ajax(章节页 + ',{"webView":true}')` 抠 `readChapterAppendBody` DOM；
   不行再 `java.startBrowserAwait(章节页, "书海阁：返回后继续阅读", false)` 弹出页面（页面里通常可直接读，无需滑块）；
   返回后若仍没拿到正文，用同步回来的 cookie 再 `fetchApi()` 一次（会按新设备重新登记/证明）取 `contentHtml`
6. 从接口拿到正文且有 `preBookIndexId` 且已登录 → `POST /user/addReadHistory` 上报阅读记录

### 4. 纯 JS 密码学

Rhino 没有 WebCrypto，iOS 源阅没有 Java 类，所以整条链用纯 ES5 实现（已与 `node:crypto` 对拍）：

- SHA-256、HMAC-SHA256、Base64URL、UTF-8 编码
- P-256 域运算用 16 个 16-bit limb + Montgomery 乘法；Jacobian 坐标双倍/混合加算 `k·G`
- ECDSA 签名用 RFC 6979 确定性 `k`，输出 raw `r||s` 64 字节
- 密钥生成用 `java.randomUUID()`（没有就退回 `Math.random` + 时间）做 SHA-256 种子
- 只在首次/证明过期（30 分钟）时做一次 ECDSA 签名，其余每章只需一次 HMAC（很快）

### 5. 登录（2026-12 起需要滑块验证）

| 用途 | 接口 | 说明 |
| --- | --- | --- |
| 账号密码登录 | `POST /user/login` | 现在**必须先过滑块验证**（`purpose:"login"`），否则 `403 {"captchaRequired":true,"purpose":"login"}` |
| 刷新登录态 | `POST /user/refreshToken` | 新的 `data.token` |
| 用户信息 | `GET /user/userinfo` | 带 `Authorization: <JWT>` |
| 阅读记录 | `POST /user/addReadHistory` | 表单 `bookId`、`preContentId`，带 `Authorization` |

登录态仍是 cookie `Authorization=<JWT>` + `FrontLogin=1`，用户接口用 `Authorization` 请求头鉴权。

书源的处理：

- 书源菜单 →「登录」是一个表单：邮箱/用户名 + 密码 + 记住登录（自标签按钮）+ `🔑 登录` / `🌐 网页登录` / `🩺 诊断` / `🔚 退出登录`
- `login()`：POST `/user/login`；若返回 `captchaRequired` → 提示并**自动打开网页登录页**，
  用户在页面里拖滑块并登录，WebView 关闭后 Legado 把 cookie 同步回 CookieStore，
  书源读 `Authorization` 后保存（合并写 cookie + `putLoginHeader`）
- `header` 规则也从 cookie 读 `Authorization` 塞进请求头，双保险
- 登录成功会回查 `/user/userinfo` 取昵称；详情页简介末尾显示 `✅ 已登录 / ⚠️ 未登录`
- 「诊断」会打印表单字段（密码打码）+ `token=有/无` + `阅读凭证=有/无`

### 6. 阅读记录

站点章节页打开时会 `POST /user/addReadHistory {bookId, preContentId}`（`preContentId` 是上一章 id，
和网页端一致）。书源在从接口拿到正文后跟着上报一次，前提是已登录；未登录不报。

## 使用说明

1. 在 Legado（阅读 3.0）或源阅里导入 Raw 链接：
   `https://raw.githubusercontent.com/QyQj/EjyBookSource/main/shuhaige/shuhaige.json`
2. 搜索/发现/详情/目录直接可用；首次阅读会自动完成设备登记与证明
3. 登录：点书源菜单「登录」→ 填账号密码点「登录」→ 自动跳到网页登录页 → 拖滑块并登录 → 返回
4. 若阅读时弹出浏览器页面：说明当前请求触发了风控，页面里通常没有滑块、可以直接阅读；返回后书源会自动重试加载本章

## 已知限制

- 令牌 10 分钟过期：章节 HTML 页请求会续期，正文规则里还有暖 token + 重试兜底
- 浏览器证明 30 分钟过期：收到 `browserProofRequired` 自动重做；首次证明会生成密钥并做一次 ECDSA 签名（Rhino 下可能有秒级耗时）
- 阅读会话：每次打开章节页都会换新 `readSession`；旧会话会 `readSessionRequired` 或直接触发滑块
- 阅读心跳：接口要 `readHeartbeatRequired` 时自动补报一次 pulse；正常单章阅读一般用不到
- 滑块/风控：`captchaRequired` 绑在 `novel_browser_device` cookie 上，无法自动解除；
  降级到 WebView/弹出浏览器（通常直接可读，无需滑块），返回后用同步的新 cookie 重试接口。
  短时间内连续批量读多章（几秒 2~4 章）容易触发，正常阅读速度不会
- 站点限速约 1 次/秒，连续快速翻页可能 `429`
- VIP 章节若出现：接口返回 `needBuy: true` 且不给正文
- 设备密钥存在书源变量/cookie 里，换设备或清数据会重新登记一个设备（`novel_browser_device`）
- 登录凭证过期后重新走一次网页登录即可
