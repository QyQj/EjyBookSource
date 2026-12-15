#!/usr/bin/env node
// 书源本地校验器：不装 Legado，直接拿 booksource.json 打真实站点跑规则。
//
//   node legado-check.mjs <source.json> search  "关键词"
//   node legado-check.mjs <source.json> info    <书籍URL>
//   node legado-check.mjs <source.json> toc     <目录URL>
//   node legado-check.mjs <source.json> content <章节URL>
//   node legado-check.mjs <source.json> from    <书籍URL> --index 3   # 走目录再取正文
//   node legado-check.mjs <source.json> all     <书籍URL>
//
// 选项：--no-delay（默认每次请求间隔 1.2s）、--json（结构化输出）
//
// 覆盖：header(@js:/JSON) · CookieJar · URL 选项 url,{json}（GET/POST/body/headers/webView）·
//      @css:/@json:/@js: 字段 · ## 正则净化 · || 回退 · chapterUrl 改写 · 正文 @js:（含 java.ajax、
//      source.get/put 书源变量、cookie.getCookie/setCookie、java.randomUUID/longToast）
// 对齐的是 Legado 3.0 的语义，不是 100% 复刻：CSS 用 bs4、JS 用 V8、没有 WebView 降级。

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const argv = process.argv.slice(2);
const flag = (name, def = null) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const has = (name) => argv.includes("--" + name);
const NO_DELAY = has("no-delay");
const AS_JSON = has("json");
const positional = argv.filter((a, i) => i > 0 && !a.startsWith("--") && argv[i - 1] !== "--index");

// ---------------- 基础工具 ----------------

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let reqCount = 0;
const pace = () => {
  if (reqCount > 0 && !NO_DELAY) sleep(1200);
  reqCount++;
};

const host = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return "";
  }
};

function mask(v) {
  const s = String(v == null ? "" : v);
  if (!s) return "";
  return s.length <= 12 ? s.slice(0, 3) + "…" : s.slice(0, 8) + "…" + s.slice(-4) + `(${s.length}字)`;
}

class Jar {
  constructor() {
    this.db = new Map();
  }
  get(url) {
    return this.db.get(host(url)) || "";
  }
  getCookie(url) {
    return this.get(url);
  }
  setCookie(url, cookieLine) {
    // Legado 的 cookie.setCookie / CookieStore.replaceCookie：整条替换该域 cookie
    const d = host(url);
    if (!cookieLine) this.db.delete(d);
    else this.db.set(d, String(cookieLine));
  }
  getKey(url, key) {
    for (const part of (this.get(url) || "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === key) return part.slice(i + 1).trim();
    }
    return "";
  }
  save(url, cookieLine) {
    const d = host(url);
    const map = new Map();
    for (const part of (this.db.get(d) || "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    for (const part of cookieLine.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    this.db.set(d, [...map].map(([k, v]) => `${k}=${v}`).join("; "));
  }
  clear() {
    this.db.clear();
  }
}

/** "url,{json}" -> {url, option}（Legado 的 URL 选项） */
function splitOption(ruleUrl) {
  for (let i = ruleUrl.length - 1; i > 1; i--) {
    if (ruleUrl[i] === "{" && ruleUrl[i - 1] === ",") {
      try {
        const opt = JSON.parse(ruleUrl.slice(i));
        if (opt && typeof opt === "object") return { url: ruleUrl.slice(0, i - 1), option: opt };
      } catch {
        /* 继续 */
      }
    }
  }
  return { url: ruleUrl, option: null };
}

// ---------------- 规则求值 ----------------

let source;
let jar = new Jar();
let headerRule = "";
let cache = { header: null };
const sourceVars = new Map();
const sourceStub = {
  get: (k) => sourceVars.get(k) || "",
  put: (k, v) => { sourceVars.set(k, String(v)); return String(v); },
  putLoginHeader: () => {},
  removeLoginHeader: () => {},
  getLoginInfo: () => "",
};

const log = [];

function evalHeader() {
  if (cache.header) return cache.header;
  let h = {};
  if (headerRule && headerRule.startsWith("@js:")) {
    const stub = {
      put: () => "",
      get: () => "",
      login: () => {},
      log: (m) => log.push(String(m)),
      ajax: () => {
        throw new Error("header 规则里的 java 是 BaseSource，没有 ajax（要发请求请放在正文/目录规则里）");
      },
    };
    const ctx = vm.createContext({ java: stub, cookie: jar, cache: jar, JSON, console });
    h = JSON.parse(vm.runInContext(headerRule.slice(4), ctx, { timeout: 5000 }));
  } else if (headerRule) {
    try {
      h = JSON.parse(headerRule);
    } catch {
      h = {};
    }
  }
  cache.header = h;
  return h;
}

/** 真实发请求，返回 {status, body, ms, url, headers, setCookies} */
function fetchUrl(ruleUrl) {
  const { url, option } = splitOption(ruleUrl);
  const method = String((option && option.method) || "GET").toUpperCase();
  const reqBody = option && option.body != null ? String(option.body) : null;
  const headers = { "User-Agent": UA, ...evalHeader(), ...((option && option.headers) || {}) };
  if (option && (option.webView || String(option.webView) === "true")) {
    // 校验器没有 WebView，只能返回空 body 让规则走后续兜底
    return { status: 0, body: "", ms: 0, url, headers, setCookies: [], webView: true };
  }
  pace();
  const dbCookie = jar.get(url);
  if (dbCookie) {
    const map = new Map();
    for (const part of dbCookie.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    for (const part of (headers.Cookie || headers.cookie || "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    headers.Cookie = [...map].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legado-"));
  const hf = path.join(dir, "h");
  const bf = path.join(dir, "b");
  const args = ["-sS", "-L", "--compressed", "-D", hf, "-o", bf];
  if (method !== "GET") args.push("-X", method);
  for (const [k, v] of Object.entries(headers)) if (v != null) args.push("-H", `${k}: ${v}`);
  if (reqBody != null) args.push("--data-binary", reqBody);
  args.push(url);

  let body = "";
  let status = 0;
  let setCookies = [];
  let cfMitigated = null;
  let error = null;
  const t0 = performance.now();
  try {
    execFileSync("curl", args, { encoding: "utf8", timeout: 45000 });
    body = fs.readFileSync(bf, "utf8");
    const raw = fs.readFileSync(hf, "utf8");
    const codes = [...raw.matchAll(/^HTTP\/[\d.]+ (\d{3})/gm)].map((m) => parseInt(m[1], 10));
    status = codes.length ? codes[codes.length - 1] : 0;
    setCookies = [...raw.matchAll(/^set-cookie:\s*(.+)$/gim)].map((m) => m[1].split("\r")[0].trim());
    const cm = /^cf-mitigated:\s*(.+)$/im.exec(raw);
    if (cm) cfMitigated = cm[1].split("\r")[0].trim();
    const persistent = setCookies
      .filter((sc) => /max-age=/i.test(sc) || /expires=/i.test(sc))
      .map((sc) => sc.split(";")[0].trim());
    if (persistent.length) jar.save(url, persistent.join("; "));
    cache.header = null; // 每次请求后重算请求头（和 Legado 一致）
  } catch (e) {
    error = e.message;
  }
  const ms = performance.now() - t0;
  fs.rmSync(dir, { recursive: true, force: true });
  return { status, body, ms, url, headers, setCookies, error, cfMitigated };
}

/** 调 python 的 bs4 求值器 */
function css(payload) {
  if (process.env.DBG) console.log("[css]", payload.op, "html", (payload.html || "").length, "rule", payload.rule);
  const out = execFileSync("python", [path.join(HERE, "css_eval.py")], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out);
}

function jsonPath(data, expr) {
  const path = expr.replace(/^\$\.?/, "");
  let cur = data;
  for (const seg of path.split(".").filter(Boolean)) {
    if (cur == null) return undefined;
    const m = /^([^[]*)(?:\[(\*|\d+)\])?$/.exec(seg);
    if (!m) return undefined;
    const [, key, idx] = m;
    if (key) cur = cur[key];
    if (idx === "*") {
      if (!Array.isArray(cur)) return undefined;
      return cur;
    }
    if (idx !== undefined) cur = cur[Number(idx)];
  }
  return cur;
}

/** 拆 || 回退（跳过 ## 内部） */
function splitFallback(rule) {
  const out = [];
  let buf = "";
  let marks = 0;
  for (let i = 0; i < rule.length; i++) {
    if (rule.startsWith("##", i)) {
      marks++;
      buf += "##";
      i++;
      continue;
    }
    if (rule.startsWith("||", i) && marks % 2 === 0) {
      out.push(buf);
      buf = "";
      i++;
      continue;
    }
    buf += rule[i];
  }
  out.push(buf);
  return out.map((s) => s.trim()).filter(Boolean);
}

function jsContext(extra) {
  const api = {
    ajax: (u) => fetchUrl(u).body,
    getCookie: (u, k) => jar.getKey(u, k),
    connect: (u) => ({ body: () => fetchUrl(u).body }),
    put: () => "",
    getVar: () => "",
    log: (m) => log.push(String(m)),
    toast: (m) => log.push(String(m)),
    longToast: (m) => log.push(String(m)),
    randomUUID: () => crypto.randomUUID(),
    startBrowserAwait: () => ({ body: "" }),
  };
  return vm.createContext({ java: api, cookie: jar, source: sourceStub, JSON, console, ...extra });
}

/** 求一个字段规则，返回字符串 */
function evalField(rule, ctx = {}) {
  const value = String(rule == null ? "" : rule);
  if (!value) return "";
  // @js: 整条规则就是代码，不能按 || 拆（代码里常有 || ""）
  if (value.startsWith("@js:")) {
    try {
      const out = vm.runInContext(
        value.slice(4),
        jsContext({ baseUrl: ctx.baseUrl || "", src: ctx.html || "", chapter: ctx.chapter || null, book: ctx.book || {}, result: "" }),
        { timeout: 60000 }
      );
      return out == null ? "" : String(out);
    } catch (e) {
      if (!AS_JSON) console.log(`    (JS 规则异常: ${e.message})`);
      return "";
    }
  }
  for (const candidate of splitFallback(value)) {
    if (candidate.startsWith("@js:")) {
      try {
        const out = vm.runInContext(
          candidate.slice(4),
          jsContext({
            baseUrl: ctx.baseUrl || "",
            src: ctx.html || "",
            chapter: ctx.chapter || null,
            book: ctx.book || {},
            result: "",
          }),
          { timeout: 60000 }
        );
        const s = out == null ? "" : String(out);
        if (s) return s;
      } catch (e) {
        if (!AS_JSON) console.log(`    (JS 规则异常: ${e.message})`);
      }
      continue;
    }
    if (candidate.startsWith("@json:")) {
      try {
        const data = typeof ctx.json === "object" && ctx.json !== null ? ctx.json : JSON.parse(ctx.html || "{}");
        const got = jsonPath(data, candidate.slice(6));
        if (Array.isArray(got)) {
          const s = got.map((x) => (x == null ? "" : typeof x === "object" ? JSON.stringify(x) : String(x))).join("\n");
          if (s) return s;
        } else if (got != null && String(got)) {
          return String(got);
        }
      } catch {
        /* ignore */
      }
      continue;
    }
    const r = css({ op: "one", html: ctx.html || "", rule: candidate });
    if (r.value) return r.value;
  }
  return "";
}

function evalList(listRule, fields, ctx) {
  const r = css({ op: "list", html: ctx.html || "", rule: listRule, fields });
  return r;
}

// ---------------- 阶段 ----------------

function banner(t) {
  if (AS_JSON) return;
  console.log(`\n${"═".repeat(66)}\n  ${t}\n${"═".repeat(66)}`);
}

function challengeOf(r) {
  const body = String(r.body || "");
  if (r.cfMitigated) return "Cf-Mitigated: " + r.cfMitigated;
  if (r.status === 403 || r.status === 503) {
    if (/cf_chl_opt|challenge-platform|Just a moment|正在进行安全验证|cf-chl/i.test(body)) return "Cloudflare 挑战页";
  }
  return "";
}

function showReq(r) {
  if (AS_JSON) return;
  console.log(`  ${r.status === 200 ? "✓" : "✗"} ${r.status} · ${Math.round(r.ms)}ms · ${r.body.length} 字节`);
  for (const [k, v] of Object.entries(r.headers).sort()) {
    console.log(`    ${k}: ${/cookie|token/i.test(k) ? mask(v) : v}`);
  }
  const why = challengeOf(r);
  if (why && !AS_JSON) {
    console.log(`  ⚠ 被人机验证挡住（${why}）`);
    console.log("    纯 HTTP 客户端过不了；请在 Legado 书源菜单点「登录」，用内嵌浏览器过一次验证，");
    console.log("    或把浏览器的 cf_clearance 用 --cookie \"cf_clearance=...\" 注入后重试。");
  }
  r.setCookies.forEach((c) => {
    const first = c.split(";")[0];
    const eq = first.indexOf("=");
    console.log(`    Set-Cookie ${first.slice(0, eq)}=${mask(first.slice(eq + 1))}`);
  });
}

function abs(url, base) {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

function buildSearchUrl(key, page) {
  const raw = source.searchUrl || "";
  let url;
  if (raw.startsWith("@js:")) {
    url = vm.runInNewContext(raw.slice(4), { key, page, encodeURIComponent, JSON });
  } else {
    url = raw.replace(/{{key}}/g, encodeURIComponent(key)).replace(/{{page}}/g, page);
  }
  return abs(url, source.bookSourceUrl);
}

const results = {};

function stageSearch(key) {
  banner(`搜索：${key}`);
  const url = buildSearchUrl(key, 1);
  if (!AS_JSON) console.log(`  GET ${url}`);
  const r = fetchUrl(url);
  showReq(r);
  const rule = source.ruleSearch || {};
  const list = evalList(rule.bookList, {
    name: rule.name || "",
    author: rule.author || "",
    bookUrl: rule.bookUrl || "",
    intro: rule.intro || "",
    kind: rule.kind || "",
    lastChapter: rule.lastChapter || "",
  }, { html: r.body, baseUrl: url });
  if (!AS_JSON) {
    console.log(`\n  命中 ${list.count} 条`);
    list.rows.slice(0, 3).forEach((row) => console.log(`    · ${row.name} / ${row.author} / ${row.kind} → ${abs(row.bookUrl, url)}`));
  }
  results.search = { url, status: r.status, count: list.count, rows: list.rows.slice(0, 5) };
}

function stageInfo(bookUrl) {
  banner("详情页");
  const r = fetchUrl(bookUrl);
  showReq(r);
  const rule = source.ruleBookInfo || {};
  const info = {};
  for (const k of ["name", "author", "coverUrl", "intro", "kind", "wordCount", "lastChapter", "updateTime", "tocUrl"]) {
    if (!rule[k]) continue;
    info[k] = evalField(rule[k], { html: r.body, baseUrl: bookUrl, book: { bookUrl } });
  }
  if (!AS_JSON) {
    for (const [k, v] of Object.entries(info)) console.log(`    ${k}: ${String(v).replace(/\s+/g, " ").slice(0, 80)}`);
  }
  results.info = { status: r.status, ...info };
  return info;
}

function stageToc(tocUrl) {
  banner("目录页");
  const r = fetchUrl(tocUrl);
  showReq(r);
  const rule = source.ruleToc || {};
  const list = evalList(rule.chapterList, {
    name: rule.chapterName || "",
    url: rule.chapterUrl || "",
    isVip: rule.isVip || "",
  }, { html: r.body, baseUrl: tocUrl });
  const nextTocUrl = rule.nextTocUrl ? evalField(rule.nextTocUrl, { html: r.body, baseUrl: tocUrl }) : "";
  if (!AS_JSON) {
    console.log(`\n  章节 ${list.count} 条`);
    list.rows.slice(0, 3).forEach((row) => console.log(`    · ${row.name} → ${row.url}`));
    console.log(`    nextTocUrl: ${nextTocUrl || "(无)"}`);
  }
  results.toc = { status: r.status, count: list.count, nextTocUrl, rows: list.rows.slice(0, 5) };
  return { rows: list.rows, nextTocUrl };
}

function contentOf(chapterUrl) {
  banner("正文");
  const r = fetchUrl(chapterUrl);
  showReq(r);
  const rule = (source.ruleContent || {}).content || "";
  const text = evalField(rule, {
    html: r.body,
    baseUrl: chapterUrl,
    chapter: { url: chapterUrl },
    book: {},
  });
  const paras = (String(text).match(/<p[ >]/g) || []).length;
  if (!AS_JSON) {
    console.log(`\n  正文 ${String(text).length} 字符${paras ? ` · ${paras} 段` : ""}`);
    console.log(`  开头：${String(text).replace(/\s+/g, " ").slice(0, 80)}`);
  }
  results.content = { status: r.status, length: String(text).length, head: String(text).slice(0, 120) };
}

function resolveChapter(bookUrl, index) {
  const tocRule = source.ruleToc || {};
  const info = stageInfo(bookUrl);
  let tocUrl = info.tocUrl ? abs(info.tocUrl, bookUrl) : abs(`/book/indexList-${(bookUrl.match(/\/book\/(\d+)\.html/) || [])[1] || ""}.html`, source.bookSourceUrl);
  let seen = 0;
  for (let page = 0; page < 50; page++) {
    const toc = stageToc(tocUrl);
    if (index <= seen + toc.rows.length) return toc.rows[index - seen - 1].url;
    seen += toc.rows.length;
    if (!toc.nextTocUrl) return null;
    tocUrl = abs(toc.nextTocUrl, tocUrl);
  }
  return null;
}

// ---------------- main ----------------

if (argv.length < 2 || !fs.existsSync(argv[0])) {
  console.error("用法: node legado-check.mjs <booksource.json> <search|info|toc|content|from|all> [参数]");
  process.exit(2);
}

const COOKIE_INJECT = flag("cookie", "");
const raw = JSON.parse(fs.readFileSync(argv[0], "utf8"));
source = Array.isArray(raw) ? raw[0] : raw;
headerRule = source.header || "";
if (COOKIE_INJECT) {
  jar.save(source.bookSourceUrl + "/", COOKIE_INJECT);
  if (!AS_JSON) console.log(`已注入 cookie：${mask(COOKIE_INJECT)}`);
}
const stage = argv[1];
const arg = positional[1] || flag("url") || "";

if (!AS_JSON) {
  console.log(`书源：${source.bookSourceName}  ${source.bookSourceUrl}`);
  console.log(`CookieJar：${source.enabledCookieJar ? "启用" : "关闭"} · 初始 cookie：${mask(jar.get(source.bookSourceUrl + "/")) || "(空)"}`);
}

switch (stage) {
  case "search":
    stageSearch(arg);
    break;
  case "info":
    stageInfo(arg);
    break;
  case "toc":
    stageToc(arg);
    break;
  case "content":
    contentOf(arg);
    break;
  case "from": {
    const idx = parseInt(flag("index", "1"), 10);
    const href = resolveChapter(arg, idx);
    if (!href) {
      console.error("目录里找不到该章节");
      process.exit(1);
    }
    contentOf(abs(href, arg));
    break;
  }
  case "all": {
    const info = stageInfo(arg);
    const tocUrl = info.tocUrl ? abs(info.tocUrl, arg) : abs(`/book/indexList-${(arg.match(/\/book\/(\d+)\.html/) || [])[1]}.html`, source.bookSourceUrl);
    const toc = stageToc(tocUrl);
    if (toc.rows[0]) contentOf(abs(toc.rows[0].url, tocUrl));
    break;
  }
  default:
    console.error("未知阶段: " + stage);
    process.exit(2);
}

if (AS_JSON) console.log(JSON.stringify(results, null, 2));
