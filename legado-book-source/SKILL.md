---
name: legado-book-source
description: 给定一个小说/漫画站点，分析它的正文是怎么来的，并产出能用的 Legado（阅读 3.0）书源；也用来修一个"搜索能出、正文是空"的坏书源。专门覆盖正文不在 HTML 里、要靠 JS 拿 token 再调 XHR 接口的站点（接口守卫、签名、限速、VIP）。
---

# 小说站 → Legado 书源

目标：拿到书源 JSON，在 Legado 里搜索/详情/目录/正文全通，并且**有本地可复现的验证证据**，
而不是"看着像能用"。

## 先判类型，再动手

正文只有四种来路，判定决定后面 80% 的工作量：

| 类型 | 判定方法 | 做法 |
| --- | --- | --- |
| A 直出 | 章节页 HTML 里正文在某个 `div` 里 | 纯 `@css:`，最省事 |
| B XHR/接口 | 章节页容器是空壳，`<script>` 里有 `fetch`/`$.ajax`/`url:` | `chapterUrl` 改写成接口 + `@js:` 取 JSON 字段 |
| B+ 设备证明/签名 | 接口 403 body 带 `browserProofRequired`/`captchaRequired`，JS 里有 `/browser/proof/*`、`X-Browser-Proof-*`、`signBookRequest` | 纯 JS 做 ECDSA 挑战 + 逐请求 HMAC 签名，正文规则自己发接口（见 `references/browser-proof-and-signing.md`） |
| C 加密/混淆 | 正文是 base64/密文，或字体反爬 | `@js:` 解密；字体方案基本放弃 |
| D 需登录 | 401/1001，或章节列表大段 VIP | 留 `loginUrl`，别硬破 |
| E 人机验证 | `Cf-Mitigated: challenge`、`Just a moment...`、Turnstile、瑞数 | `loginUrl` + `loginCheckJs`，人工过一次验证（见 `references/antibot.md`） |

**判据**：`curl` 章节页 → 正文容器为空（例如 `<div id="showReading"></div>`）→ 看页面引入了哪些 JS →
在 JS 里 grep `url:`、`fetch(`、`ajax(`、`/book/`、`query` → 找到接口 → 直接 curl 接口看返回。

## 侦察六步（每步都要留证据）

1. **抓三个页面**：首页、书籍详情页、目录页、章节页各一份 HTML。带 UA 和 `Accept: text/html`。
2. **找正文容器**：详情页/章节页里有没有正文？空壳就是 B 类。
3. **翻 JS**：`grep -oE '<script[^>]*src="[^"]*"'` 拿全部脚本，挑 `reader_*`/`book_*` 这类名字，
   grep 接口路径。接口通常长这样：`/book/queryReadPage?...&contentFormat=html`。
   还要重点看**守卫脚本**（`front_guard.js` / `front_request.js` / `common.js`）：grep
   `"/browser/`、`"X-[A-Za-z-]+"`、`browserProofRequired`、`captchaRequired`、`signBookRequest`；
   有 `/browser/proof/*` 或每请求签名头就直接按 `references/browser-proof-and-signing.md` 走。
4. **裸请求接口**：先不带任何头，记下状态码和 body（**403 也要看 JSON body 里的标志位**）。**状态码是路标**：
   - `200` 但有 `code!=200` → 业务错误（VIP/参数错）
   - `400` → 缺某个"让服务端当 XHR"的头
   - `403` → 令牌/Referer/来源校验；body 里 `browserProofRequired` / `captchaRequired` → 设备证明/风控
   - `429` → 限速
   - `200` 正常 → 直接进第 6 步
5. **丢头法**定位校验项：把浏览器请求的所有头列出来，逐个"只删一个"重放，看哪一个一删就失败。
   记录成矩阵（哪项缺失 → 哪个状态码），这张表就是 `header` 规则的依据。
   常见组合：`Cookie: token` + `X-Token` 头（且两者必须相等）+ `Referer` + `X-Requested-With`。
6. **测限速**：1 次/秒、0.5 秒/次、突发 20 次各跑一轮，记录 429 出现的位置和恢复时间。

令牌（如果站点用）要问三个问题：**谁下发**（通常任意 HTML 页面的 `Set-Cookie`）、
**什么条件下才下发**（常见：`Accept` 含 `text/html`）、**活多久**（`Max-Age`，以及载荷里可能内嵌过期时间）。
这三条决定 `header` 规则怎么写、要不要在正文规则里兜底刷新。

## 写规则的顺序

先静态后动态，能用选择器就别写 JS：

1. **`searchUrl` / `exploreUrl`**：先确认列表页和详情页的 CSS 结构，`ruleSearch` 用 `@css:`。
   中文关键词用 `@js:'/search?k=' + encodeURIComponent(key)`，别指望 `{{key}}` 自动编码。
   `exploreUrl` 是 `标题::/path?page={{page}}` 多行；`ruleExplore` 留空会回退到 `ruleSearch`。
2. **`ruleBookInfo`**：`name/author/coverUrl/intro/kind/lastChapter/tocUrl`。简介常被截断，
   优先取 `application/ld+json` 里的 `description`（用 `@js:` 从 `src` 正则提取）。
3. **`ruleToc`**：`chapterList` 选 `li[data-index-id]` 这类带 id 的节点，`chapterName` 用 `@ownText`
   避免把"免费/VIP"角标带进标题；`nextTocUrl` 找 `link[rel=next]` 或"下一页"。
4. **`chapterUrl` 改写（B 类关键）**：用 `##正则##替换` 把章节链接换成接口地址，
   省掉"先拉空壳 HTML 再请求接口"的第二次请求：
   ```
   @css:a@href##^/book/(\d+)/(\d+)\.html$##https://sit/book/queryReadPage?bookId=$1&bookIndexId=$2&contentFormat=html
   ```
   **例外（B+ 签名/证明类）**：接口要求逐请求签名时不要改成接口地址——Legado 抓 `chapterUrl`
   只带全局 `header`、不会签名，每章先吃一次 403 还会抬风控。改成绝对 HTML 地址
   （`https://sit/book/$1/$2.html`，顺带续期令牌），正文规则自己拼接口 + 签名。
5. **`header`（B 类关键）**：用 `@js:` 动态拼头，令牌从 CookieJar 读：
   ```js
   var tk = cookie.getKey("https://sit/", "token_name") || "";
   var h = {"User-Agent": "...", "Accept": "text/html,...", "Referer": "https://sit/"};
   if (tk) { h["X-Browser-Token"] = tk; h["X-Requested-With"] = "XMLHttpRequest"; h["Cookie"] = "token_name=" + tk; }
   JSON.stringify(h);
   ```
   **注意：`header` 里的 `java` 是 BaseSource，没有 `ajax`**（见 `references/legado-rules.md`），
   所以这里只读 cookie，别发网络请求——否则递归。
6. **`ruleContent`**：`@js:` 三段式——先解析已抓到的 `src`，失败则刷新令牌重试，最后兜底自己拼接口：
   ```js
   var j = JSON.parse(src); j.code==200 ? j.data.contentHtml : ""   // 快路径，零额外请求
   ```
   重试用 `java.ajax(接口 + ',{"headers":{...}}')`，这里 `java` 是 AnalyzeRule，**有 ajax**。
7. **`enabledCookieJar: true`**：令牌靠它持久化，`cookie.getKey` / `java.getCookie` 才读得到。

## 接口有设备证明 / 逐请求签名时（B+）

出现 `browserProofRequired`、`X-Browser-Proof-*`、`/browser/proof/*`、`signBookRequest` 这类东西时，
按 `references/browser-proof-and-signing.md` 做，核心四点：

1. **先读守卫 JS** 把协议拆全（登记/挑战/签名消息格式/失败标志/指纹字段/滑块），别猜
2. **签名放正文规则**（`java.ajax(url + ',{"headers":…}')`），不放 `header`；签名覆盖完整 `path?query`；
   `chapterUrl` 保持 HTML 页
3. **状态机自愈**：`browserProofRequired` → register→challenge→verify 重试（复用密钥）；
   `403 请求无效` → 暖首页换令牌再试；`captchaRequired` → 不重试，降级 WebView/弹出浏览器
4. **纯 ES5 实现密码学**（SHA-256/HMAC/P-256 ECDSA + RFC 6979），凭证存 `source.put` + cookie 兜底，
   用 challenge 的 `serverTime` 校准时间戳；离线模拟服务端用 `node:crypto` 真验签
5. **若还有阅读会话/心跳**（`readSessionRequired` / `readHeartbeatRequired`、`X-Read-Session`、`/user/activity/pulse`）：
   章节页 SSR 数据里的 `readSession` 随接口带；**全局 `header` 别放 `X-Requested-With`**（站点用它区分导航/XHR，
   带在章节页上就不下发会话令牌）；会话失效重抓章节页、心跳缺失补报 pulse（详见
   `references/browser-proof-and-signing.md` 3.6）

## 验证（不许跳过）

依赖：`node`（≥18）、`curl`、`python3` + `beautifulsoup4`。校验器用 `curl` 发请求是为了同步执行
`@js:` 里的 `java.ajax`（Legado 本身就是同步的）；CSS 求值交给 bs4。缺依赖时就退回手工 curl 验证。

把 `assets/` 复制到工作目录再用（路径随意，下面按 `assets/` 写）：

把书源存成 JSON，用本 skill 的校验器直接打真实站点：

```bash
node assets/legado-check.mjs booksource.json search "关键词"
node assets/legado-check.mjs booksource.json info   <书籍URL>
node assets/legado-check.mjs booksource.json toc    <目录URL>
node assets/legado-check.mjs booksource.json all    <书籍URL>     # 详情→目录→首页正文
node assets/legado-check.mjs booksource.json from   <书籍URL> --index 3
```

合格线：四个阶段都 `✓ 200`，`章节 N 条` 与站点一致，`正文` 字符数接近"字数"字段/章节长度，
且 `--json` 能拿到结构化结果。校验器与真机的差异写在 `references/legado-rules.md` 末尾。

失败时按状态码定位：`400` 缺 XHR 头、`403` 令牌/Referer/人机验证、`429` 限速、`200 但 0 字符` 规则/字段错。

被人机验证挡住时校验器会直接提示；拿到浏览器的 `cf_clearance` 后可以注入验证：

```bash
node assets/legado-check.mjs booksource.json info <书籍URL> --cookie "cf_clearance=..."
```

## 交付物

- `booksource.json`（数组，一条或多条）
- `README.md`：站点接口事实表 + 规则原理 + 已知限制（令牌时效、限速、VIP）
- 可复跑的回归：把校验器命令写进 README，别只留"已验证"三个字

## 进阶：什么时候该上复杂模式

单站书源别一上来就学聚合源。出现下面任一情况再去翻 `references/complex-source-patterns.md`：

- 要给用户**开关/选项**（模式、线路、听书音色）→ 书源变量 + `source.getVariable/setVariable` + 登录页按钮开关
- 接口 403 带 `browserProofRequired` / 要逐请求 HMAC 签名 / 设备 ECDSA 挑战 / 滑块验证 →
  `references/browser-proof-and-signing.md`
- 要兼容**多个客户端**（安卓 / 源阅 / 改版 / 轻阅读）→ 先 `checkEnv()` 式能力探测，再决定用哪个 API
- 一条线路不稳 → `host[]` 轮询 + 切线路 + 迁 cookie + toast
- 站点必须"像浏览器"才给页面，但解析很重 → 本地 `java.ajax` 抓 HTML，POST 给后端解析
- 详情页想直接显示"登录状态/线路/读到哪" → `ruleBookInfo.intro` 拼信息面板
- 想"只装一个源，搜索出多个站的结果" → 这是**聚合**，需要自建后端，协议见
  `references/aggregator-design.md`；普通需求用 Legado 原生多源搜索就行
- 设置项多到登录表单放不下 → 远程 HTML 设置中心（`data:` URL + `startBrowserAwait(...,false)` 读回）
- 发现页想做成"筛选器 + 分类卡片"的仪表盘 → `exploreUrl` 返回 ExploreKind 数组
- 想让用户自己看更新日志/教程 → 内置 HTML 页（`data:text/html;base64,`）+ `yuedu://` 导入深链

## 踩坑清单（血泪版）

- **`||` 不支持 `@js:`**，且 `@js:` 整条规则不能被 `||` 拆——代码里的 `|| ""` 会被当成回退分隔符。
- **`##` 是 Java 正则**，分组是 `$1`；规则里出现 `##` 会被当作净化分隔符，所以 JS 代码里别写 `##`。
- **`header` 是全局的**：它会加到包括 HTML 页在内的每个请求上，别放只对接口有效的头（除非确认无害）。
- **令牌会过期**：2 小时的令牌，光靠 cookie 会读到旧值；要么在 `chapterUrl`/`content` 规则里刷新，
  要么让全局 `Accept: text/html` 保证每个 HTML 页都续期。
- **别硬编码令牌**：会泄漏，也会在 2 小时后失效。
- **限速是 IP 级**：换 session 不管用；书源里加 `concurrentRate` 或让规则退避。
- **VIP 章节**：`needBuy`/`isVip` 出现时正文是空的，别把它当成规则错了。
- **Rhino 只认 ES5**：`let`/箭头函数/模板串在真机会直接报错，但 V8 校验器发现不了。
- **人机验证不要硬刚**：Cloudflare 托管质询只能靠真实浏览器拿 `cf_clearance`；
  用 `loginUrl` + `loginCheckJs` 让用户过一次，别在规则里解 JS 挑战。
  滑块验证（`captchaRequired` / `/browser/captcha/slide`）同理：降级 WebView 或弹出浏览器让用户拖，
  不要试图在规则里解图。
- **`cf_clearance` 绑 IP+UA**：书源 `header` 的 UA 就是登录 WebView 的 UA（Legado 会自动同步），
  别在打开登录页后再换 UA，否则 clearance 立刻失效。
- **逐请求签名别放 `header` 规则**：`header` 的 `java` 是 BaseSource，拿不到本次请求的 URL，也不能发请求。
  放到正文/目录规则里自己 `java.ajax(url + ',{"headers":…}')`，签名必须覆盖**完整 path+查询串**。
  对应地 `chapterUrl` 别改写成接口（Legado 自己抓接口不会带签名），让它抓 HTML 页顺带续期令牌。
- **`captchaRequired` 不要重试**：错签名、时间偏差、残缺指纹、反复试错都会把风控抬高成滑块验证；
  收到就直接降级 WebView / 弹出浏览器让用户拖一下，别写重试循环。
- **服务端时间可能和本机差几分钟**：签名时间戳必须用 challenge 返回的 `serverTime` 算偏移
  （`off = serverTime*1000 - Date.now()`），时间偏差过大会被判 `browserProofRequired`。
- **没有 WebCrypto / Java 类时**：设备证明（ECDSA P-256 挑战）和 HMAC 可以用纯 ES5 实现
  （16-bit limb + Montgomery、Jacobian 点运算、RFC 6979 确定性 k），Node 单测里与 `node:crypto` 对拍；
  `assets/legado-check.mjs` 支持 POST/body 与 `source` 变量后可直接打真站验证整条链。
  完整套路见 `references/browser-proof-and-signing.md`。
- **证明/指纹类校验会看环境字段**：`environment` 里 `webgl:null`、`uaData:null` 这类残缺值会被判可疑并触发滑块，
  要填一份像真实浏览器的完整指纹。
- **全局 `header` 别放 `X-Requested-With: XMLHttpRequest`**：不少站用这个头区分「页面导航」和「XHR」，
  带在章节页/详情页上会改变返回内容（书海阁：章节页带它就不在 SSR 数据里下发 `readSession`）。
  XHR 专用头只在该是 XHR 的请求（接口/证明/心跳/登录 POST）里由规则显式加。
- **SSR 会话令牌（`readSession` 之类）每次开页都换新**：永远用最近一次章节页里的值；拿旧会话调接口
  可能被拒（`readSessionRequired`）甚至直接触发滑块；旧目录缓存指向接口时先抓一次章节页取会话。
- **短时间连续读多章会触发滑块风控**：这是按阅读速度/章节数判的，不要伪造心跳时长去绕；
  按正常阅读节奏不会触发，触发就走浏览器降级。风控标记常绑在设备 cookie 上（同设备重 proof/换密钥都不解除），
  而 WebView 打开页面时往往拿到新设备 cookie、没有滑块直接可读；返回后 cookie 同步回 CookieStore，
  用原密钥按新设备重 proof 再调接口即可恢复直连（`references/browser-proof-and-signing.md` 3.6）。
  有的客户端不回传 WebView cookie：在用户已完成弹出页面验证后，清本地设备/证明 cookie、访问首页拿新设备、
  用原密钥重 proof 再试（凭证对齐，不是跳过验证）。

## 参考

| 文件 | 内容 |
| --- | --- |
| `references/legado-rules.md` | 规则语法、`java` API 的真实签名、CSS/JSON/JS 能力边界、校验器与真机差异 |
| `references/site-recon.md` | 抓包与试探的具体命令（含丢头法脚本、限速测量） |
| `references/antibot.md` | Cloudflare/Turnstile/瑞数：识别特征、`loginUrl`+`loginCheckJs` 写法、HttpOnly 与 UA 绑定 |
| `references/browser-proof-and-signing.md` | 设备证明（ECDSA 挑战）+ 逐请求 HMAC 签名 + 滑块验证：守卫 JS 拆解、守卫矩阵、签名放哪、自愈状态机、纯 ES5 密码学、离线模拟/真站测试 |
| `references/case-washai.md` | 书海阁完整复盘：接口、令牌格式、四条件守卫、Cloudflare 改造、最终规则；第 9 节为 2026-12 浏览器证明升级实录 |
| `references/complex-source-patterns.md` | 成品源进阶模式（17 类）：书源变量当设置中心、登录入口当运维台（测速/账号卡片/清设备）、客户端能力探测、多线路 failover、发现页仪表盘、内置 HTML 页、远程设置中心、自更新、多模式（小说/听书/漫画/短剧） |
| `references/aggregator-design.md` | "单源多站"聚合：身份三元组、后端协议、`data:` 伪 URL、统一 schema、自己搭一个最小后端 |
| `assets/booksource.template.json` | 书源骨架 |
| `assets/legado-check.mjs` + `assets/css_eval.py` | 本地校验器（真实请求 + bs4 求值 CSS） |
