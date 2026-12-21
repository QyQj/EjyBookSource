# 案例复盘：书海阁 book.washai.net

一个"正文完全不在 HTML 里"的典型站点。整个过程分成侦察、写规则、验证、修复四段，
最终产物是本仓库的 `shuhaige/shuhaige.json`（早期版本在已删除的 `QyQj/shuhaige-sourceread` 仓库里）。

## 1. 表象

- 首页/搜索/目录都是普通服务端渲染，`@css:` 就能拿
- 章节页 `GET /book/{bookId}/{chapterId}.html` 返回 200，但正文容器是空的：

```html
<div class="txtwrap" id="readPanel">
  <div id="showReading" class="readBox"></div>
</div>
```

- 页面里只有一份元数据 JSON（书名、章节名、字数、前后章 id），没有正文

## 2. 接口

```js
// /javascript/pages/front/book_content_page.js 第 2245 行
url: "/book/queryReadPage",
data: {bookId: safeBookId, bookIndexId: safeIndexId, contentFormat: "html"},
```

```js
// /javascript/common/front_request.js 第 64 行：所有 ajax 自动加头
opts.headers = {..., "X-Browser-Token": readBrowserToken(), "X-Requested-With": "XMLHttpRequest"}
```

```js
// book_content_page.js 第 261 行：正文直接注入
$("#showReading").html(data.contentHtml);
```

响应：

```json
{"code":200,"msg":"成功","data":{
  "book":{...},
  "bookIndex":{"indexName":"...","wordCount":4902,"isVip":0},
  "preBookIndexId":"...",
  "contentHtml":"<p>…</p><p>…</p>",
  "needBuy":false
}}
```

`contentFormat=text` 时返回 `data.content`（纯文本，`\n` 分段）。**没有加密、没有混淆、没有分片**。

另外目录接口 `GET /book/queryIndexList?bookId=&curr=&limit=&orderBy=index_num asc`，
`limit` 上限 100；HTML 目录页 `/book/indexList-{id}.html` 每页 100 章，`link[rel=next]` 翻页。

## 3. 令牌

响应头：

```
Set-Cookie: novel_browser_token=v1.1796371142.94c452abecb251791c3862eae5f8b376.vAJkRoLc43BjoqZ72K_0TcdNToRIDBVZmNZ5K1r_o1I; Max-Age=7200; Secure; SameSite=Lax
```

- 格式 `v1.<过期时间戳>.<32 hex nonce>.<43 字符签名>`
- 第二段 = 签发时刻 + 7200（比对 `Date` 头即可确认），**改一个字符就 403，不能伪造**
- 下发条件：请求头 `Accept` 含 `text/html`（纯 `*/*` 不下发）；与 UA 无关；
  `novel_presence_device_id` 可有可无

## 4. 守卫矩阵（实测）

接口 `/book/queryReadPage?bookId=&bookIndexId=&contentFormat=html`：

| 请求 | 结果 |
| --- | --- |
| 四项齐全 | `200 {"code":200,…}` |
| 缺 `Referer` | `403 {"code":403,"msg":"请求无效"}` |
| 缺 `X-Browser-Token` | `403` |
| 缺 `Cookie: novel_browser_token` | `403` |
| Cookie 与头里的令牌不一致 | `403` |
| `Referer` 指向外站 | `403` |
| 缺 `X-Requested-With` | `400`（服务端按非 XHR 处理） |
| 令牌被篡改 | `403` |
| 请求过快 | `429` |

限速：1 次/秒稳定；0.35 秒/次（≈2.9 rps）两次后连续 429；突发 20 次 13 成 7 败；
429 后约 10 秒恢复；**按 IP 计**（换 session/令牌照样 429）。

## 5. 最终规则

**`header`（`@js:`，只读 cookie，不发请求）**

```js
var root = "https://book.washai.net/";
var tk = "";
try { tk = cookie.getKey(root, "novel_browser_token") || ""; } catch (e) {}
var h = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/131.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Referer": root
};
if (tk) {
    h["X-Browser-Token"] = tk;
    h["X-Requested-With"] = "XMLHttpRequest";
    h["Cookie"] = "novel_browser_token=" + tk;
}
JSON.stringify(h);
```

`Accept` 固定 `text/html` 是有意的：**任何 HTML 页面请求都会顺带续期令牌**，
这样正常阅读时 2 小时过期几乎是自愈的。

**`ruleToc.chapterUrl`（把章节链接改写成接口地址，省一次请求）**

```
@css:a@href##^(?:https?://book\.washai\.net)?/book/(\d+)/(\d+)\.html$##https://book.washai.net/book/queryReadPage?bookId=$1&bookIndexId=$2&contentFormat=html
```

**`ruleContent.content`（`@js:`，快路径 + 自愈）**

```js
var html = parse(src);                        // src 是 Legado 已抓到的 body
if (!html) {                                  // 403 / 空 → 刷新令牌再试
  var tk = tok();
  if (!tk) { warm(); tk = tok(); }            // warm(): java.ajax(首页, Accept text/html)
  if (tk) html = call(bid, iid, tk);          // java.ajax(接口 + ',{"headers":{…}}')
}
html;
```

`bid`/`iid` 从 `chapter.url` 或 `baseUrl` 正则取；即使 `chapterUrl` 没被改写（是 HTML 页）
也能自己拼接口地址兜底。

**其余**：`enabledCookieJar: true`；搜索 `@js:'/book/bookclass.html?k=' + encodeURIComponent(key)`；
发现页 `?c=1..8&page={{page}}`；简介取 JSON-LD 的 `description`（页面上的 `#bookIntro` 是截断的）。

## 6. 验证数字

- 正常取正文：**1 次请求**，2662 字符 / 88 段
- 清空 CookieJar：首次 403 → 自动 GET 首页 → 重试 200，多 2 次请求
- 章节地址是 HTML 页时：多 1 次请求，正文一致
- 目录：100 章/页，3 页共 218 章，`link[rel=next]` 在第 3 页消失

## 7. 旧版为什么坏

原来的书源也把 `chapterUrl` 改写成了接口地址、正文用 `@json:$.data.contentHtml`，
**但没带任何令牌/Referer/XHR 头**，于是每章都是 `403 请求无效`。
教训：**接口返回 JSON ≠ 可以直接 `@json:`**，先跑一遍守卫矩阵。

## 8. 换一个站，这套方法怎么复用

1. 章节页是不是空壳？→ 是就走 B 类
2. 空壳页的 JS 里找 `queryReadPage` 这样的接口 → 裸请求看状态码
3. 403/400 → 丢头法找齐最小头集合，特别留意令牌是不是"Cookie + 自定义头"双份
4. 令牌看 `Max-Age` 和下发条件（`Accept`）
5. `chapterUrl` 用 `##` 直接改写成接口地址
6. `header` 用 `@js:` 从 CookieJar 取令牌拼头（**不要硬编码**）
7. `content` 用 `@js:`：先解析 `src`，失败再刷新重试
8. 用 `assets/legado-check.mjs` 跑通四个阶段，把数字写进 README

## 9. 2026-12-14 升级：浏览器证明 + 请求签名 + 滑块验证

旧版四条件（token cookie + `X-Browser-Token` + XHR 头 + Referer）全部失效：

```
403 {"browserProofRequired":true,"code":403,"msg":"需要浏览器验证"}
```

### 新增了什么（`front_guard.js` / `front_request.js`）

- 令牌升级为 `novel_browser_token=v2.…`，`Max-Age=600`（10 分钟）；另有 `novel_browser_device`（HttpOnly, 180 天）
- **浏览器证明**：
  1. `POST /browser/proof/register` `{publicKey:{kty:"EC",crv:"P-256",x,y}, requestSecret}`（requestSecret 为 base64url 32 字节）
  2. `GET /browser/proof/challenge` → `{challenge, serverTime}`
  3. `POST /browser/proof/verify` `{challenge, environment, signature}`
     - `environment` = `base64url(JSON.stringify(指纹))`（UA/平台/语言/屏幕/时区/webgl/canvas/媒体/CSS 能力…）
     - `signature` = `base64url(ECDSA-P256-SHA256(challenge + "." + environment))`，raw `r||s`
     - 成功 `Set-Cookie: novel_front_proof=v1.…; Max-Age=1800`
     - **指纹字段给 null/缺失会直接触发滑块验证**（`webgl:null`、`uaData:null` 实测触发）
- **逐请求签名**（只对 `/book` 或 `/book/*`，通过 `FrontRequest` 发出的 XHR）：
  - `X-Browser-Proof-Time`（Unix 秒，需贴近服务端时间，`challenge.serverTime` 可校准）
  - `X-Browser-Proof-Nonce`（base64url 18 字节随机）
  - `X-Browser-Proof-Signature` = `base64url(HMAC-SHA256(requestSecret, METHOD\npathWithQuery\ntime\nnonce))`
- **滑块验证**：`GET /browser/captcha/slide` + `POST /browser/captcha/slide/verify`（`{id,x,y,durationMs,bookId,purpose,points}`）
  - 证明校验时可能要求（`purpose` 为空）；**密码登录现在必须过滑块**（`purpose:"login"`），
    登录页先弹滑块再 `POST /user/login`
- 失败响应：缺 token → `{"code":403,"msg":"请求无效"}`；缺/错签名/时间偏差 → `browserProofRequired`；
  风险高 → `captchaRequired`

### 书源怎么改的

- **签名不能放 `header` 规则**：`header` 的 `java` 是 BaseSource，拿不到本次请求 URL，也不能发请求。
  改为 `ruleContent.content` 里用 `java.ajax(接口, {headers})` 自己发并带签名头
- **`chapterUrl` 改回 HTML 页**（不再改写成接口）：Legado 抓 `chapterUrl` 时用全局 header（无签名），
  打接口只会吃 403 且可能抬高风控；抓章节 HTML 页 200 且顺带续期 token
- **纯 JS 密码学**（`crypto.js`，ES5）：
  - SHA-256 / HMAC-SHA256 / Base64URL / UTF-8
  - P-256：16×16-bit limb + Montgomery 乘法，Jacobian 点双倍/混合加，RFC 6979 确定性 k，raw `r||s`
  - 原因：Rhino 没有 WebCrypto；iOS 源阅没有 Java 类。`Packages.java.security` 只在 Android Legado 可用，不能当唯一路径
  - 设备密钥 + requestSecret 存书源变量 `washai_proof`（cookie 兜底）
- **自愈状态机**（正文规则 `fetchApi`）：
  - 无凭证 → 调接口吃 `browserProofRequired` → `register → challenge → verify` → 重试（实测可过）
  - 证明过期（`novel_front_proof` 30 分钟）→ 同样走 `browserProofRequired` 重做，**复用原密钥**
  - token 过期（删 token cookie）→ `{"code":403,"msg":"请求无效"}` → `GET /` 暖 token → 重试成功
  - 时间偏差 → 也是 `browserProofRequired`，重做证明时会用新的 `serverTime` 重算偏移
  - `captchaRequired` → 降级 `webView:true` 抠 DOM → 再不行 `startBrowserAwait(页, 标题, false)` 让用户拖滑块
- **登录**：`login()` POST `/user/login` 收到 `captchaRequired` 就自动调 `webLogin()` 打开站点登录页；
  WebView 关闭后 Legado 把 cookie 同步回 CookieStore，读 `Authorization` 再 `saveToken()`

### 实测数字（2026-12-15）

- 首次阅读：章节页 200 → 接口 403 → register 200 → challenge 200 → verify 200 → 接口 200（5347 字符）
- 再次阅读：章节页 + 接口各 1 次（只打 1 次接口）
- 删 `novel_front_proof` 模拟过期：接口 403 → register/challenge/verify → 接口 200（密钥复用）
- 纯 JS 签名在 Node 里约 0.2s/次；Rhino 解释执行会慢一个量级，只在首次/每 30 分钟发生
- `assets/legado-check.mjs` 已补上 POST/body、`source` 变量、`cookie.getCookie/setCookie`、`java.randomUUID/longToast`
  等模拟，`all` 四阶段可跑通

## 10. 2026-12-18 升级：阅读会话 `readSession` + 阅读心跳 `activity/pulse`

升级后接口返回：

```
403 {"code":403,"msg":"页面阅读会话已失效，请刷新页面","readSessionRequired":true}
```

### 新增了什么

- 章节 HTML 的 `<script type="application/json" id="readPageBootstrap">` JSON 里多了 `readSession`：
  `v1.<签发时间戳>.<32hex>.<bookId>.<签名>`，每次打开章节页都签发新的，与书绑定
- `front_request.js` 给 `/book/queryReadPage` 加请求头 `X-Read-Session: <readSession>`（来自 `FrontRequest.setReadSessionToken`）
- 新脚本 `reading_tracker.js`：每 ~90 秒 `POST /user/activity/pulse` 上报阅读时长
  （`clientSessionId`/`tabId`/`seq`/`eventType` start/active/chapter_changed/end/`clientElapsedMs`/
  `visible/focused/recentlyActive`/`protocolVersion:3`/`deviceId`/`sessionId`）
- 新失败标志：`readSessionRequired`（重抓章节页换会话）、`readHeartbeatRequired`（补报心跳后重试）
- `front_guard.js` 也小改了：`ensureBrowserProof(force, interactive)` 只有可见页面才允许弹滑块；
  `/browser/renew` 改成 fetch 并带 `X-Browser-Token`；`renewBrowserToken` 先 renew 失败再 proof 再 renew

### 关键坑：全局 `X-Requested-With` 会抑制 `readSession`

站点用 `X-Requested-With: XMLHttpRequest` 区分 XHR 与页面导航：章节 HTML 请求只要带了这个头，
`readPageBootstrap` 里就**没有 `readSession` 字段**（实测：带 XHR 头时 bootstrap keys 只有
`book,bookIndex,preBookIndexId,nextBookIndexId,needBuy`；不带时才有 `readSession`）。
旧书源的全局 `header` 恰好一直加着这个头，导致章节页永远拿不到会话。

修复：`header.js` 删掉全局 `X-Requested-With`（`X-Browser-Token` 保留不影响），
只在正文规则 `baseHeaders()` / 登录 POST / 历史上报这些真正的 XHR 里显式加。

### 另一个坑：旧会话会触发滑块

实测：先打开章节页 A 拿到 rsA，再打开章节页 B 拿到 rsB，之后拿 rsA 调接口会直接 `captchaRequired`
（哪怕 rsB 也能调 A 章）。所以永远用**最近一次章节页**的 `readSession`；Legado 每章都先抓章节页，
正好满足。旧目录缓存（chapterUrl 仍是接口地址）拿不到 `readSession` 时，正文规则先 `GET` 一次章节页
（不带 XHR 头）取会话再调接口。

### 风控观察

- 几秒内连续读 2~4 章（不管有没有 pulse、间隔 1.3s 还是 15s）都会 `captchaRequired`；
  正常阅读节奏不受影响。滑块仍走 WebView/弹出浏览器降级
- 心跳按浏览器逻辑：收到 `readHeartbeatRequired` 才补报（首次 `eventType:"start"`、`seq:1`，
  之后 `active`、`seq` 递增，状态存书源变量 `washai_pulse`；响应 `sessionExpired` 时重建会话再 `start`）

### 风控绑设备 cookie 与“弹出页面没有滑块、直接可读”

- `captchaRequired` 绑在 `novel_browser_device` 上：同设备重 proof（mode A）、换新密钥（mode B）后 API 仍
  `captchaRequired`；删掉 `novel_browser_device` 让首页重新下发 + 重新 proof（mode C）→ API 立刻 200
- 所以 `captchaRequired` 时不要在同设备上重试/重 proof，直接走 WebView
- 用户实测反馈“弹出的页面里没有滑块，能直接阅读”：WebView 没完整带上 Legado 的设备 cookie，
  服务端给了新设备 cookie，页面 JS 自己完成证明后直接读到正文
- 利用这一点：`startBrowserAwait(page, "书海阁：返回后继续阅读", false)` 返回后，WebView cookie 已同步回
  CookieStore；书源用**原密钥**再调一次 `fetchApi()`（新设备 → `browserProofRequired` → 重新登记/证明 → 200），
  不依赖 DOM 抠取也能拿到干净的 `contentHtml`（实测：换设备 cookie 后原密钥重 proof → 接口 200，5340 字符）
- 文案也改成“当前请求被站点风控拦截，正在打开页面…”而不是“需要完成滑块安全验证”，避免用户找滑块
- 用户反馈“过了验证仍提示被风控、但再打开页面就能读”：源阅不回传 WebView cookie。
  书源在弹出页面返回后先按常规重试；仍风控时清掉本地 `novel_browser_device`/`novel_front_proof`，
  访问首页拿新设备，用原密钥重新 `register → challenge → verify`，再调接口拿到正文（真站 live 验证：5347 字符）

### 实测数字（2026-12-21）

- 首次阅读：章节页（带 readSession）→ 接口 403 proof → register/challenge/verify → 接口 200（5347 字符）
- 第二次阅读：章节页 + 接口各 1 次 → 200（5400 字符），只带 `X-Read-Session` 即通过
- 删 `novel_front_proof` 模拟过期：403 → 重 proof → 接口 200（5340 字符，密钥复用）
- 离线单测 64/64（新增 readSession、readSessionRequired、readHeartbeatRequired、header 回归）
- `legado-check.mjs all`：正文 2662 字符 / 88 段
