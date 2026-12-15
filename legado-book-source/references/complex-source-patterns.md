# 复杂书源的模式（从"大灰狼聚合"这类成品源里提炼）

适用场景：聚合多站点、多端（安卓/源阅/改版/轻阅读）、需要设置面板、慢接口、
或者正文/详情要拼大量信息。普通单站书源用不到，但下列模式抽出来都很有用。

参考对象：`shareBookSource.json`（🍅大灰狼聚合 5.11.14），约 15.8 万字符，
`jsLib` 32K、`loginUrl` 61K、`loginUi` 23 行。
它"单源多站"的聚合协议单独拆在 `aggregator-design.md`。

---

## 1. 书源变量当设置中心

书源自带一个字符串变量（Legado 的"书源变量"），成品源把它当 JSON 配置用：

```js
// jsLib
function getArguments(open_argument, key) {
    try { open_argument = JSON.parse(open_argument); }
    catch (e) { open_argument = { tab: "小说", server: host[0], sources: "全部", ... }; }
    return key ? open_argument[key] : open_argument;
}
function setArgument(key, value) {
    let o = getArguments(source.getVariable(), '');
    o[key] = value;
    source.setVariable(JSON.stringify(o));
    return JSON.stringify(o);
}
```

用法：
- `source.getVariable()` / `source.setVariable(json)` 读写
- 读的时候一律给默认值对象兜底（旧版本变量缺字段时不会炸）
- 设置改完可以 `java.refreshExplore()` 让发现页重新拉

## 2. 登录入口 = 控制台

`login(flag)` 一个函数干三件事：客户端调用（无参）、按钮调用（传 true）、以及首次初始化。

```js
function login(flag) {
    if (flag == undefined) {
        result = JSON.parse(source.getLoginInfo());     // 客户端调用：自己取已存表单
    } else {
        putLoginInfo(JSON.stringify(result));            // 按钮调用：先把表单存下来
    }
    if (flag && (!email || !password)) { java.toast("请先填写邮箱和密码"); return; }
    ...
}
```

- 按钮 `action: "login(true)"` —— 传参区分"用户主动点"和"客户端自动调"
- `putLoginInfo` 是书源自己封装的（内部调 `source.putLoginInfo`），失败不会中断
- 23 行 `loginUi` 里除了登录，还有注册/退出/用户后台/书源设置/检测登录/版本日志，
  每个按钮一个函数，`style` 让它们排成 2~3 个一行
- **开关型按钮**（如"显示旧版发现页"）：

```js
function fxyjr() {
    if (getArgument('fxyjr') != 'on') { setArgument('fxyjr', 'on'); java.longToast('显示旧版发现页'); }
    else { setArgument('fxyjr', 'off'); java.longToast('显示新版发现页'); }
    try { java.refreshExplore(); } catch (e) {}
}
```

## 3. 客户端能力探测（多端兼容的关键）

不同客户端暴露的 `java.*` API 不一样。成品源用"试探调用"识别环境：

```js
function checkEnv() {
    try { java.qread(); return "轻阅读"; } catch (e) {}
    try {
        if (typeof java.reLoginView == 'function') return "改版";
        new Packages.io.legato.kazusa.utils.TimeoutCancellationException('');
        return "改版";
    } catch (e) {}
    try { java.deviceID(); return "苹果"; } catch (e) {}   // 源阅
    if (typeof source.loginUi == 'function') return "安卓";
    return "改版";
}
```

典型差异：
- 安卓有 `java.androidId()`，源阅有 `java.deviceID()`
- `java.reLoginView` / `java.upLoginData` 只在部分实现里有（我们的"记住登录"开关就依赖它）
- `book.imageStyle`、`book.type` 的可选值也分平台（安卓 8/32/64，iOS 0/1/2）

书源里的写法：能力探测 + try/catch 降级，**不要假设某个 API 一定存在**。

## 4. 多线路 failover

成品源维护 `host[]` 线路表，请求失败就换线路，并把当前线路写回变量：

```js
try { data = JSON.parse(java.ajax(base_url + url, { op })); }
catch (_e) {
    for (var i = 0; i < host.length; i++) {
        if (host[i] === base_url) continue;
        try {
            data = java.ajax(host[i] + url, { op });
            JSON.parse(data);
            setArgument("server", host[i]);
            cookie.setCookie(host[i], cookie.getCookie(base_url));   // 迁移登录态
            java.longToast("线路故障，已自动切换到：" + host[i]);
            break;
        } catch (_e2) { continue; }
    }
}
```

要点：换线路后**迁移 cookie**、写回配置、给用户一条 toast，否则用户不知道为什么突然好了。

## 5. 本地抓取 + 云端解析（proxy 模式）

有些站必须"浏览器样"地抓 HTML（反爬/CDN），但解析逻辑放在聚合后端。成品源的做法：

```js
let proxy = getArguments(source.getVariable(), "proxy");
if (url != "" && proxy == "本地") {
    let html = java.ajax(url);                      // 本地网络抓原始页
    if (html.includes("Just a moment...")) {        // CF
        cookie.removeCookie(host);
        html = java.startBrowserAwait(url, "需要真人验证").body();
    }
    let op = JSON.stringify({ method: "POST", body: { html: html } });
    data = java.ajax(`${base_url}/catalog?...` + `,${op}`);   // 交给后端解析
}
```

这就是"本地请求 + 服务端解析"的分工：书源只负责取字节，解析/缓存/合并交给服务端。

## 6. 把状态塞进伪 URL

Legado 的书 → 章 pipeline 只传 URL，成品源用 `data:` 伪 URL 携带结构化状态：

```js
let payload = java.base64Encode(JSON.stringify({ book_id, sources, tab, url }));
`data:;base64,${payload},{"type":"qingtian"}`
```

后续规则里（`ruleBookInfo.init`/`tocUrl`/`chapterUrl`）再解码：

```js
let res = JSON.parse(java.hexDecodeToString(result));
```

配合 `bookUrlPattern` 只匹配真实详情页，`data:` 链接不会误判。
注意：这类写法强依赖某个客户端的编码行为，跨端要自己验证。

## 7. 跨规则传值

- `java.put(key, value)` / `java.get(key)`：同一本书流程内传（例：`java.put('book_id', ...)`）
- `book.getVariable('custom')` / `book.setVariable(...)`：存"书籍变量"（用户在详情页右上角编辑）
- `book.setUseReplaceRule(false)`：避免全局替换规则破坏富文本详情

## 8. 富文本详情页（intro 当信息面板）

`ruleBookInfo.intro` 不只是简介，可以拼一个状态面板：

```js
let info = `
    📡 当前服务：${base_url}
    🔑 ${loginStatus}          // 调 /get_avatar 拿昵称
    🏷 数据来源：${sources}
    📖 阅读至：${book.durChapterTitle}
`;
```

配套：`canReName: "1"` 让书名可改；`book.type`/`book.imageStyle` 按平台设置。
好处是用户一进详情页就能看到"登录没有/用的哪条线/读到哪"，少一半"为什么不能用"的提问。

## 9. 错误与提示要分级

- `java.log(...)`：调试信息，用户看不见
- `java.toast(...)`：轻提示
- `java.longToast(...)`：需要用户看清（登录结果、线路切换、验证提示）
- 后端内部错误（如 `runtime error: invalid memory address`）**只记日志、不要弹**，
  否则用户被一堆看不懂的报错劝退

## 10. 慢源与 cookie 的字段配置

- `respondTime: 180000`：单次响应超时放宽到 3 分钟（聚合源常见）
- `enabledCookieJar: false` + 每个请求手动带 `cookie: cookie.getCookie(base_url)`：
  多线路/多域名时更可控，避免 cookie 串到别的域名
- `bookSourceUrl` 可以是非 URL 的身份串（如 `大灰狼融合VIP5.0`），只要所有真实 URL 都是绝对地址、
  `bookUrlPattern` 能匹配详情页即可

## 11. 成品源也踩的坑（对照检查）

- `startBrowserAwait(...).body()` 默认会走 OkHttp 重取；只有确认 cookie 能复用时才这样写，
  否则要传 `false` 拿 WebView 的 DOM
- 到处 `try/catch`，但**关键失败要 toast**，静默失败最难查
- 反引号模板字符串、解构、`Object.fromEntries` 在部分 Rhino 版本会炸，能用 ES5 就用 ES5
- `loginUi` 的按钮全部带 `style`（`layout_flexBasisPercent: 0.4` 一行两个、`1` 整行），
  否则渲染成列表项，用户看不出"按了"

## 12. 账号面板与运维按钮

登录页除了登录，还能做成"运维台"：

| 按钮 | 实现 |
| --- | --- |
| 检测网络 | `java.ajax(server + '/health')`，用耗时分级 toast：<1s 优良、1–2s 一般、2–5s 堪忧、>5s/失败 建议换线 |
| 检测登录 | POST `/user_api`（带 cookie），把昵称/邮箱/密钥（打码）/注册时间/今日阅读/累计阅读/在线设备/VIP/封禁拼成 ASCII 卡片 toast |
| 清设备 | POST `/clear` 踢掉在线设备，再 `checkStatus()` 复查 |
| 注册 / 会员 / 后台 | 一律 `java.startBrowserAwait(url, "标题")`，把复杂表单交给网页 |
| 退出登录 | **遍历 host[] 逐个清 cookie**——登录时 token 同步到了所有线路，只清当前线路会"换了线路还登着" |

VIP 文案也是算出来的（`vip_end_time` → 已过期 / 剩余 N 天 / 永久 / 未开通），
比后端直接返回一句话更细。

## 13. 发现页做成仪表盘

`exploreUrl` 不只能返回 `标题::url` 多行，还能返回 **ExploreKind JSON 数组**：

```json
[
  {"title":"字数","type":"select","chars":["不限","30万字以上"],"default":"不限",
   "action":"setArgument('word','30万字以上'); java.refreshExplore()"},
  {"title":"番茄","url":"https://backend/get_discover?source=番茄&page={{page}}",
   "style":{"layout_flexGrow":1,"layout_flexBasisPercent":0.45}},
  {"title":"登录书源","type":"button","action":"login(true)"}
]
```

字段（`ExploreKind.kt`）：`title`、`url`、`type`（url/text/button/toggle/select）、
`action`、`chars`、`default`、`viewName`（可写 JS 动态标题）、`style`（flex 布局）。

成品源的做法：
- 顶部一排**筛选器**（平台/字数/状态/排序），点击写回书源变量并 `java.refreshExplore()`
- 分类卡片从后端 `/discovestyle?source=&source_type=&tab=` 拉，按 flex 百分比一行两个
- 过滤条件以 `selected_items=` 追加到分类 URL（`fq_word_filter` 等映射表）
- 按 tab 提供不同的源列表（小说 40+ 个、听书 5 个、漫画 10 个、短剧 5 个）

## 14. 内置 HTML 页面（教程 / 更新日志）

不需要外部托管，直接构造 HTML 再 base64 打开：

```js
let html = `<html>…完整的页面…</html>`;
java.startBrowser('data:text/html;base64,' + java.base64Encode(html), '书源教程');
```

成品源用它做「使用教程」和「更新日志」（带版本对比、下载按钮），
`startBrowser` 不阻塞，`startBrowserAwait` 可以等用户看完。

## 15. 远程 HTML 设置中心

设置项太多时，登录表单放不下，可以做一个真正的设置页：

1. 拉后端 `/source-settings` 的 HTML
2. 把当前书源变量注入页面（替换 `let state = parseInitialState();` 这一行）
3. 相对路径补成绝对地址
4. `java.startBrowserAwait('data:text/html;base64,' + base64(页面), '设置', false)`
   —— `false` 才会返回用户在页面里改完后的 DOM
5. 解析返回的 DOM/表单值 → `setArgument(...)` 写回 → 需要时同步 cookie

关键点：设置**仍存在书源变量里**，HTML 只是界面，换客户端也不会丢配置。

## 16. 书源自更新

- 书源里写死 `localVersion`（注释"切勿修改，否则影响更新的识别"）
- 更新日志页里对比云端最新版本，需要更新时渲染下载按钮
- 按钮用 deep link 直接导入：`yuedu://booksource/importonline?src=<编码后的 raw 地址>`
- 教学页/更新页都用第 14 节的 `data:text/html` 打开

## 17. 多模式（小说/听书/漫画/短剧）

一个源覆盖四种内容，靠 `tab` 分流：

- 搜索键前缀：`x:`/`t:`/`m:`/`d:` 分别代表小说/听书/漫画/短剧
- 结果与详情按 `tab` 设置 `book.type`（安卓 8/32/64，iOS 0/1/2）和 `book.imageStyle`
- 听书：后端返回 `book_tts`/音色列表，用户用"书籍变量"填编号切音色
- 短剧/视频：`java.startBrowser(video_url, title)` 直接拉起播放器

这就是"一个书源什么都能读"的代价：分支极多，维护成本高，单站书源别学。

## 18. 设备证明 + 逐请求签名（纯 JS 密码学）

站点把接口守卫升级成「浏览器证明 + 每请求 HMAC 签名」时的成品源写法（详见
`references/browser-proof-and-signing.md`）：

- 书源变量存设备密钥与 `requestSecret`（cookie 兜底）：`{d,x,y,s,off}`
- 正文规则自己 `java.ajax(url + ',{"headers":…}')`：先完成 `register → challenge → verify`
  （ECDSA P-256 签 challenge），再对每个 `/book/*` 请求带 `X-Browser-Proof-Time/Nonce/Signature`
- 状态机自愈：`browserProofRequired` 重做证明（复用密钥）、`403 请求无效` 暖首页换令牌、
  `captchaRequired` 不重试直接降级 WebView/浏览器
- 密码学用纯 ES5 内联进 JSON（SHA-256/HMAC/P-256 Montgomery + Jacobian + RFC 6979），
  同时兼容 Rhino（无 WebCrypto）与 iOS 源阅（无 Java 类）
- `chapterUrl` 保持 HTML 页（顺带续期短命令牌），不直连接口——签名只能由正文规则带
