# 站点侦察命令手册

目标：在 20 分钟内回答四个问题——正文从哪来、接口要不要令牌、要哪些请求头、限速多少。
下面命令以 Linux/macOS 的 bash 为准；Windows 用 Git Bash 同样可用。

```bash
BASE=https://example.com
UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
```

## 1. 抓页面（一定要带 Accept: text/html）

```bash
curl -sS -c jar.txt -o page.html "$BASE/book/123.html" \
  -H "User-Agent: $UA" -H "Accept: text/html,application/xhtml+xml" --compressed
```

顺手把响应头留下，`Set-Cookie` 往往就是令牌：

```bash
curl -sS -D headers.txt -o /dev/null "$BASE/" -H "User-Agent: $UA" -H 'Accept: text/html'
grep -i '^set-cookie' headers.txt
```

## 2. 判断正文是不是空壳

```bash
grep -oE 'id="[a-zA-Z]*(content|read|chapter|article)[a-zA-Z]*"' page.html
# 或者直接看可疑容器里有没有文字
```

空容器（`<div id="showReading"></div>`）→ 正文走 XHR。

## 3. 从 JS 里找接口

```bash
grep -oE '<script[^>]*src="[^"]*"' page.html | sed 's/.*src="//;s/".*//'
# 下载可疑的（reader_/book_/chapter_ 开头的）
curl -sS -o app.js "$BASE/javascript/pages/front/book_content_page.js" -H "User-Agent: $UA"

grep -oE 'url:\s*"/[^"]+"' app.js
grep -oE '"/[a-zA-Z0-9_/.-]*(query|read|chapter|content|api)[a-zA-Z0-9_/.-]*"' app.js
grep -nE '\.ajax\(|fetch\(|contentFormat|X-[A-Za-z-]+' app.js | head -30
```

带 `X-` 的自定义头、`contentFormat` 之类的参数名，经常就是守卫条件。

## 4. 裸请求接口：先看状态码

```bash
API="$BASE/book/queryReadPage?bookId=123&bookIndexId=456&contentFormat=html"
curl -sS -o resp.json -w "HTTP=%{http_code}\n" "$API" -H "User-Agent: $UA"
head -c 200 resp.json
```

| 状态 | 含义 | 下一步 |
| --- | --- | --- |
| 200 + 正常 JSON | 无守卫 | 直接写规则 |
| 200 + `{"code":xxx}` | 业务错误（VIP/参数） | 换正常章节再试 |
| 400 | 缺"XHR 标志"头 | 加 `X-Requested-With: XMLHttpRequest` 再试 |
| 403 | 令牌/Referer 校验 | 进第 5 步 |
| 429 | 限速 | 进第 7 步 |

## 5. 丢头法：只删一个头，看哪个是命门

先把浏览器里那个请求的头抄全（F12 → Network → 右键 Copy as cURL），再逐个删：

```bash
API='https://example.com/book/queryReadPage?...'
UA='...'; TOKEN='从 cookie 里拿'

run(){ desc="$1"; shift
  code=$(curl -sS -o /tmp/o -w "%{http_code}" "$API" -H "User-Agent: $UA" "$@" --compressed)
  printf "%-36s %s  %s\n" "$desc" "$code" "$(head -c 50 /tmp/o)"
}

run "全量"            -b "token=$TOKEN" -H "X-Browser-Token: $TOKEN" -H 'X-Requested-With: XMLHttpRequest' -H "Referer: $BASE/"
run "缺 Referer"      -b "token=$TOKEN" -H "X-Browser-Token: $TOKEN" -H 'X-Requested-With: XMLHttpRequest'
run "缺 X-Token"      -b "token=$TOKEN" -H 'X-Requested-With: XMLHttpRequest' -H "Referer: $BASE/"
run "缺 Cookie"       -H "X-Browser-Token: $TOKEN" -H 'X-Requested-With: XMLHttpRequest' -H "Referer: $BASE/"
run "缺 X-Requested"  -b "token=$TOKEN" -H "X-Browser-Token: $TOKEN" -H "Referer: $BASE/"
run "Referer 换外站"  -b "token=$TOKEN" -H "X-Browser-Token: $TOKEN" -H 'X-Requested-With: XMLHttpRequest' -H "Referer: https://example.org/"
```

结果整理成表，就是 `header` 规则要满足的最小集合。

## 6. 令牌三问

**谁下发**：通常是任意 HTML 页面的 `Set-Cookie`。

**什么条件才下发**：把 `Accept` 换几组试：

```bash
curl -sS -D - -o /dev/null "$BASE/" -H "User-Agent: $UA"                          | grep -i set-cookie
curl -sS -D - -o /dev/null "$BASE/" -H "User-Agent: $UA" -H 'Accept: */*'          | grep -i set-cookie
curl -sS -D - -o /dev/null "$BASE/" -H "User-Agent: $UA" -H 'Accept: text/html'    | grep -i set-cookie
```

**活多久**：看 `Max-Age`；如果令牌形如 `v1.<数字>.<hex>.<签名>`，那个数字可能就是过期时间戳：

```bash
python -c "import time; print(int(time.time()))"   # 和令牌里的数字比一比
```

如果差值 ≈ `Max-Age`，说明是"过期时刻"，在 `@js:` 里可以直接判断是否需要刷新。

## 7. 限速

```bash
for i in $(seq 1 20); do
  curl -sS -o /dev/null -w "%{http_code} " "$API" -H "User-Agent: $UA" -H 'X-Requested-With: XMLHttpRequest' -b jar.txt
done; echo
```

再试 `sleep 1`、`sleep 0.3` 两轮，找到"不 429 的间隔"。如果 429 后要等，测一下恢复时间：

```bash
while :; do code=$(curl -sS -o /dev/null -w "%{http_code}" "$API" ...); echo "$code"; [ "$code" = 200 ] && break; sleep 5; done
```

## 8. 目录分页

```bash
# 有些站目录只有 100 章/页
grep -oE '<link[^>]*rel="next"[^>]*>' toc.html
grep -oE 'class="[^"]*(page|pager)[^"]*"' toc.html
# 或者干脆看有没有接口
grep -oE 'url:\s*"/[^"]*(Index|Catalog|Chapter)[^"]*"' toc.js
```

## 9. 反爬识别

| 现象 | 判断 |
| --- | --- |
| 响应头有 `Server: cloudflare` | 但不一定上挑战；先正常 curl，能 200 就不用管 |
| 返回 `cf-mitigated: challenge` 或 403 带 HTML | 需要浏览器，`webView: true` 或放弃 |
| 正文全是 `<span class="xxx">` 且字体每次变 | 字体反爬，成本高 |
| 正文是 base64/长串十六进制 | 找解密函数，`@js:` 还原 |
| `__jsluid`、`acw_sc__v2` | 瑞数/加速乐，基本放弃 |
| 403 body 是 JSON：`browserProofRequired` / `captchaRequired` | 设备证明/逐请求签名/滑块，见下节与 `browser-proof-and-signing.md` |

## 9.5 接口签名 / 设备证明怎么拆

接口 403 时先看 **body 是不是 JSON 标志位**，再下载守卫 JS（`front_guard.js`、`front_request.js`、`common.js`）：

```bash
# 1) 守卫脚本里的端点与自定义头
grep -ohE '"/[a-z]+/(proof|captcha|renew)[^"]*"' *.js | sort -u
grep -ohE '"X-[A-Za-z-]+"' *.js | sort | uniq -c | sort -rn
# 2) 签名消息怎么拼（method/path/时间/nonce）、覆盖哪些路径、失败标志
grep -n "signBookRequest\|ensureBrowserProof\|browserProofRequired\|captchaRequired\|X-Front-Retry" *.js
```

要抄下来的东西：

- 登记/挑战/验证接口的 URL、body 字段、签名拼接格式（`challenge + "." + environment` 之类）
- 每请求签名头名 + 参与签名的字符串（常见 `METHOD\npath?query\nts\nnonce`）+ 时间窗
- 指纹 `environment` 的字段清单（UA/平台/屏幕/时区/webgl/canvas/媒体/CSS 能力）
- 失败标志：`browserProofRequired`（重做证明）、`{"code":403,"msg":"请求无效"}`（令牌/设备失效）、
  `captchaRequired`（滑块，别重试）
- 测试变体：缺签名、错 secret、删/改 proof cookie、换 device cookie、删 token、时间戳 ±300s；
  **每个变体新会话、间隔 ≥1 秒**，失败两次就换会话（避免风控升级）

## 10. 收尾自检

- [ ] 令牌来源、下发条件、有效期都写进 README
- [ ] 丢头法的矩阵表有 4 行以上
- [ ] 429 的间隔和恢复时间有数字
- [ ] 目录是否分页、每页多少章有数字
- [ ] 随便挑 3 章，正文长度和"字数"字段对得上
- [ ] 若有设备证明/签名：签名消息格式、时间校准、失败标志、过期自愈路径都写进 README
