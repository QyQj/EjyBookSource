# EjyBookSource

本仓库发布 Legado 书源制作技能 **legado-book-source**，并附带一个示例书源目录 `shuhaige/`。

## legado-book-source

给定一个小说 / 漫画站点，分析它的正文是怎么来的，并产出能用的 Legado（阅读 3.0）书源；
也用来修一个「搜索能出、正文是空」的坏书源。要求产出**本地可复现的验证证据**，而不是"看着像能用"。

### 覆盖场景

| 类型 | 判定 | 做法 |
| --- | --- | --- |
| A 直出 | 章节页 HTML 里有正文 | 纯 `@css:` |
| B XHR/接口 | 容器是空壳，JS 里有 `fetch`/`$.ajax` | 接口地址 + `@js:` 取 JSON |
| B+ 设备证明/签名 | `browserProofRequired`、`X-Browser-Proof-*`、`/browser/proof/*` | 纯 JS ECDSA 挑战 + 逐请求 HMAC 签名 + 自愈状态机 |
| C 加密/混淆 | base64/密文/字体反爬 | `@js:` 解密 |
| D 需登录 | 401/1001、VIP | 登录脚本 + CookieJar + 请求头 |
| E 人机验证 | Cloudflare/Turnstile/瑞数/滑块 | `loginUrl` + 浏览器降级，人工过一次 |

此外还包括：令牌与守卫矩阵、限速测量、目录分页、阅读记录上报、登录表单（自标签开关/诊断/网页登录）、
多客户端兼容、书源变量、复杂源模式（多线路、发现页仪表盘、设置中心、自更新等）与单源多站聚合协议。

### 目录结构

```
legado-book-source/
  SKILL.md                         # 技能入口：判类型 → 侦察 → 写规则 → 验证 → 交付
  references/
    legado-rules.md                # Legado 规则语法、java API、CookieJar、校验器与真机差异
    site-recon.md                  # 抓包/丢头法/令牌三问/限速/签名拆解命令
    antibot.md                     # Cloudflare/Turnstile/瑞数/滑块与设备证明的识别与降级
    browser-proof-and-signing.md   # 设备证明 + 逐请求签名 + 纯 ES5 密码学完整打法
    case-washai.md                 # 书海阁完整复盘（含 2026-12 浏览器证明升级实录）
    complex-source-patterns.md     # 成品源进阶模式 18 类
    aggregator-design.md           # 单源多站聚合协议与最小后端
  assets/
    booksource.template.json       # 书源骨架
    legado-check.mjs               # 本地校验器（真实请求 + @js:/@css:/@json: 求值）
    css_eval.py                    # bs4 CSS 求值器
shuhaige/                          # 示例书源（shuhaige.json）及其说明
```

### 使用方式

1. 把 `legado-book-source/` 放到技能目录（例如 `~/.dsh/skills/legado-book-source/`），让 agent 加载
   `SKILL.md`；或在对话里直接按 `SKILL.md` 的流程执行。
2. 校验器依赖 `node`（≥18）、`curl`、`python` + `beautifulsoup4`，直接打真实站点跑规则：

```bash
node legado-book-source/assets/legado-check.mjs booksource.json search "关键词"
node legado-book-source/assets/legado-check.mjs booksource.json info   <书籍URL>
node legado-book-source/assets/legado-check.mjs booksource.json toc    <目录URL>
node legado-book-source/assets/legado-check.mjs booksource.json all    <书籍URL>   # 详情→目录→正文
node legado-book-source/assets/legado-check.mjs booksource.json from   <书籍URL> --index 3
```

合格线：各阶段 `✓ 200`，章节数与站点一致，正文长度对得上，`--json` 能拿到结构化结果。

### 交付物

- `booksource.json`（Legado 书源数组）
- `README.md`：站点接口事实表 + 规则原理 + 已知限制 + 可复跑的回归命令
- 验证证据：离线单测（模拟 Legado + 模拟服务端验签）与真站校验结果
