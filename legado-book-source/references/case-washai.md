# 案例复盘：书海阁 book.washai.net

一个"正文完全不在 HTML 里"的典型站点。整个过程分成侦察、写规则、验证、修复四段，
最终产物是 `QyQj/shuhaige-sourceread` 仓库里的 `booksource.json`。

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
