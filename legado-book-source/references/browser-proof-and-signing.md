# 设备证明 + 逐请求签名（browser proof / request signing）

> 适用：接口 403 的 body 出现 `browserProofRequired` / `captchaRequired`，或页面 JS 里出现
> `/browser/proof/*`、`X-Browser-Proof-*`、`signBookRequest`、`ensureBrowserProof` 这类符号。
> 完整实例见 `references/case-washai.md` 第 9 节。

## 1. 先读守卫 JS，别猜

页面引入的守卫脚本（名字常见：`front_guard.js`、`front_request.js`、`common.js`、`*_page.js`）
里能直接读到完整协议。先全部下载下来，然后 grep：

```bash
grep -ohE '"/[a-z]+/(proof|captcha|renew)[^"]*"' *.js | sort -u
grep -ohE '"X-[A-Za-z-]+"' *.js | sort | uniq -c | sort -rn
grep -n "browserProofRequired\|captchaRequired\|signBookRequest\|ensureBrowserProof\|X-Front-Retry\|X-Browser-Renew" *.js
```

必须回答的问题：

| 问题 | 例子（书海阁 2026-12） |
| --- | --- |
| 令牌怎么下发、活多久 | 任意 HTML 页 `Set-Cookie: novel_browser_token=v2.…; Max-Age=600` |
| 设备登记 | `POST /browser/proof/register` `{publicKey:{kty,crv,x,y}, requestSecret}` |
| 挑战 | `GET /browser/proof/challenge` → `{challenge, serverTime}` |
| 挑战签名 | `ECDSA-P256-SHA256(challenge + "." + environment)`，raw `r||s`，base64url |
| 指纹字段 | `environment = base64url(JSON.stringify({userAgent, platform, screen, timezone, webgl, canvas, uaData, media, css, …}))` |
| 每请求签名 | `HMAC-SHA256(requestSecret, METHOD + "\n" + pathWithQuery + "\n" + ts + "\n" + nonce)`，头名 `X-Browser-Proof-Time/Nonce/Signature` |
| 签名覆盖范围 | `FrontGuard.signBookRequest` 只处理同源 `/book` 与 `/book/*` |
| 失败标志 | 缺/错签名 `browserProofRequired`；缺 token `{"code":403,"msg":"请求无效"}`；风控 `captchaRequired` |
| 续期/重试 | `POST /browser/renew`、`X-Browser-Renew: 1`、`X-Front-Retry: proof\|slider\|renew` |
| 滑块 | `GET /browser/captcha/slide`、`POST /browser/captcha/slide/verify`（`purpose` 可为 `login`） |

**签名消息格式细节**：`path` 必须含查询串且与服务端收到的完全一致（参数顺序、编码不能变）；
签名编码是 DER 还是 raw `r||s`、base64 还是 base64url，抄 JS 里的 `crypto.subtle.sign` 输出即可
（WebCrypto ECDSA 输出 raw `r||s`）。

## 2. 守卫矩阵：用一次性脚本逐项试

每个变体用**全新会话**（新 cookie jar + 新密钥），请求间隔 ≥1 秒，记录状态码 + body 前 100 字：

| 变体 | 预期 | 书海阁实测 |
| --- | --- | --- |
| 裸请求 | 401/403 | `403 需要浏览器验证` |
| 旧版 token 四条件 | 403 | `browserProofRequired` |
| 仅 register、不 verify，带签名 | 403 | `browserProofRequired` |
| 完整 verify，但不带签名头 | 403 | `browserProofRequired` |
| 完整 verify + 签名，错 secret | 403 | `browserProofRequired` |
| 删掉 `novel_front_proof` cookie | 403 | `browserProofRequired`（重 proof 即恢复） |
| 篡改 `novel_front_proof` 值 | 403 | `browserProofRequired` |
| 伪造 `novel_browser_device` | 403 | `{"code":403,"msg":"请求无效"}` → 暖首页后 `browserProofRequired` |
| 删掉 token cookie | 403 | `{"code":403,"msg":"请求无效"}` → 暖首页 200 |
| 时间戳 +300s | 403 | `browserProofRequired`（重 proof 用新 `serverTime` 校准即恢复） |
| 指纹里 `webgl:null` / `uaData:null` | 403 | `captchaRequired`（被风控） |

**风控警告**：某些「看似无害」的错误（缺 proof cookie 且设备 cookie 异常、连续错签名）会升级成
`captchaRequired`，之后该设备/会话的所有请求都返回 `captchaRequired` 直到用户过滑块。
所以：

- 不要对 `captchaRequired` 做重试循环，直接走浏览器降级
- 变体测试别在同一会话里连续做，失败 2 次就换新会话
- 指纹字段要填完整、像真实浏览器（`webgl`/`uaData`/`screen`/`timezone`/`media`/`css` 都要有值）

## 3. Legado 里怎么落地

### 3.1 签名不能放 `header` 规则

`header` 里的 `java` 是 BaseSource：**拿不到本次请求的 URL，也不能发 ajax**。逐请求签名要求把
`METHOD + pathWithQuery` 放进签名串，所以只能放在 `ruleContent.content`（或目录规则）里：

```js
var path = "/book/queryReadPage?bookId=" + bid + "&bookIndexId=" + iid + "&contentFormat=html";
var h = baseHeaders();
if (creds) h = merge(h, proofHeaders("GET", path, creds));
var raw = java.ajax(BASE + path + "," + JSON.stringify({ headers: h }));
```

- 参数顺序自己固定，别依赖 `AnalyzeUrl` 重排；签的就是你发出去的 `path?query`
- `java.ajax(url, {headers})` 会先取书源全局 `header` + 登录头，再用 options 里的 `headers` 覆盖，
  CookieJar 自动合并（显式 `Cookie` 覆盖同名项）——签名头、`Accept`、`Referer` 用 options 覆盖即可

### 3.2 `chapterUrl` 别再改写成接口

旧套路 `##正则##替换` 把章节链接改成接口地址，在这里会坏事：Legado 抓 `chapterUrl` 时只带全局 header，
**不带逐请求签名** → 每章先吃一次 403（还可能抬高风控）。做法：

- `chapterUrl` 只改写成**绝对 HTML 地址**（如 `https://site/book/$1/$2.html`）
- HTML 页请求 200，还会顺带续期短命令牌
- 正文规则自己从 `chapter.url`/`baseUrl` 正则取 id，拼接口 + 签名
- `ids()` 同时认 HTML 地址和旧接口地址两种形式，兼容用户书架里缓存的旧目录：
  ```js
  var m = s.match(/\/book\/(\d+)\/(\d+)\.html/);
  if (!m) m = s.match(/bookId=(\d+)[\s\S]*bookIndexId=(\d+)/);
  ```

### 3.3 凭证与时间偏移

- 存在书源变量 `source.put("xxx_proof", json)`，读 `source.get(...)`；**cookie 兜底**
  （URL 编码 JSON，约 400 字符，注意 4KB 上限；写 cookie 前先合并，`cookie.setCookie` 是整条替换）
- 存：`{d(hex 私钥), x, y(公钥 JWK 坐标), s(requestSecret base64url), off(服务器时间偏移 ms)}`
- `off = challenge.serverTime * 1000 - Date.now()`；签名时间戳用 `Math.floor((Date.now() + off) / 1000)`
  （本机时钟可能和服务器差几分钟，必须校准）
- **证明过期只重做 register → challenge → verify，复用原密钥**；不要每次重新生成密钥
- 有些客户端没有 `source.put`：所有访问都 try/catch，失败退回 cookie

### 3.4 自愈状态机（正文规则核心）

```js
for (var attempt = 0; attempt < 7; attempt++) {
    if (!tok()) warm();                       // GET / + Accept:text/html → 续 10 分钟令牌
    var c = readCreds();
    var h = baseHeaders({ Accept: "application/json,…", Referer: chapterUrl });
    if (c) h = merge(h, proofHeaders("GET", path, c));
    if (session) h["X-Read-Session"] = session;   // 阅读会话（若有，见 3.6）
    var raw = java.ajax(BASE + path + "," + JSON.stringify({ headers: h }));
    var j = jsonParse(raw);
    if (j && j.code == 200 && j.data) return { data: j.data };
    if (j && j.captchaRequired) return { captcha: true };      // 不再重试
    if (j && j.readSessionRequired) {           // 重抓章节页换新会话
        if (resessioned) return {};
        resessioned = true;
        session = fetchReadSession(bid, iid);
        if (!session) return {};
        continue;
    }
    if (j && j.readHeartbeatRequired) {         // 补报一次阅读心跳
        if (pulsed) return {};
        pulsed = true;
        sendPulse(bid, iid);
        continue;
    }
    if (j && j.browserProofRequired) {
        if (reproofed) return {};
        reproofed = true;
        var r = ensureProof();                  // register → challenge → verify
        if (r === "captcha") return { captcha: true };
        if (r === true) continue;
        return {};
    }
    if (!warmed) { warmed = true; warm(); continue; }          // 403 请求无效 → 先暖令牌
    if (!reproofed) { reproofed = true; var r2 = ensureProof(); … continue; }
    return {};
}
```

| 响应 | 含义 | 动作 |
| --- | --- | --- |
| `code==200 && data` | 成功 | 返回 |
| `browserProofRequired` | 证明缺失/过期/签名错/时间偏 | `ensureProof()` 一次，重试 |
| `readSessionRequired` | 阅读会话缺失/过期/被新页面顶掉 | 重抓章节页取新 `readSession` 重试一次 |
| `readHeartbeatRequired` | 需要阅读心跳 | 补报 `/user/activity/pulse` 一次，重试 |
| `{"code":403,"msg":"请求无效"}` | token 缺失/过期，或设备 cookie 失效 | 先 `warm()` 首页，再重试；仍失败则 `ensureProof()` |
| `captchaRequired` | 风控要滑块 | 直接降级，不重试 |
| `429` / 频繁 | 限速 | 提示/退避，别立刻连打 |

`ensureProof()`：`register`（失败先 `warm()` 再试一次）→ `challenge`（顺手更新 `off`）→ ECDSA 签名 →
`verify`；`verify` 返回 `captchaRequired` 时返回 `"captcha"`，调用方走浏览器降级。

### 3.5 滑块与登录验证的降级

- **正文**：`captchaRequired` → 先 `java.ajax(章节页 + ',{"webView":true}')` 从渲染后 DOM 抠正文
  （页面自己的 JS 会跑证明）→ 仍空就 `java.startBrowserAwait(章节页, "…：完成验证后返回", false)`
  让用户拖滑块，返回的也是 DOM；第三参必须 `false`
- **登录**：密码登录现在常被要求先过滑块（`POST /user/login` 返回 `{"captchaRequired":true,"purpose":"login"}`）。
  做法：`login()` 检测到 `captchaRequired` 就提示并自动 `webLogin()` 打开站点登录页
  （`startBrowserAwait(loginUrl, title, false)`）；WebView 的 `onPageFinished` 会把
  `CookieManager.getCookie(url)` 写回 CookieStore，返回后读 `Authorization` 再 `saveToken()`。
  登录/验证后 `novel_browser_device` 可能换成 WebView 的，下一次正文请求会自动重 proof。
- 失败时返回可读提示（"需要完成滑块安全验证…"），不要返回空章节

### 3.6 阅读会话与阅读心跳（SSR 会话令牌 + 行为心跳）

有些站在「证明 + 签名」之后又叠了一层**阅读会话**和**阅读心跳**（书海阁 2026-12-18 加的就是这个），
识别特征是 403 JSON 里的 `readSessionRequired` / `readHeartbeatRequired`，以及页面 JS 里的
`X-Read-Session`、`/user/activity/pulse`、`setReadSessionToken`、`ReadingTracker`：

1. **阅读会话 `readSession`**：章节 HTML 的 SSR 数据（如 `<script type="application/json" id="readPageBootstrap">`）
   里带一个 `v1.<ts>.<hex>.<bookId>.<sig>` 令牌；调正文接口要带 `X-Read-Session: <readSession>`
2. **每次打开章节页都会签发新的**；旧会话可能被拒（`readSessionRequired`），甚至在已签发新会话后再用旧会话
   会被直接判 `captchaRequired`——所以永远用最近一次章节页里的值
3. **全局 `header` 不能加 `X-Requested-With: XMLHttpRequest`**：站点用这个头区分「导航」和「XHR」，
   章节页被当成 XHR 时 SSR 数据里就**不下发 `readSession`**（表现为有 `readPageBootstrap` 但缺字段）。
   `header` 只放导航请求也安全的头（UA/Accept/Referer/token），XHR 专用头由正文规则在 `baseHeaders()` 里加
4. **拿不到 `readSession` 时**（比如旧目录缓存里 `chapterUrl` 还是接口地址）：正文规则先 `GET` 一次章节页
   （**不要带 X-Requested-With**）取新会话，顺带续期 token；收到 `readSessionRequired` 也照此重试一次
5. **阅读心跳 `/user/activity/pulse`**（不走 `/book/*`，不需要证明签名，但要 `X-Browser-Token` + XHR 头）：
   POST JSON，关键字段 `clientSessionId`（32 hex）、`tabId`、`seq`（从 1 递增）、`eventType`
   （`start` / `active` / `chapter_changed` / `end`）、`bookId`、`chapterId`、`clientElapsedMs`、
   `visible/focused/recentlyActive`、`protocolVersion:3`、`pageType:"reading"`、
   `deviceId`（= cookie `novel_presence_device_id`）、`sessionId`
   - 首次发 `eventType:"start"`（seq 1，elapsed 0），之后发 `active`（seq 递增，elapsed = 累计毫秒）
   - 响应 `data.reading` 里有 `tracked`、`acceptedSeq`、`sessionExpired`；`sessionExpired` 时重建会话再发一次 `start`
   - 收到 `readHeartbeatRequired` 时补报一次 pulse 再重试接口（浏览器也是 `flushHeartbeat` → 重试）
   - 心跳状态存书源变量（如 `washai_pulse`）跨章节复用同一 `clientSessionId`
6. **风控**：短时间连续读多章（几秒内 2~4 章）会直接 `captchaRequired`（无论有没有心跳），
   正常阅读节奏不会；不要试图伪造 `clientElapsedMs` 绕过，收到滑块就降级让用户过一次
7. **风控标记绑在设备 cookie 上**（如 `novel_browser_device`）：实测同设备重新 proof / 换密钥都不解除，
   换一个新设备 cookie 才恢复。但 WebView 打开章节页时，客户端往往没把整串 cookie 正确塞进 WebView
   （例如 Legado 的 `CookieManager.setCookie(url, 整串)` 只认第一个 cookie），WebView 会拿到新设备 cookie
   → 页面自己的 JS 完成证明后**没有滑块、直接就能读**。利用这一点：弹出浏览器返回后，WebView 的 cookie 已同步回
   CookieStore，书源直接用**原密钥**再 `fetchApi()` 一次（会按新设备 `register → challenge → verify`），
   就能拿到干净的 `contentHtml`，不依赖 DOM 抠取是否成功
8. **有的客户端（如源阅）不回传 WebView cookie**：返回后仍被风控；此时在用户已在弹出页面完成验证/可直接读的前提下，
   清掉本地 `novel_browser_device` / `novel_front_proof` cookie → 访问首页拿新设备 → 用原密钥重 proof → 重试接口。
   这是把本地凭证与已验证的浏览器会话对齐，不是跳过验证；真站实测恢复正文

## 4. 纯 JS 密码学（没有 WebCrypto / Java 类时）

为什么必须纯 JS：Rhino 没有 `crypto.subtle`；iOS 源阅没有 JVM（`Packages.java.security` 只 Android 可用）；
且不能假设 `BigInt`（Rhino 不支持）。用 ES5 + 普通数组实现：

| 模块 | 要点 |
| --- | --- |
| UTF-8 / Base64URL | 手写；注意代理对与无 `=` 填充 |
| SHA-256 / HMAC-SHA256 | 标准实现，输入输出用 `0..255` 数字数组 |
| P-256 域运算 | 16 个 16-bit limb；Montgomery 乘法（P-256 的 `p[0]=0xFFFF`，`n0inv = 1`）；加/减后条件减 p |
| 点运算 | Jacobian 坐标双倍（a=-3 公式）+ 混合加（Z2=1）；标量乘用 double-and-add 从最高位起 |
| 模 n 运算 | 乘法后 512 位逐位约简；求逆用二进制扩展欧几里得（`(x+n)/2` 时注意进位） |
| ECDSA | RFC 6979 确定性 k（HMAC-SHA256），`r = x1 mod n`、`s = k^-1(z + r·d) mod n`，输出 32+32 字节 raw `r||s` |
| 随机 | `java.randomUUID()` 优先，退回 `Math.random()+时间`，SHA-256 混合作种子 |
| 性能 | Node 里一次签名 ~0.2s；Rhino 解释执行慢一个量级，但只在首次/证明过期时发生，可接受 |

**打包**：`tools/crypto.js` 定义 `var WashaiCrypto = (function(){…})();`，`build.mjs` 把
`crypto.js + "\n" + content.js` 一起写进 `ruleContent.content`（`@js:` 一个字段），
交付物仍然只有一个 JSON，运行时不需要任何外部 `.js`。

**自测**（必须做）：在 Node `vm` 里加载 crypto.js，与 `node:crypto` 对拍：

- SHA-256 / HMAC 测试向量；Base64URL 与 `Buffer.toString("base64url")`
- `generateKey()` → 用导出的 JWK `crypto.createPublicKey` → `crypto.verify("sha256", …, {dsaEncoding:"ieee-p1363"})`
- 固定私钥 `d=1` 时公钥应等于基点 G；同一消息两次签名相同（确定性 k）
- 用 `_test` 临时导出内部函数与 BigInt 参考实现对拍（G、2G、模逆、模乘），测完去掉

## 5. 测试套路

1. **离线模拟（首选，不联网）**：`vm` 里模拟 Legado——`java.ajax` 解析 URL 选项（`url,{json}`）、
   求值书源 `header`、合并 CookieJar（显式 `Cookie` 覆盖同名）、`cookie.setCookie` 整条替换；
   再写一个模拟服务端用 `node:crypto` **真验 ECDSA 与 HMAC**。用例：
   - 首次访问：自动暖 token → register → challenge → verify → 签名接口 200 → 上报历史
   - 第二次：复用凭证，只打 1 次接口、不重复 proof
   - 证明失效（清 `novel_front_proof`/`proofValid=false`）：403 → 重 proof（密钥不变）→ 200
   - token 失效：403 请求无效 → 暖首页 → 200
   - 设备 cookie 变化：请求无效 → 暖 → browserProofRequired → 重 proof → 200
   - 时间偏移：模拟服务端时钟差 10 分钟，验证 `off` 校准
   - 滑块：verify 返回 `captchaRequired` → 降级 WebView DOM / 提示文案
   - 旧目录缓存：`chapterUrl` 仍是接口地址、`src` 是 403 JSON → 仍能自愈
   - 阅读会话：章节页 SSR 带 `readSession` → 接口带 `X-Read-Session`；`readSessionRequired` 重抓章节页恢复；
     章节页请求不能带 `X-Requested-With`（否则 mock 也不下发 readSession，防回归）
   - 阅读心跳：`readHeartbeatRequired` → 补报 pulse（`start` 后 `active`、seq 递增）→ 重试 200
   - 登录：正常登录；`captchaRequired` → 自动 `webLogin()` → 回读 cookie 保存
2. **真站校验**：`assets/legado-check.mjs` 已支持 POST/body、`source` 变量、`cookie.getCookie/setCookie`、
   `java.randomUUID/longToast/startBrowserAwait`，`webView` 选项返回空 body 走降级。
   `all` 四阶段应全 `✓ 200`，正文长度对得上。
3. **代理/限速**：本机被墙/限速时 curl 走本地代理（`HTTPS_PROXY=http://127.0.0.1:7897`）；
   校验器默认每请求 1.2s，别用 `--no-delay` 打真站。

## 6. 自检清单

- [ ] 签名串里的 path 与真实请求完全一致（含查询串、参数顺序）
- [ ] 时间戳用 challenge 的 `serverTime` 校准过
- [ ] proof 过期重做时复用密钥，不重新生成
- [ ] `captchaRequired` 不重试、不循环
- [ ] 全局 `header` 没有放 `X-Requested-With` 等 XHR 专用头（会抑制 SSR 下发会话令牌）；XHR 头只在正文规则里加
- [ ] `chapterUrl` 没有指向需要签名的接口（旧缓存 URL 也能自愈）
- [ ] 若有 `readSession`：每次用最近一次章节页的会话；`readSessionRequired` 能重抓章节页恢复
- [ ] 若有 `readHeartbeatRequired`：能补报 pulse 并重试；pulse 的 seq / clientSessionId 跨章节保持一致
- [ ] 指纹 `environment` 字段完整（webgl/uaData 非 null）
- [ ] 凭证有 cookie 兜底（客户端无 `source.put` 也能用）
- [ ] 所有 `java.ajax` 参数拼 JSON 用 `JSON.stringify`，没有手写转义
- [ ] 纯 JS 代码没有 `let/const/=>/模板串/BigInt/TypedArray 依赖`
- [ ] 离线模拟 + 真站 `legado-check.mjs all` 都通过
