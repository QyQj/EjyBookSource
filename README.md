# EjyBookSource

Legado (阅读 3.0) 书源仓库。

## 书源列表

| 名称 | 文件 | Raw 订阅链接 |
| --- | --- | --- |
| 00小说网 (`23.224.90.121`) | `00shuge.json` | https://raw.githubusercontent.com/QyQj/EjyBookSource/main/00shuge.json |
| 书海阁 (`book.washai.net`) | `shuhaige.json` | https://raw.githubusercontent.com/QyQj/EjyBookSource/main/shuhaige.json |

## 书海阁（book.washai.net）

正文不在章节 HTML 里，而是页面加载后由 JS 调 `/book/queryReadPage` 拿 JSON；
书源用 `@js:` 规则自动取令牌、调接口、取 `contentHtml`，不需要浏览器渲染。

### 站点已启用 Cloudflare 托管质询

纯 HTTP 请求（包括 Legado 自己的 OkHttp）现在会拿到：

```
HTTP/1.1 403 Forbidden
Cf-Mitigated: challenge
```

挑战是 JS 算出来的，`cf_clearance` 只能由真实浏览器获得。书源为此加了两处：

1. **`loginUrl`** — 书源菜单点「登录」，内嵌浏览器打开站点，过一次验证（需要时点一下）。
   Legado 会把 WebView 的 cookie 写进 CookieJar，`cf_clearance` 虽然是 HttpOnly，
   Android WebView 的 `getCookie` 仍会返回它；之后所有请求自动带上。
2. **`loginCheckJs`** — 每个响应都会检查是不是挑战页；是的话自动拉起同一个内嵌浏览器，
   过完验证后重新请求并替换响应。`cf_clearance` 通常几十分钟过期，靠这个自愈。

### 注意事项

- `cf_clearance` 绑 **IP + UA**：书源 `header` 里的 UA 就是登录 WebView 的 UA
  （Legado 会同步），**不要在登录后修改 UA**，否则验证立刻失效。
- 站点限速约 1 次/秒，连续快速翻页可能触发 `429`，等十几秒即可。
- 若换网络（切 Wi-Fi/流量）导致 IP 变化，`cf_clearance` 会失效，重新点「登录」过一次验证即可。
- 书源里的 JSON 已通过本地校验器跑过「搜索/详情/目录/正文」四段；Cloudflare 这段需要在设备上点一次验证。
