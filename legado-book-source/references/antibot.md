# 人机验证（Cloudflare / Turnstile / 瑞数）怎么处理

## 先判断是哪一种

| 特征 | 类型 | 能不能用纯 HTTP 过 |
| --- | --- | --- |
| 响应头 `Cf-Mitigated: challenge` + body `Just a moment...` / `cf_chl_opt` / `challenge-platform` | Cloudflare 托管质询（JS 挑战） | 不能，要真实浏览器 |
| body 里有 `cf-turnstile` / `turnstile` iframe | Turnstile 交互式 | 不能，要人点 |
| `Server: cloudflare` 但 200 正常 | 只是 CDN，没挑战 | 能 |
| `__jsluid` / `acw_sc__v2` / `_abck` / `bm_sz` | 瑞数 / Akamai | 基本放弃 |
| 5 秒后自动跳转（meta refresh + JS） | 简单 JS 跳转 | 有时能，看是否只查 cookie |
| 403 JSON `{"browserProofRequired":true,…}`，JS 有 `/browser/proof/*`、`X-Browser-Proof-*` | 设备证明 + 逐请求签名 | 能，但要用纯 JS 做 ECDSA 挑战 + HMAC 签名（见 `browser-proof-and-signing.md`） |
| 403 JSON `{"readSessionRequired":true,…}` / `{"readHeartbeatRequired":true,…}`，JS 有 `X-Read-Session`、`/user/activity/pulse` | 阅读会话 + 阅读心跳 | 能：带章节页 SSR 的 `readSession`、失效重抓章节页；心跳缺失补报 pulse（见 `browser-proof-and-signing.md` 3.6） |
| 403 JSON `{"captchaRequired":true,"captchaUrl":"…slide",…}` | 滑块验证（风控触发，登录也常见 `purpose:"login"`；短时间连读多章也会触发） | 不能自动过，要人拖滑块 → 降级 WebView / 弹出浏览器 |

**先逐路径确认范围**（很多站只挡 HTML，不挡接口；有的只在「Under Attack」窗口期整站挑战）：

```bash
for u in "/" "/book/1/2.html" "/api/chapter?id=1" "/static/app.js"; do
  curl -sS -o /dev/null -D - "https://site$u" -H 'Accept: text/html' \
    | grep -iE '^(HTTP/|cf-mitigated)' | tr '\n' ' '; echo " <- $u"
done
```

全站挑战 = 只能靠浏览器拿 `cf_clearance`；只挡 HTML = 直接把 chapterUrl 指到接口即可绕过。

另一个常见形态：**挑战只作用于文档导航**，`/user/*`、登录接口、XHR 接口都放行。
这种情况下登录 POST 用 OkHttp 就能成功，只有页面抓取需要浏览器兜底。

## Legado 侧的三种取正文方式（按代价排序）

1. `java.ajax(章节页 + ',{"webView":true}')`
   `BackstageWebView` 在隐藏 WebView 里跑页面 JS，`onPageFinished` 后 **1 秒**取一次
   `document.documentElement.outerHTML`；结果非空就不再重试——所以对慢页面/挑战页不可靠，
   但对普通页面足够。
2. `java.startBrowserAwait(章节页, "标题", false)`
   弹出可见浏览器，用户过验证并点「完成」后，把 **WebView 的 DOM** 返回；`false` 必须传，
   传 `true` 会用 OkHttp 重取（被 CF 挡时拿回的还是挑战页）。
3. `webView: true` 的 URL 选项（同上 1），适合整章地址直接走 WebView。

拿到的 DOM 用正则抠内容容器即可，例如本案例：

```js
dom.match(/readChapterAppendBody">([\s\S]*?)<\/div>/)
```

## Legado 里的标准解法

### 1. `loginUrl` + `enabledCookieJar`

```json
{
  "loginUrl": "https://site/",
  "enabledCookieJar": true
}
```

书源菜单 → 登录 → 内嵌 WebView 打开站点 → 用户完成验证 → Legado 把 WebView 的 cookie
写进 CookieStore：

- 登录页：`SourceLoginViewModel.saveCookie()` 在 `onPageStarted/onPageFinished` 调
  `CookieManager.getInstance().getCookie(url)` → `CookieStore.setCookie(...)`
- 验证页（`java.startBrowserAwait` 打开的也是它）：`WebViewRouteScreen` 同样
  `getCookie(url)` → `CookieStore.setCookie(...)`

之后 OkHttp 的 CookieJar 会自动带上 `cf_clearance`。

**HttpOnly 不是问题**：`cf_clearance` 虽然是 HttpOnly，但 Android WebView 的
`CookieManager.getCookie()` 底层是 Chromium 的 `CookieManager::GetCookie`，
带了 `options.set_include_httponly()`，所以能把 HttpOnly cookie 返回给 App
（老版本 API ≤28 且没开 JS 的场景会有坑，现代设备正常）。

**UA 必须一致**：`cf_clearance` 绑定 UA（有的配置还绑 IP）。Legado 的 WebView 用
`WebViewRouteScreen.kt` 里的 `settings.userAgentString = viewModel.headerMap[UA_NAME]`，
即书源 `header` 里的 UA —— 所以 WebView 和 OkHttp 天然同 UA，只要 `header` 里写了 UA 就行，
不要在 `loginUrl` 打开后再改 UA。

### 2. `loginCheckJs`：让验证过期能自愈

`loginCheckJs` 会在搜索/发现/详情/目录/正文的**每个响应**上执行，`result` 是 `StrResponse`，
`java` 是 `AnalyzeUrl`（`: JsExtensions`，有 `ajax`/`connect`/`startBrowserAwait`）。

```js
function bad(t) {
    var s = String(t || "");
    return s.indexOf("cf_chl_opt") >= 0 || s.indexOf("challenge-platform") >= 0 ||
           s.indexOf("Just a moment") >= 0 || s.indexOf("正在进行安全验证") >= 0;
}
if (bad(result.body)) {
    try { java.startBrowserAwait(baseUrl, "Cloudflare 验证"); } catch (e) {}
    try {
        var again = java.connect(baseUrl);          // 过完验证重新取
        if (again && again.code && again.code() === 200 && !bad(again.body)) result = again;
    } catch (e) {}
}
result;
```

要点：
- `java.connect(url)` 返回 `StrResponse`，用 `code()` 判 200、用 `.body` 取内容
- 用 `result = again` 替换响应，让本次请求直接成功，而不是"失败一次再重试"
- 别在这里做无限循环，最多重试一次

### 3. 正文规则里留兜底文案

用户取消验证时要给可读提示，不能返回空白章节：

```js
if (!html && bad(raw)) html = "<p>验证未通过：请在书源菜单点「登录」完成验证后再读。</p>";
```

## 校验器怎么配合

`legado-check.mjs` 检测到挑战会直接提示；拿到 `cf_clearance` 后可以注入验证"cookie 是否就够"：

```bash
node assets/legado-check.mjs booksource.json info <书籍URL> --cookie "cf_clearance=PASSED_COOKIE"
```

如果注入后 200，说明 OkHttp 能过（只查 cookie）；仍 403 说明还绑了 TLS 指纹。

## 兜底：`webView: true`

CF 若把 clearance 绑到 TLS 指纹，OkHttp 拿着有效 cookie 也会被拒。此时唯一可行的是让请求走隐藏 WebView：

```
章节地址,{"webView":true}
```

`BackstageWebView` 用真实 WebView 加载（能跑挑战），`onPageFinished` 里也会
`setCookie(url)` 把 cookie 同步进 CookieStore。代价是慢（每次 1s+，还会拉起渲染进程），
而且返回的是 WebView 渲染后的 HTML —— 接口返回 JSON 时要额外抽 `<pre>` 里的文本。

## 设备证明 / 滑块验证（JSON 标志位）

2026 年起不少站点把反爬从「Cloudflare 整页挑战」换成了**接口层的证明 + 签名**：
响应仍是 403，但 body 是 JSON 标志位，不是 HTML 挑战页。识别与处理：

- `browserProofRequired`：设备没登记/证明过期/签名错/时间偏。按 `references/browser-proof-and-signing.md`
  完成 `register → challenge → verify`，再对每个 `/book/*` 请求做 HMAC 签名；证明过期重做即可（复用密钥）
- `captchaRequired` + `captchaUrl`：风控要滑块。**不要重试**（重试只会继续被拒），直接降级：
  隐藏 WebView 渲染章节页 → 仍不行 `startBrowserAwait(章节页, "标题", false)` 让用户拖滑块
- 登录接口返回 `{"captchaRequired":true,"purpose":"login"}`：密码登录前也要滑块。
  书源检测到就自动打开站点登录页（`startBrowserAwait(loginUrl, title, false)`），
  用户在里面过滑块并登录，WebView 关闭后 cookie 同步进 CookieStore，再读 `Authorization` 保存
- 触发风控的常见原因：指纹字段残缺（`webgl:null`/`uaData:null`）、连续错签名、缺 proof cookie 反复试、
  请求过快。测试时每个变体用新会话、间隔 ≥1 秒

## 禁忌

- ❌ 在规则里手写 JS 挑战求解 / 硬编码 `cf_clearance`（绑定 IP+UA，几十分钟过期，还会泄漏）
- ❌ 用无头浏览器自动化硬撞挑战（只会加深风控）
- ❌ 把 `loginCheckJs` 写成无条件弹窗（每个请求都弹，用户没法用）
- ✅ 能接受人工过一次验证的站点，`loginUrl + loginCheckJs` 是最省事、最稳的方案
