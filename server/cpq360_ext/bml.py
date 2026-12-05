"""BML analyser - Python port of extension/src/engine/bml.js.

Produces the same facts as the JavaScript analyser so the server check
(POST /api/ext/lint) and the live browser check agree. tests/vectors keep the
two in step.
"""
from __future__ import annotations

import re

KEYWORDS = {"if", "elif", "else", "for", "in", "while", "return", "and", "or", "not",
            "true", "false", "break", "continue"}
BRANCH_WORDS = {"if", "elif", "for", "while", "and", "or"}
LOOP_WORDS = {"for", "while"}
MAX_INPUT = 500_000
_IDENT_START = re.compile(r"[A-Za-z_$]")
_IDENT_PART = re.compile(r"[A-Za-z0-9_$]")
TWO_CHAR = {"&&", "||", "==", "!=", "<=", ">=", "+=", "-="}
WS = " \t\r\f\v"


def _num(text: str):
    try:
        v = float(text)
    except ValueError:
        # JS parseFloat takes the longest valid prefix, e.g. "1.2.3" -> 1.2
        m = re.match(r"\d*\.?\d*(?:[eE][+-]?\d+)?", text)
        try:
            v = float(m.group(0)) if m and m.group(0) not in ("", ".") else 0.0
        except ValueError:
            v = 0.0
    return int(v) if v.is_integer() and abs(v) < 2 ** 53 else v


def tokenize(src: str) -> list[dict]:
    tokens: list[dict] = []
    i, line, n = 0, 1, len(src)
    while i < n:
        c = src[i]
        if c == "\n":
            line += 1
            i += 1
            continue
        if c in WS:
            i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            while i < n and src[i] != "\n":
                i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            i += 2
            while i < n and not (src[i] == "*" and i + 1 < n and src[i + 1] == "/"):
                if src[i] == "\n":
                    line += 1
                i += 1
            i += 2
            continue
        if c in "\"'":
            q, start, buf = c, line, []
            i += 1
            while i < n and src[i] != q:
                if src[i] == "\\" and i + 1 < n:
                    buf.append(src[i + 1])
                    if src[i + 1] == "\n":
                        line += 1
                    i += 2
                    continue
                if src[i] == "\n":
                    line += 1
                buf.append(src[i])
                i += 1
            i += 1
            tokens.append({"t": "str", "v": "".join(buf), "line": start})
            continue
        if c.isdigit() and c.isascii() or (c == "." and i + 1 < n and src[i + 1].isascii() and src[i + 1].isdigit()):
            j = i
            while j < n and ((src[j].isascii() and src[j].isdigit()) or src[j] == "."):
                j += 1
            if j < n and src[j] in "eE":
                k = j + 1
                if k < n and src[k] in "+-":
                    k += 1
                if k < n and src[k].isascii() and src[k].isdigit():
                    j = k
                    while j < n and src[j].isascii() and src[j].isdigit():
                        j += 1
            tokens.append({"t": "num", "v": _num(src[i:j]), "line": line})
            i = j
            continue
        if _IDENT_START.match(c):
            m = i
            while m < n and _IDENT_PART.match(src[m]):
                m += 1
            word = src[i:m]
            tokens.append({"t": "kw" if word.lower() in KEYWORDS else "id", "v": word, "line": line})
            i = m
            continue
        two = src[i:i + 2]
        if two in TWO_CHAR:
            tokens.append({"t": "op", "v": two, "line": line})
            i += 2
            continue
        tokens.append({"t": "op", "v": c, "line": line})
        i += 1
    return tokens


def _line_stats(src: str) -> dict:
    lines = src.split("\n")
    total = 0 if len(src) == 0 else len(lines)
    code, in_block = 0, False
    for raw in lines:
        l = raw.strip()
        has_code, p = False, 0
        while p < len(l):
            if in_block:
                end = l.find("*/", p)
                if end < 0:
                    p = len(l)
                    break
                in_block = False
                p = end + 2
                continue
            rest = l[p:].strip()
            if not rest:
                break
            if rest.startswith("//"):
                break
            if rest.startswith("/*"):
                in_block = True
                p = l.find("/*", p) + 2
                continue
            has_code = True
            break
        if has_code:
            code += 1
    return {"total": total, "code": code}


def analyse(src) -> dict:
    src = "" if src is None else str(src)
    if len(src) > MAX_INPUT:
        src = src[:MAX_INPUT]
    tokens = tokenize(src)
    ls = _line_stats(src)
    facts = {"lines": ls["code"], "lines_total": ls["total"], "complexity": 1, "nesting": 0,
             "nesting_line": 0, "calls": [], "numbers": [], "strings": [], "loops": []}
    stack: list[bool] = []
    loop_depth = pending_loop = paren = 0
    assign_target = None

    def tok(k):
        return tokens[k] if 0 <= k < len(tokens) else None

    for i, tk in enumerate(tokens):
        t, v = tk["t"], tk["v"]
        lower = v.lower() if t == "kw" else None
        if lower in BRANCH_WORDS:
            facts["complexity"] += 1
        if t == "op" and v in ("&&", "||", "?"):
            facts["complexity"] += 1
        if lower in LOOP_WORDS:
            pending_loop += 1
            facts["loops"].append({"line": tk["line"], "depth": loop_depth + 1})
        if t == "op" and v == "(":
            paren += 1
        if t == "op" and v == ")":
            paren = max(0, paren - 1)
        if t == "op" and v == "{":
            is_loop = pending_loop > 0
            if is_loop:
                pending_loop -= 1
                loop_depth += 1
            stack.append(is_loop)
            if len(stack) > facts["nesting"]:
                facts["nesting"] = len(stack)
                facts["nesting_line"] = tk["line"]
            assign_target = None
            continue
        if t == "op" and v == "}":
            if stack and stack.pop():
                loop_depth -= 1
            assign_target = None
            continue
        if t == "op" and v == ";" and paren == 0:
            assign_target = None
            continue
        if t == "op" and v in ("=", "+=", "-="):
            j, name = i - 1, None
            while j >= 0:
                p = tokens[j]
                if p["t"] == "id":
                    name = name or p["v"]
                    j -= 1
                    continue
                if p["t"] == "op" and p["v"] in (".", "]", "["):
                    j -= 1
                    continue
                if p["t"] in ("num", "str"):
                    j -= 1
                    continue
                break
            if name:
                assign_target = name
            continue
        in_loop = loop_depth > 0
        if t == "id":
            full, k = v, i
            while (tok(k + 1) and tok(k + 1)["t"] == "op" and tok(k + 1)["v"] == "."
                   and tok(k + 2) and tok(k + 2)["t"] == "id"):
                full += "." + tok(k + 2)["v"]
                k += 2
            prev = tok(i - 1)
            dotted = prev is not None and prev["t"] == "op" and prev["v"] == "."
            nxt = tok(k + 1)
            if not dotted and nxt and nxt["t"] == "op" and nxt["v"] == "(":
                facts["calls"].append({"name": full, "line": tk["line"], "in_loop": in_loop})
            continue
        if t == "num":
            p1, p2 = tok(i - 1), tok(i - 2)
            neg = (p1 is not None and p1["t"] == "op" and p1["v"] == "-" and
                   not (p2 is not None and (p2["t"] in ("num", "id") or (p2["t"] == "op" and p2["v"] == ")"))))
            facts["numbers"].append({"value": -v if neg else v, "line": tk["line"],
                                     "assign_to": assign_target, "in_loop": in_loop})
            continue
        if t == "str":
            facts["strings"].append({"value": v, "line": tk["line"], "assign_to": assign_target, "in_loop": in_loop})
    return facts
