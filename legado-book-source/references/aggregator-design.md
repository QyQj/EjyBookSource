# "单源多站"聚合是怎么做的（拆解大灰狼聚合）

目标：**只装一个书源，搜索却能出多个站点的结果**。这不是 Legado 原生能力，而是
"薄客户端 + 协议 + 自建后端"：真正的抓取在服务端，书源只负责按协议转发和展示。

与 Legado 原生多源搜索的区别：

| | Legado 原生多源搜索 | 单源聚合 |
| --- | --- | --- |
| 书源数量 | N 个 | 1 个 |
| 搜索 | 客户端并发请求 N 个源 | 客户端请求 1 个后端，后端并发 N 个上游 |
| 合并/去重 | 客户端展示，基本不合并 | 后端统一 schema + 合并 |
| 维护 | 每个源各自维护 | 适配器集中在后端 |
| 单点 | 无 | 后端挂了全挂 |

---

## 1. 身份三元组：`(source, book_id, tab)`

聚合后同一个 `book_id` 在不同站点会撞车，所以**每条数据必须带来源**：

- 书目：`(source, book_id, tab)`，`tab` 区分 小说/听书/漫画/短剧
- 章节：`(source, book_id, item_id)`

书源侧把这三元组编进 URL 一路带下去（见第 3 节），后端每个端点都靠它路由到对应适配器。

## 2. 后端协议（从成品源反推）

统一响应：`{code, msg, data}`，`code=0` 为成功（注意不是 200）。

| 端点 | 方法 | 关键参数 | 用途 |
| --- | --- | --- | --- |
| `/search` | GET | `title, tab, source, page, disabled_sources` | 搜索；`source=全部` 表示全平台并发 |
| `/discovestyle` | GET | `source, source_type, tab` | 发现页分类（男频/女频等） |
| `/detail` | GET/POST | `book_id, source, tab, variable` | 详情；`POST {html}` 是"本地抓取+云端解析"模式 |
| `/catalog` | GET/POST | `book_id, source, tab, variable` | 目录 |
| `/content` | POST JSON | `{html,item_id,source,tab,tone_id,variable,...}` | 正文；`html` 用于云端解析本地抓的页面 |
| `/get_avatar` | GET | header `cookie` | 登录态/昵称 |
| `/add_book_to_book_shelf` 等 | POST | 书籍 JSON | 跨站书架同步 |
| `/chapter_review_svg`、`/fanqie_comment` 等 | GET | `book_id,item_id,source` | 段评/章评富文本 |

统一书目 schema（`ruleSearch`/`ruleBookInfo` 直接用）：

```json
{
  "book_name": "", "author": "", "abstract": "", "thumb_url": "",
  "category": "", "word_number": "", "status": "", "score": "", "tags": "",
  "last_chapter_title": "", "last_chapter_update_time": "", "first_pass_time": "",
  "source": "番茄", "book_id": "...", "tab": "小说", "toc_url": ""
}
```

`source` 字段就是"结果来自哪个站"，客户端把它拼进书名展示。

## 3. 书源侧：把身份编进 URL

Legado 的 书 → 章 流程只传 URL，所以成品源用 **`data:` 伪 URL** 承载状态：

```js
// ruleSearch.bookUrl
let payload = java.base64Encode(JSON.stringify({ book_id, sources, tab, url }));
`data:;base64,${payload},{"type":"qingtian"}`
```

后续规则里解回来：

```js
let res = JSON.parse(java.hexDecodeToString(result));   // 成品源写法
// 更稳的写法：自己 base64 解码
```

- `ruleBookInfo.init` / `tocUrl` / `chapterUrl` 都按这个套路取 `book_id`、`source`、`tab`
- 跨规则再配合 `java.put('book_id', ...)`
- `bookUrlPattern` 只匹配**真实站点**的详情页，`data:` 不会被当成书

这是整个聚合书源能成立的关键：**URL 就是能力令牌**。

## 4. 搜索/发现里的"聚合"语义

- `source=全部`：后端并发查所有适配器，逐行带回 `source`
- `disabled_sources`：用户在设置里禁用的站，后端跳过
- 发现页**不能**用"全部"：成品源注释写了"发现页必须落到一个真实平台，否则选择器会显示番茄但实际仍是全部"
- 展示：`书名 [来源]`、`{{$.source}} {{$.last_chapter_title}}`

## 5. 后端职责（自己搭时的分工）

```
client(书源) ──HTTP──> 聚合后端 ──adapter──> 站点A / 站点B / 站点C ...
                       ├─ 统一 schema 转换
                       ├─ 搜索并发 + 超时 + 部分失败容忍
                       ├─ 去重/合并（书名+作者+来源）
                       ├─ 缓存（详情/目录/正文）+ 线路选择
                       └─ cookie 池 / 限速 / 重试
```

适配器接口（最小集）：

```
search(key, page, tab)          -> [{book_id, book_name, author, abstract, ..., source}]
detail(source, book_id, tab)    -> {book_id, book_name, ..., toc?}
catalog(source, book_id, tab)   -> [{item_id, title, index}]
content(source, book_id, item_id)-> {content, title}
discover(source, tab, category) -> {list: [...]}
```

一个最小 Node 实现（真·骨架）：

```js
const adapters = { a: require('./adapters/a'), b: require('./adapters/b') };

app.get('/search', async (req, res) => {
  const { title, page = 1, tab = '小说', source = '全部' } = req.query;
  const ids = source === '全部' ? Object.keys(adapters) : [source];
  const settled = await Promise.allSettled(ids.map(id =>
    withTimeout(adapters[id].search(title, page, tab), 3000)));
  const list = settled.flatMap((r, i) =>
    r.status === 'fulfilled' ? r.value.map(v => ({ ...v, source: ids[i], tab })) : []);
  res.json({ code: 0, data: list });        // code=0 表示成功
});

app.get('/content', async (req, res) => {
  const { source, book_id, item_id } = req.query;
  const c = await adapters[source].content(book_id, item_id);
  res.json({ code: 0, data: { content: c.content } });
});
```

## 6. 书源侧最小配置（对接自己的后端）

```json
{
  "bookSourceName": "我的聚合",
  "bookSourceUrl": "https://my-aggregator.example",
  "searchUrl": "/search?title={{key}}&page={{page}}&tab=小说&source=全部",
  "ruleSearch": {
    "bookList": "$.data",
    "name": "$.book_name",
    "author": "$.author",
    "kind": "{{$.source}}",
    "bookUrl": "@js:...把 (source,book_id,tab) 编成 data: URL..."
  },
  "ruleBookInfo": { "init": "@js:...解码...", "name": "$.book_name", "tocUrl": "@js:..." },
  "ruleToc": { "chapterList": "$.data", "chapterName": "$.title", "chapterUrl": "@js:..." },
  "ruleContent": { "content": "@js:..." }
}
```

## 7. 成本与风险（决定要不要做）

- **单点**：后端挂全站挂；成品源用 `host[]` 8 条线路兜底，本身就是信号
- **风控**：抓取 IP 在服务端，被封要换 IP/池化；客户端 IP 反而不重要
- **合规**：不要把个人书源绑到别人的私有后端（数据过别人服务器、随时失效、可能夹带广告）
- **维护**：每个上游改版都要改适配器，聚合源体积会指数增长（大灰狼 15.8 万字符）
- **VIP/登录**：各站凭证都得在后端管理，比单站复杂一个量级

## 8. 什么时候值得聚合

值得：想要"一个源搜全网"、跨站书架/进度同步、统一 TTS/评论、给多人共用。

不值得：只是一两个站——Legado 原生多源搜索已经够用，单站书源更稳、更透明、更好维护。

## 9. 检查清单（做聚合前）

- [ ] 每个上游都有稳定适配器（能用单站书源跑通）
- [ ] 统一 schema 字段齐（尤其 `source`/`book_id`/`tab`/`item_id`）
- [ ] 身份编码/解码在详情、目录、正文三处都验证过
- [ ] 部分上游超时不会拖垮整体（`Promise.allSettled` + 超时）
- [ ] 有 `source=全部` 和 `disabled_sources` 的语义
- [ ] 后端多线路 + 书源侧 failover 迁移 cookie
- [ ] 明确告知用户：数据经过你的服务器
