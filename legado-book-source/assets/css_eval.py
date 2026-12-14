#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""书源 CSS 规则求值器（bs4 实现，用于本地验证书源规则而不必装 Legado）。

通过 stdin 传 JSON，stdout 回 JSON；UTF-8 二进制读写，避免 Windows 控制台编码问题。

ops:
  {"op":"one",  "html": "...", "rule": "#bookName@text"}
  {"op":"list", "html": "...", "rule": "#bookList > article",
   "fields": {"name": "a@text", "url": "a@href"}}
  {"op":"raw",  "html": "...", "selector": "link[rel=next]", "attr": "href"}

规则语法（与 Legado 对齐的子集）：
  [sel]@text | @html | @ownText | @all | @<attribute>
  多段用 ##regex##replacement 净化（replacement 省略即删除匹配）
  多条用 || 回退（在 ## 之外分割）

不支持的：@XPath:、@json:、@js:（由调用方处理或跳过）。
"""

import json
import re
import sys

from bs4 import BeautifulSoup

VALUE_KINDS = {"text", "html", "owntext", "all"}


def split_fallbacks(rule):
    """按 || 切回退，但忽略 ## 内部的 ||。"""
    out, buf, i, marks = [], "", 0, 0
    while i < len(rule):
        if rule.startswith("##", i):
            marks += 1
            buf += "##"
            i += 2
            continue
        if rule.startswith("||", i) and marks % 2 == 0:
            out.append(buf)
            buf = ""
            i += 2
            continue
        buf += rule[i]
        i += 1
    out.append(buf)
    return [x.strip() for x in out if x.strip()]


def parse_rule(rule):
    """拆成 (selector, kind, attr, replaces)。"""
    parts = rule.split("##")
    head, replaces = parts[0], parts[1:]
    if head.lower().startswith("@css:"):
        head = head[5:]
    if "@" in head:
        pos = head.rfind("@")
        selector, kind = head[:pos].strip(), head[pos + 1:].strip()
    else:
        selector, kind = head.strip(), "text"
    attr = None
    if kind.lower() not in VALUE_KINDS:
        attr = kind
        kind = "attr"
    else:
        kind = kind.lower()
    return selector, kind, attr, replaces


def value_of(el, kind, attr):
    if kind == "text":
        return el.get_text(" ", strip=True)
    if kind == "owntext":
        return "".join(str(x) for x in el.find_all(string=True, recursive=False)).strip()
    if kind == "html":
        return str(el)
    if kind == "all":
        return " ".join(f'{k}="{v}"' for k, v in el.attrs.items())
    return el.get(attr) or ""


def apply_replaces(text, replaces):
    out = text
    for i in range(0, len(replaces), 2):
        pattern = replaces[i]
        repl = replaces[i + 1] if i + 1 < len(replaces) else ""
        # Legado(Java) 用 $1 引用分组，Python re 要写成 \g<1>
        repl = re.sub(r"\$(\d+)", r"\\g<\1>", repl)
        try:
            out = re.sub(pattern, repl, out)
        except re.error:
            pass
    return out


def eval_rule_in(scope, rule):
    """scope: BeautifulSoup 或 Tag；返回字符串。"""
    for candidate in split_fallbacks(rule):
        selector, kind, attr, replaces = parse_rule(candidate)
        try:
            nodes = [scope] if selector in ("", ":root") else scope.select(selector)
        except Exception:
            nodes = []
        if not nodes:
            continue
        val = value_of(nodes[0], kind, attr)
        val = apply_replaces(val, replaces).strip()
        if val:
            return val
    return ""


def main():
    req = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    soup = BeautifulSoup(req.get("html") or "", "html.parser")
    op = req.get("op", "one")

    if op == "one":
        result = {"value": eval_rule_in(soup, req.get("rule", ""))}
    elif op == "list":
        list_selector = parse_rule(req.get("rule", ""))[0]
        try:
            nodes = soup.select(list_selector)
        except Exception as e:
            result = {"error": str(e), "count": 0, "rows": []}
            sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
            return 0
        fields = req.get("fields") or {}
        rows = []
        for el in nodes:
            rows.append({k: eval_rule_in(el, v) for k, v in fields.items()})
        result = {"count": len(nodes), "rows": rows}
    elif op == "raw":
        raw_selector = parse_rule(req.get("selector", ""))[0] if "@css:" in req.get("selector", "") else req.get("selector", "")
        try:
            nodes = soup.select(raw_selector)
        except Exception:
            nodes = []
        attr = req.get("attr")
        result = {
            "count": len(nodes),
            "values": [(n.get(attr) or "") if attr else n.get_text(" ", strip=True) for n in nodes],
        }
    else:
        result = {"error": "unknown op: " + op}

    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
