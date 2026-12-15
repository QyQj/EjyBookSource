# Legado 规则与运行时事实（依据安装包源码核对）

来源：Legado 3.0（`gedoor/legado` 系，含 `HapeLee/legado-with-MD3` 分支）的
`BaseSource.kt`、`AnalyzeRule.kt`、`AnalyzeUrl.kt`、`JsExtensions.kt`、`CookieManager.kt`、
`HttpHelper.kt`、`StrResponse.kt`，以及社区规范文档。**不是凭记忆写的**，与实际行为对齐。

---

## 1. 规则前缀

| 前缀 | 引擎 | 说明 |
| --- | --- | --- |
| `@css:` / 无前缀 | jsoup | `sel@text` / `@html` / `@ownText` / `@all` / `@attr`；支持 `:contains(文字)`、`:has()`、`:not()`、`:matches(正则)` |
| `@XPath:` | JsoupXpath | `//div[@id='x']/text()` |
| `@json:` | JsonPath | `$.data.list[*].name` |
| `@js:` | Rhino | 整条规则就是代码；**不能被 `||` 拆**（代码里的 `|| ""` 会被当分隔符） |
| `@put:` / `@get:` | 变量 | 存/取 book/chapter 级变量 |

组合：
- `||` 回退（左侧空就试右侧），**不支持 `@js:`**
- `&&` 拼接
- `##正则##替换` 净化，**Java 正则**，分组引用 `$1`；只写 `##正则` 表示删除
- `<,{{page}}>` 等分页写法

## 2. `header` 字段（全局请求头）

`BaseSource.getHeaderMap()` 的行为：

1. `header` 是 JSON 字符串 → 直接解析；
2. 以 `@js:` 或 `<js>` 开头 → **用 evalJS 求值**，把返回值当 JSON 解析；
3. 解析失败只打日志，不中断请求；
4. 最后补 `User-Agent`（若没写）。

**关键**：`header` 的 JS 运行在 `BaseSource.evalJS` 里，绑定是

| 绑定 | 实际值 |
| --- | --- |
| `java` | **BaseSource 本身**（`getKey`/`login`/`put`/`get`/`evalJS`…）——**没有 `ajax`** |
| `cookie` | `CookieStore`（`getCookie(url)` / `getKey(url,key)`） |
| `cache` | `CacheManager` |
| `baseUrl` | 书源的 key（即 `bookSourceUrl`） |

所以 `header` 里只能读 cookie/拼字符串，**发网络请求会递归**（内层请求又要求 header）。

## 3. 规则里的 `java`（正文/目录/详情/搜索规则）

`AnalyzeRule : JsExtensions`，绑定：`java`(=AnalyzeRule)、`cookie`(=CookieStore)、`cache`、
`source`、`book`、`result`、`baseUrl`、`chapter`、`title`、`src`、`nextChapterUrl`、`fromBookInfo`。

常用 API（`JsExtensions.kt` 的签名）：

```js
java.ajax(url)                       // 返回 String（body），内部走 AnalyzeUrl，认 URL 选项
java.ajax(url, callTimeout)          // 毫秒
java.ajaxAll(urlList)                // StrResponse 数组（.body 属性 / .body() 都能取）
java.connect(url)                    // StrResponse
java.connect(url, headerJson)        // StrResponse，headerJson 是 JSON 字符串
java.connect(url, headerJson, timeout)
java.get(url, {"k":"v"})             // Jsoup 的 Connection.Response，绕开 AnalyzeUrl 的 cookie jar
java.post(url, body, headers)
java.getCookie(tag)                  // tag 一般是 URL；返回 "k=v; k2=v2"
java.getCookie(tag, key)             // 只取某个 key
source.get(key) / source.put(key, v) // 书源变量（持久化）；部分客户端没有，访问要 try/catch + cookie 兜底
java.randomUUID()                    // 没有 WebCrypto 时当随机源
java.base64Encode/Decode、md5Encode、encodeURI…
```

`StrResponse` 同时有属性和方法：`r.body`、`r.body()`、`r.url`、`r.headers()`、`r.code()`。

**4xx 不会抛异常**：`newCallResponse(retry)` 只在失败时重试 `retry` 次，最后把响应原样返回。
所以 `403 {"code":403}` 的 body 会真的进到规则里，`@js:` 可以先解析再决定重试——这是
"令牌过期自愈"能成立的前提。

## 4. URL 选项（写进规则字符串里）

```
url,{"method":"POST","body":"a=1","charset":"gbk","headers":{"X":"1"},"retry":2,"webView":true,"type":"base64"}
```

`AnalyzeUrl` 会从最后一个 `,{` 处切开，把 `headers` 合进请求头（**优先于书源 header**），
并支持 method/body/charset/retry/webView/dnsIp/js。`java.ajax` 同样认这套。

细节：

- `java.ajax(url, {headers})` 实际是 `AnalyzeUrl(url, source)`：先取书源全局 `header` + 登录头，
  再用 options 里的 `headers` 覆盖同名项；`CookieJar` 自动合并（jar 在前，显式 `Cookie` 覆盖同名）
- POST JSON 要同时给 `"method":"POST"`、`"body": JSON.stringify(obj)`、`"headers":{"Content-Type":"application/json"}`；
  body 是 JSON 时 `AnalyzeUrl` 不会拆成表单字段，而是原样 `post(body)`（实测可用）
- 需要逐请求签名时（`METHOD\npath?query\nts\nnonce`）：在正文/目录规则里自己 `java.ajax` 并传签名头，
  别指望全局 `header`（它拿不到 URL）

## 5. `enabledCookieJar`

- `AnalyzeUrl` 请求前会加内部标记头 `CookieJar`，OkHttp 网络拦截器据此：
  - 请求前把 `CookieStore` 里该域名的 cookie 合并进 `Cookie`（显式 `Cookie` 优先）
  - 响应后解析 `Set-Cookie`：**带 `Max-Age`/`Expires` 的持久 cookie** 写库；
    会话 cookie 放内存
- 读取用 `cookie.getKey(url, key)` / `java.getCookie(url, key)`，域名按二级域匹配

含义：**不给 `enabledCookieJar: true`，就存不住令牌**；而会话 cookie 重启 App 后消失。

**`cookie.setCookie(url, cookieStr)` 是整条替换该域 cookie**（`CookieStore.replaceCookie` 才合并），
所以往 CookieJar 写一个值之前，先读 `cookie.getCookie(url)` 合并再写，否则会把 token/Authorization 冲掉：

```js
function setCookieMerged(name, value) {
    var cur = ""; try { cur = cookie.getCookie(ROOT) || ""; } catch (e) {}
    var parts = cur ? String(cur).split(";") : [], out = [], done = false;
    for (var i = 0; i < parts.length; i++) {
        var s = String(parts[i]).replace(/^\s+|\s+$/g, "");
        if (!s) continue;
        var eq = s.indexOf("="), k = eq > 0 ? s.substring(0, eq) : s;
        if (k === name) { if (value !== "") out.push(name + "=" + value); done = true; }
        else out.push(s);
    }
    if (!done && value !== "") out.push(name + "=" + value);
    try { cookie.setCookie(ROOT, out.join("; ")); } catch (e) {}
}
```

另外 `CookieStore` 只存 `k=v` 字符串、不存过期时间：**过期 cookie 会一直留在 jar 里**，
直到服务端拒绝（`403 请求无效` 之类），所以规则里必须留「刷新令牌后重试」的自愈路径。

## 5.5 登录相关字段的写法（很容易踩）

| 字段 | 类型 | 前缀 |
| --- | --- | --- |
| `loginUrl` | URL | 无；相对地址会拼到 `bookSourceUrl` |
| `loginUi` | JSON 或 JS | 支持 `@js:` / `<js>`（`SourceLoginViewModel` 里判断） |
| `loginCheckJs` | **裸 JS** | **不能带 `@js:`**！WebBook 直接 `evalJS(checkJs)`，带了就是语法错误 |
| `header` | JSON 或 JS | **必须** `@js:` / `<js>` 才会当 JS 求值 |
| `ruleSearch.*` 等规则字段 | 规则串 | 需要 `@js:` 前缀 |

`loginCheckJs` 的绑定是 `AnalyzeUrl`（`: JsExtensions`）：`result`（StrResponse）、`baseUrl`、
`java.ajax/connect/startBrowserAwait`、`cookie`、`page`、`key`。它会在搜索/发现/详情/目录/正文
**每个响应**之后执行，返回值必须是 `StrResponse`。

## 5.6 登录：`loginUrl` / `loginUi` / `login()`

**模式由 `loginUi` 决定**（`SourceLoginViewModel.initialize`）：

| `loginUi` | 模式 | `loginUrl` 的含义 |
| --- | --- | --- |
| 空 | Web | **登录页 URL**，直接开 WebView 让用户登录，页面 cookie 自动进 CookieStore |
| 非空 | Form | **登录脚本**（`getLoginJs()` 把整个 `loginUrl` 当 JS，需 `@js:` 前缀），页面不打开 |

`loginUi` 是一个 **RowUi 数组**（`GSON.fromJsonArray<RowUi>`）。社区通用写法是
**`name` 同时当标签和取值 key**（参考大灰狼等源），`viewName` 可以省略：

```json
[
  {"name":"邮箱或用户名","type":"text"},
  {"name":"密码","type":"password"},
  {"name":"记住登录","type":"toggle","default":"true"},
  {"name":"网页登录","type":"button","action":"webLogin()"}
]
```

- 表单值 `result` 的 key 就是这个 `name`（中文也行），脚本里 `result.get("邮箱或用户名")` / `result["邮箱或用户名"]` 都能取
- `viewName` 是可选标题，用**单引号包住的字面量**（长度 3..19 才会被当标题），否则会被当 JS 求值
- 按钮的 `action` 会和登录脚本拼在一起执行（`loginJs + "\n" + action`），能调用脚本里定义的函数
- **按钮/登录必须有可见反馈**：`java.log` 只进调试日志，界面毫无动静；要用
  `java.toast(msg)` / `java.longToast(msg)`。登录面板会盖住短 toast，建议用 `longToast` 并加前缀
  （如 `【源名】`），方便和客户端原生提示区分
- **不同客户端调用 `login()` 时传参不一样**：有的把表单放在 `result`，有的**什么都不传**
  （只在调用前 `putLoginInfo` 存起来）。取值顺序应为
  `result` → `JSON.parse(source.getLoginInfo())` → 按表单顺序取前两个非空值
- **按钮想要"按下去有反馈"，必须给 `style`**：社区参考源里 16 个按钮全部带
  `"style": {"layout_flexGrow": 1, "layout_flexBasisPercent": 0.4}`，这样按钮会被排成 flex 子项
  （一行 2~3 个）并渲染成真正的按钮控件（有按压态/水波纹）；不写 `style` 会退化成整行列表项，
  点下去看不出任何变化。想要整行大按钮就写 `"layout_flexBasisPercent": 1`。
- **开关状态别只存表单**：`java.upLoginData` 不是所有客户端都有，只靠它会出现
  "每点一次都提示已关闭"（状态永远回到默认值）。稳妥做法是写三处、读时自己存的优先：
  `source.put(k,v)` → `cookie.setCookie` → 表单值；写的时候三个都 try 一遍。
  标注是否真的保存成功（`saved` 标志），没保存成功要告诉用户。
- **`toggle` 在部分客户端会退化成普通按钮**（没有开关状态）。社区源（大灰狼）23 行登录 UI 里
  一个 `toggle` 都没有。要做"可勾选"的开关，用**自标签按钮**：
  - `viewName` 写成**JS 表达式**（不带引号）→ `resolveTitle()` 会 `evalJS(loginJs + "\n" + viewName)`，
    所以可以返回 `☑ 记住登录` / `☐ 记住登录`
  - `action` 里用 `java.upLoginData({name: "1"})` 写回值，再 `java.reLoginView()` 重建界面，
    最后 `longToast` 报状态；两个 API 不存在时至少提示还在
  - 读值时兼容 `true/false/1/0/on/off` 和带勾的文案
  - 原生 `toggle` 的正确写法是 `"chars": ["☐ 关", "☑ 开"]`，能渲染时也有状态
- **自带一个「登录」按钮**（`action: login()`）比只依赖底部确认更可靠：按钮的 action 一定会带 `result`
- **带一个「诊断」按钮**，把 `result` 实际收到的 key/value 打出来（密码打码），
  这是排查"点了没反应/读不到输入框"最快的手段
- `loginUrl` 写裸 JS 即可（`getLoginJs()` 对非 `@js:`/`<js>` 的内容原样执行），
  这样在只认裸 JS 的实现里兼容性最好

`login()` 的运行环境（`BaseSource.evalJS`）：

| 绑定 | 值 |
| --- | --- |
| `java` | `SourceLoginJsExtensions`（`: RssJsExtensions : JsExtensions`）→ **有 `ajax`/`connect`/`startBrowserAwait`/`showBrowser`** |
| `cookie` | `CookieStore`（`getCookie(url)` / `getKey(url,key)` / `setCookie(url,str)`） |
| `source` | BaseSource 本身（`putLoginHeader` / `removeLoginHeader` / `putLoginInfo`） |
| `result` | 表单值，**`java.util.Map`**——Rhino 里 `result.username` 不一定拿得到，稳妥写法：`typeof result.get==="function" ? result.get(k) : result[k]` |

两个关键坑：

- **`cookie.setCookie(url, str)` 是整条替换**该域名的 cookie，不是追加。要保留别的 cookie（比如
  `novel_browser_token`）必须先 `getCookie` 合并再写。
- **`startBrowserAwait(url, title, refetchAfterSuccess=true)` 默认会用 OkHttp 重取**，返回的不是
  WebView 的 DOM。要拿渲染后的页面必须传 `false`：`java.startBrowserAwait(url, title, false)`。

`cookie.getKey(url,key)` 不是所有实现都有（有的只给 `cookie.getCookie(url)`），
稳妥写法是先试 getKey、失败再从 cookie 串里解析：

```js
function ck(key) {
    var v = ""; try { v = cookie.getKey(root, key) || ""; } catch (e) {}
    if (v) return v;
    var all = ""; try { all = cookie.getCookie(root) || ""; } catch (e) {}
    var parts = all.split(";");
    for (var i = 0; i < parts.length; i++) {
        var s = parts[i].trim();
        if (s.indexOf(key + "=") === 0) return s.substring(key.length + 1);
    }
    return "";
}
```

登录凭证的两种携带方式，建议都做：

```js
cookie.setCookie(ROOT, "Authorization=" + token);          // CookieJar 带
source.putLoginHeader(JSON.stringify({Authorization: token})); // 每个请求加头（getHeaderMap 会合并）
```

## 5.7 别漏了"站点行为"：阅读记录/进度上报

很多站点在章节页会自己调一个进度接口（例如 `POST /user/addReadHistory {bookId, preContentId}`）。
书源直接打接口时这些行为不会发生，用户会发现"站点的阅读历史/书架没有变化"。

做法：去站点的章节页 JS 里搜 `addReadHistory`、`readHistory`、`progress`、`report`，
抄它的 URL、参数和触发条件，然后在 `ruleContent` 的 `@js:` 里补一次：

```js
if (html && pair && data && data.preBookIndexId) reportHistory(pair[0], data.preBookIndexId);
```

要点：
- 只在**已登录**（有 `Authorization` cookie）时上报
- 参数照抄站点，包括它用的是"当前章"还是"上一章"的 id
- 用 try/catch 包住，上报失败不能影响正文

## 5.8 几个成品源常用但文档少写的 API

| API | 作用 | 备注 |
| --- | --- | --- |
| `source.getVariable()` / `source.setVariable(str)` | 读写"书源变量"（用户可在书源设置里编辑的 JSON 串） | 成品源拿它当设置中心，读时给默认对象兜底 |
| `java.put(k,v)` / `java.get(k)` | 规则间传值（AnalyzeRule 与 AnalyzeUrl 都有） | 例：目录规则里存 `book_id`，正文规则读 |
| `book.getVariable(k)` / `book.setVariable(k,v)` | "书籍变量"（详情页右上角可编辑） | 必须写在 `@js:` 规则里，变量名任意 |
| `book.setUseReplaceRule(false)` | 关掉全局替换规则 | 富文本详情/正文不想被净化时用 |
| `book.type` / `book.imageStyle` | 书籍类型、图片排版 | 不同客户端可选值不同（安卓 8/32/64，iOS 0/1/2） |
| `java.refreshExplore()` | 让发现页重新拉取 | 改完书源变量后调用 |
| `java.upLoginData({k:v})` + `java.reLoginView()` | 更新登录表单值并重建 UI | 自标签按钮/开关就靠它 |
| `java.getWebViewUA()` | 取 WebView 的 UA | 需要和浏览器 UA 一致时用（CF 场景） |
| `java.deviceID()` / `java.androidId()` | 设备号 | 源阅有前者、安卓有后者，所以要做能力探测 |
| `java.qread()` | 轻阅读专有 | 能力探测用 |

**客户端差异**：不同客户端暴露的 `java.*` 不一样，成品源普遍先探测再降级：

```js
try { java.qread(); return "轻阅读"; } catch (e) {}
try { if (typeof java.reLoginView == 'function') return "改版"; } catch (e) {}
try { java.deviceID(); return "苹果"; } catch (e) {}
return "安卓";
```

`startBrowserAwait(url,title)` 默认 `refetchAfterSuccess=true`，会用 OkHttp 再取一次；
要让浏览器过验证后直接返回渲染后的 DOM，必须写成 `startBrowserAwait(url, title, false)`。
成品源里两种写法都有——取决于它的 cookie 是否真的能被 OkHttp 复用。

## 6. 书源字段（常用的）

```json
{
  "bookSourceName": "", "bookSourceUrl": "", "bookSourceType": 0,
  "bookSourceGroup": "", "enabled": true, "enabledExplore": true,
  "enabledCookieJar": true, "bookUrlPattern": "https://sit/book/\\d+\\.html",
  "concurrentRate": "", "weight": 0, "customOrder": 0,
  "header": "@js:…", "searchUrl": "…", "ruleSearch": {}, "exploreUrl": "…",
  "ruleBookInfo": {}, "ruleToc": {}, "ruleContent": {}, "lastUpdateTime": 0
}
```

- `ruleExplore` 为空时，发现页会回退用 `ruleSearch`
- `searchUrl` 里 `{{key}}`/`{{page}}` 是模板；**中文不要依赖自动编码**，用 `@js:` + `encodeURIComponent`
- `exploreUrl` 是 `标题::/path?page={{page}}` 的多行文本（`\n` 分隔）
- `lastUpdateTime` 是毫秒时间戳

## 7. Rhino 的 ES5 约束

真机是 Mozilla Rhino，不是 V8。以下在浏览器/Node 里没事，在 Legado 里会挂：

- 箭头函数、`let`/`const`、模板字符串、解构、`for…of`、可选链 `?.`
- `Object.entries`、`Array.from`、`String.padStart`（新版本可能部分可用，别赌）

稳妥写法：`var` + 字符串拼接 + `function` + `for` 循环。JSON 处理用 `JSON.parse/stringify`。

**没有 WebCrypto、也没有 BigInt**：Rhino 里没有 `crypto.subtle`、`BigInt`；iOS 源阅也没有 Java 类
（`Packages.java.security` 只在 Android Legado 可用）。要 ECDSA/HMAC 只能纯 ES5 实现：
用 16-bit limb 数组做 Montgomery 乘法 + Jacobian 点运算 + RFC 6979 确定性 k，
完整清单、性能与自测方法见 `references/browser-proof-and-signing.md` 第 4 节。
`java.randomUUID()` 可当随机源（没有就退回 `Math.random()` + 时间做 SHA-256 种子）。

## 8. 本地校验器与真机的差异

`assets/legado-check.mjs` 按上面的事实实现，但：

| 项 | 校验器 | 真机 |
| --- | --- | --- |
| JS 引擎 | Node V8 | Rhino（ES5） |
| CSS | Python bs4 | jsoup（`@css:` 子集基本一致，极端选择器有差异） |
| `@json:` | 只支持 `$.a.b` / `[0]` / `[*]` | 完整 JsonPath（过滤表达式等） |
| `@XPath:` | 不支持 | 支持 |
| CookieJar | 内存简化版（`getCookie/setCookie/getKey` 都支持；`setCookie` 按整条替换） | 写库 + 会话内存 |
| URL 选项 | 支持 method/body/headers/`webView`（`webView` 返回空 body 走降级） | 完整（含 `webJs`、重试、dnsIp） |
| 规则内绑定 | `java.ajax`（含 POST JSON）、`source.get/put`、`java.randomUUID/longToast/startBrowserAwait` | 同名 API + WebView |
| WebView 降级 | 无（`webView:true` 返回空） | 有 |
| 并发限速 | 固定 1.2s 间隔 | `concurrentRate` + 服务端限速 |

所以：校验器通过 ≠ 真机一定通过（尤其 JS 语法和极端选择器），但**校验器失败 = 真机基本也会失败**，
足够用来定位 90% 的问题。
