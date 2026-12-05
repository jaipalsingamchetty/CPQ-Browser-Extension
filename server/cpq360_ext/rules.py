"""Declarative guardrail engine - Python port of extension/src/engine/rules.js.

Validation, layer merge and evaluation behave exactly like the browser engine;
tests/vectors/*.json are run against both implementations.
"""
from __future__ import annotations

import copy
import datetime as _dt
import json
import math
import re
import time

from . import bml as _bml

ENGINE_VERSION = "1.0.0"
RESULT_STATUSES = ["PASS", "FAIL", "NOT_TESTED", "NOT_APPLICABLE"]
LAYERS = ["baseline", "customer", "project"]
SEVERITIES = ["Critical", "High", "Medium", "Low"]
SEVERITY_RANK = {"Critical": 4, "High": 3, "Medium": 2, "Low": 1}
ENFORCEMENTS = ["inform", "warn", "gate"]
EVALUATIONS = ["Auto", "Hybrid", "Scenario", "Manual"]
STATUSES = ["draft", "review", "approved", "active", "retired", "disabled"]
PERSONAS = ["developer", "tester", "analyst", "sales", "admin"]
OPERATORS = ["gt", "gte", "lt", "lte", "eq", "ne"]
META_OPERATORS = OPERATORS + ["in", "not_in", "exists", "missing", "regex", "not_regex"]
TARGET_KINDS = ["bml", "script", "css", "html", "template"]
ID_RE = re.compile(r"^[A-Z][A-Z0-9]*(-[A-Z0-9]+)+$")
MAX_HITS = 200
MAX_TEXT = 500_000
NOT_FOUND = "required condition not found"

DETECTORS = {
    "pattern": {"required": ["regex"], "optional": ["flags", "targets", "max_hits", "code_only"]},
    "ast_query": {"required": ["node"], "optional": ["name_in", "name_regex", "inside", "assign_to_regex", "value_regex", "gt", "gte", "lt", "lte", "depth_gt"]},
    "metric": {"required": ["metric", "operator"], "optional": ["value", "threshold_ref"]},
    "metadata": {"required": ["object", "field", "operator"], "optional": ["value", "threshold_ref", "name_field"]},
    "dependency": {"required": ["relation"], "optional": ["count_gt", "threshold_ref"]},
    "dom": {"required": ["selector_ref", "condition"], "optional": ["text_regex"]},
    "composite": {"required": [], "optional": ["all", "any", "not"]},
    "scenario": {"required": ["steps"], "optional": ["expected"]},
    "manual": {"required": [], "optional": ["evidence_needed"]},
    "assessment": {"required": [], "optional": ["evidence_needed"]},
}
AST_NODES = ["call", "numeric_literal", "string_literal", "loop"]
METRICS = ["lines", "lines_total", "complexity", "nesting", "length_chars", "p50_ms", "p95_ms", "p99_ms", "ms_per_line", "error_rate"]
SERVER_ONLY = {"dependency", "scenario", "manual", "assessment"}
LIVE = {"pattern", "ast_query", "metric", "metadata", "dom", "composite"}


def is_live(rule) -> bool:
    d = (rule or {}).get("detector") or {}
    if d.get("type") not in LIVE:
        return False
    if d["type"] != "composite":
        return True
    subs = d.get("all") or d.get("any") or ([d["not"]] if d.get("not") else [])
    return all(is_live({"detector": x}) for x in subs)


def strip_code(src: str) -> str:
    """Blank comments and string contents (line numbers and lengths kept); mirrors stripCode() in rules.js."""
    out, i, n = [], 0, len(src)
    while i < n:
        c = src[i]
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            while i < n and src[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            out.append("  ")
            i += 2
            while i < n and not (src[i] == "*" and i + 1 < n and src[i + 1] == "/"):
                out.append("\n" if src[i] == "\n" else " ")
                i += 1
            if i < n:
                out.append("  ")
                i += 2
            continue
        if c in "\"'`":
            q = c
            out.append(c)
            i += 1
            while i < n and src[i] != q:
                if src[i] == "\\" and i + 1 < n:
                    out.append(" " + ("\n" if src[i + 1] == "\n" else " "))
                    i += 2
                    continue
                out.append("\n" if src[i] == "\n" else " ")
                i += 1
            if i < n:
                out.append(q)
                i += 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


# ------------------------------------------------------------------ helpers
def _is_obj(x):
    return isinstance(x, dict)


def _is_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def js_str(v) -> str:
    """String(v) as JavaScript renders it, for identical messages."""
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, float):
        if v.is_integer() and abs(v) < 1e21:
            return str(int(v))
        return repr(v)
    return str(v)


def js_json(v) -> str:
    def norm(x):
        if isinstance(x, float) and x.is_integer():
            return int(x)
        if isinstance(x, dict):
            return {k: norm(val) for k, val in x.items()}
        if isinstance(x, list):
            return [norm(i) for i in x]
        return x
    return json.dumps(norm(v), separators=(",", ":"), ensure_ascii=False)


def js_round1(x: float) -> float:
    v = math.floor(x * 10 + 0.5) / 10
    return int(v) if float(v).is_integer() else v


def unsafe_regex_reason(src):
    if not isinstance(src, str) or not src:
        return "must be a non-empty string"
    if len(src) > 500:
        return "is longer than 500 characters"
    if re.search(r"\\[1-9]", src):
        return "uses a back-reference (not allowed: slow matching)"
    if re.search(r"\(\?[imsx]+\)", src):
        return 'uses inline flags; use the "flags" field instead'
    if re.search(r"\(\?<", src):
        return "uses look-behind or named groups (not portable)"
    if re.search(r"\(\?>", src):
        return "uses atomic groups (not portable)"
    if re.search(r"(^|[^\\])[*+?}]\+", src):
        return "uses possessive quantifiers (not portable)"
    if re.search(r"\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]", src):
        return "nests quantifiers (catastrophic backtracking risk)"
    try:
        re.compile(src)
    except re.error as e:
        return "does not compile: " + str(e)
    return None


def _regex(src, flags=""):
    f = 0
    for ch in (flags or ""):
        if ch == "i":
            f |= re.IGNORECASE
        elif ch == "m":
            f |= re.MULTILINE
    return re.compile(src, f)


def _compare(a, op, b):
    try:
        if op == "gt":
            return a > b
        if op == "gte":
            return a >= b
        if op == "lt":
            return a < b
        if op == "lte":
            return a <= b
    except TypeError:
        return False
    if op == "eq":
        return a == b or js_str(a) == js_str(b)
    if op == "ne":
        return not (a == b or js_str(a) == js_str(b))
    return False


def _get_path(obj, path):
    cur = obj
    for part in str(path).split("."):
        if cur is None:
            return None
        if isinstance(cur, dict):
            cur = cur.get(part)
        elif isinstance(cur, list) and part.isdigit():
            idx = int(part)
            cur = cur[idx] if idx < len(cur) else None
        else:
            return None
    return cur


def _today(now=None):
    if now:
        return str(now)[:10]
    return _dt.datetime.now(_dt.timezone.utc).date().isoformat()


# ------------------------------------------------------------------ validation
def _validate_detector(det, path, errors, names):
    if not _is_obj(det):
        errors.append({"path": path, "msg": "detector must be an object"})
        return
    spec = DETECTORS.get(det.get("type"))
    if not spec:
        errors.append({"path": path + ".type", "msg": 'unknown detector type "%s" (allowed: %s)' % (js_str(det.get("type")) if det.get("type") is not None else "undefined", ", ".join(DETECTORS))})
        return
    allowed = ["type"] + spec["required"] + spec["optional"]
    for k in det:
        if k not in allowed:
            errors.append({"path": path + "." + k, "msg": 'parameter "%s" is not allowed for detector "%s"' % (k, det["type"])})
    for k in spec["required"]:
        if det.get(k) in (None, ""):
            errors.append({"path": path + "." + k, "msg": 'required for detector "%s"' % det["type"]})

    def check_num(k):
        v = det.get(k)
        if v is None:
            return
        if _is_obj(v):
            if not isinstance(v.get("threshold_ref"), str):
                errors.append({"path": path + "." + k, "msg": "must be a number or {threshold_ref}"})
            elif names is not None and v["threshold_ref"] not in names:
                errors.append({"path": path + "." + k, "msg": 'threshold "%s" is not defined' % v["threshold_ref"]})
        elif not _is_num(v):
            errors.append({"path": path + "." + k, "msg": "must be a number or {threshold_ref}"})

    def check_regex(k):
        if k not in det:
            return
        r = unsafe_regex_reason(det[k])
        if r:
            errors.append({"path": path + "." + k, "msg": "regex " + r})

    if "threshold_ref" in det and names is not None and det["threshold_ref"] not in names:
        errors.append({"path": path + ".threshold_ref", "msg": 'threshold "%s" is not defined' % det["threshold_ref"]})
    t = det["type"]
    if t == "pattern":
        check_regex("regex")
        if "flags" in det and not re.fullmatch(r"[im]*", str(det["flags"])):
            errors.append({"path": path + ".flags", "msg": "flags may only contain i and m"})
        if "code_only" in det and not isinstance(det["code_only"], bool):
            errors.append({"path": path + ".code_only", "msg": "must be true or false"})
        if "targets" in det and (not isinstance(det["targets"], list) or any(x not in TARGET_KINDS for x in det["targets"])):
            errors.append({"path": path + ".targets", "msg": "targets must be a list of: " + ", ".join(TARGET_KINDS)})
    elif t == "ast_query":
        if det.get("node") not in AST_NODES:
            errors.append({"path": path + ".node", "msg": "node must be one of: " + ", ".join(AST_NODES)})
        check_regex("name_regex")
        check_regex("assign_to_regex")
        check_regex("value_regex")
        if "inside" in det and det["inside"] != "loop":
            errors.append({"path": path + ".inside", "msg": 'inside must be "loop"'})
        if "name_in" in det and not isinstance(det["name_in"], list):
            errors.append({"path": path + ".name_in", "msg": "must be a list"})
        for k in ("gt", "gte", "lt", "lte", "depth_gt"):
            check_num(k)
    elif t == "metric":
        if det.get("metric") not in METRICS:
            errors.append({"path": path + ".metric", "msg": "metric must be one of: " + ", ".join(METRICS)})
        if det.get("operator") not in OPERATORS:
            errors.append({"path": path + ".operator", "msg": "operator must be one of: " + ", ".join(OPERATORS)})
        if "value" not in det and "threshold_ref" not in det:
            errors.append({"path": path, "msg": "metric needs value or threshold_ref"})
    elif t == "metadata":
        if det.get("operator") not in META_OPERATORS:
            errors.append({"path": path + ".operator", "msg": "operator must be one of: " + ", ".join(META_OPERATORS)})
        if det.get("operator") in ("regex", "not_regex"):
            check_regex("value")
    elif t == "dom":
        if det.get("condition") not in ("exists", "absent", "text_matches"):
            errors.append({"path": path + ".condition", "msg": "condition must be exists, absent or text_matches"})
        if det.get("condition") == "text_matches":
            if not det.get("text_regex"):
                errors.append({"path": path + ".text_regex", "msg": "required when condition is text_matches"})
            else:
                check_regex("text_regex")
    elif t == "composite":
        parts = [k for k in ("all", "any", "not") if k in det]
        if len(parts) != 1:
            errors.append({"path": path, "msg": "composite needs exactly one of all, any, not"})
        for k in ("all", "any"):
            if k in det:
                if isinstance(det[k], list):
                    for i, d in enumerate(det[k]):
                        _validate_detector(d, "%s.%s[%d]" % (path, k, i), errors, names)
        if "not" in det:
            _validate_detector(det["not"], path + ".not", errors, names)
        if ("all" in det and not isinstance(det["all"], list)) or ("any" in det and not isinstance(det["any"], list)):
            errors.append({"path": path, "msg": "all/any must be lists"})
    elif t == "scenario":
        if not isinstance(det.get("steps"), list) or not det.get("steps"):
            errors.append({"path": path + ".steps", "msg": "must be a non-empty list of steps"})
    elif t == "dependency":
        if det.get("relation") not in ("fan_in", "fan_out", "cycle", "orphan"):
            errors.append({"path": path + ".relation", "msg": "relation must be fan_in, fan_out, cycle or orphan"})
        check_num("count_gt")


def validate_pack(pack, known_thresholds=None) -> dict:
    errors, warnings = [], []
    if not _is_obj(pack):
        return {"ok": False, "errors": [{"path": "", "msg": "pack must be an object"}], "warnings": warnings}
    if pack.get("layer") not in LAYERS:
        errors.append({"path": "layer", "msg": "layer must be one of: " + ", ".join(LAYERS)})
    if "version" in pack and not isinstance(pack["version"], (str, int, float)):
        errors.append({"path": "version", "msg": "must be a string or number"})
    thresholds = pack.get("thresholds") if _is_obj(pack.get("thresholds")) else {}
    if "thresholds" in pack and not _is_obj(pack["thresholds"]):
        errors.append({"path": "thresholds", "msg": "must be an object"})
    for k, v in thresholds.items():
        if not _is_num(v):
            errors.append({"path": "thresholds." + k, "msg": "must be a number"})
    global_names = list(thresholds) + list(known_thresholds or [])
    rules = pack.get("rules", [])
    if not isinstance(rules, list):
        errors.append({"path": "rules", "msg": "must be a list"})
        rules = []
    seen = set()
    for i, r in enumerate(rules):
        p = "rules[%d]" % i
        if not _is_obj(r):
            errors.append({"path": p, "msg": "rule must be an object"})
            continue
        rid = r.get("id")
        if not isinstance(rid, str) or not ID_RE.match(rid):
            errors.append({"path": p + ".id", "msg": "id must look like ABC-123 or CUS-PRC-014"})
        elif rid in seen:
            errors.append({"path": p + ".id", "msg": "duplicate id " + rid})
        else:
            seen.add(rid)
        if not r.get("title"):
            errors.append({"path": p + ".title", "msg": "required"})
        if r.get("severity") not in SEVERITIES:
            errors.append({"path": p + ".severity", "msg": "must be one of: " + ", ".join(SEVERITIES)})
        if "enforcement" in r and r["enforcement"] not in ENFORCEMENTS:
            errors.append({"path": p + ".enforcement", "msg": "must be one of: " + ", ".join(ENFORCEMENTS)})
        if "evaluation" in r and r["evaluation"] not in EVALUATIONS:
            errors.append({"path": p + ".evaluation", "msg": "must be one of: " + ", ".join(EVALUATIONS)})
        if "status" in r and r["status"] not in STATUSES:
            errors.append({"path": p + ".status", "msg": "must be one of: " + ", ".join(STATUSES)})
        if "personas" in r and (not isinstance(r["personas"], list) or any(x not in PERSONAS for x in r["personas"])):
            errors.append({"path": p + ".personas", "msg": "must be a list of: " + ", ".join(PERSONAS)})
        if "thresholds" in r:
            if not _is_obj(r["thresholds"]):
                errors.append({"path": p + ".thresholds", "msg": "must be an object"})
            else:
                for k, v in r["thresholds"].items():
                    if not _is_num(v):
                        errors.append({"path": p + ".thresholds." + k, "msg": "must be a number"})
        if not r.get("message"):
            errors.append({"path": p + ".message", "msg": "required (shown to users)"})
        if not r.get("fix"):
            warnings.append({"path": p + ".fix", "msg": "no fix text; users will not see how to resolve it"})
        if "applies_to" in r and not _is_obj(r["applies_to"]):
            errors.append({"path": p + ".applies_to", "msg": "must be an object"})
        names = global_names + (list(r["thresholds"]) if _is_obj(r.get("thresholds")) else [])
        _validate_detector(r.get("detector"), p + ".detector", errors, names)
        if "messages" in r and not _is_obj(r["messages"]):
            errors.append({"path": p + ".messages", "msg": "must map language codes to {message, why, fix}"})
    overrides = pack.get("overrides", [])
    if not isinstance(overrides, list):
        errors.append({"path": "overrides", "msg": "must be a list"})
        overrides = []
    if pack.get("layer") == "baseline" and overrides:
        errors.append({"path": "overrides", "msg": "the baseline layer cannot carry overrides"})
    allowed_set = ["severity", "enforcement", "status", "thresholds", "personas", "message", "fix"]
    for i, o in enumerate(overrides):
        p = "overrides[%d]" % i
        if not _is_obj(o) or not isinstance(o.get("rule_id"), str):
            errors.append({"path": p + ".rule_id", "msg": "required"})
            continue
        s = o.get("set")
        if not _is_obj(s) or not s:
            errors.append({"path": p + ".set", "msg": "must set at least one field"})
            continue
        for k in s:
            if k not in allowed_set:
                errors.append({"path": p + ".set." + k, "msg": "field cannot be overridden"})
        if "severity" in s and s["severity"] not in SEVERITIES:
            errors.append({"path": p + ".set.severity", "msg": "invalid severity"})
        if "enforcement" in s and s["enforcement"] not in ENFORCEMENTS:
            errors.append({"path": p + ".set.enforcement", "msg": "invalid enforcement"})
        if "status" in s and s["status"] not in ("active", "disabled"):
            errors.append({"path": p + ".set.status", "msg": "override status may only be active or disabled"})
        weakens = s.get("status") == "disabled" or "severity" in s or "enforcement" in s
        if weakens:
            if not o.get("justification") or len(str(o["justification"]).strip()) < 10:
                errors.append({"path": p + ".justification", "msg": "a justification of at least 10 characters is required to disable or change a rule"})
            if not o.get("expires") or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(o["expires"])):
                errors.append({"path": p + ".expires", "msg": "an expiry date (YYYY-MM-DD) is required to disable or change a rule"})
    if pack.get("layer") == "baseline" and any(_is_obj(r) and str(r.get("id", "")).startswith("CUS-") for r in rules):
        warnings.append({"path": "rules", "msg": "baseline pack contains CUS- rules; customer rules normally live in the customer layer"})
    return {"ok": not errors, "errors": errors, "warnings": warnings}


# ------------------------------------------------------------------ merge
def merge_packs(packs, now=None) -> dict:
    today = _today(now)
    ordered = sorted([p for p in (packs or []) if p], key=lambda p: LAYERS.index(p["layer"]) if p.get("layer") in LAYERS else 99)
    rules, order, thresholds, tsrc, versions, notices = {}, [], {}, {}, {}, []
    for pack in ordered:
        layer = pack["layer"]
        versions[layer] = js_str(pack["version"]) if pack.get("version") is not None else "0"
        for k, v in (pack.get("thresholds") or {}).items():
            thresholds[k] = v
            tsrc[k] = layer
        for r in pack.get("rules") or []:
            if r["id"] in rules:
                if rules[r["id"]]["_source"]["rule"] == "baseline" and layer != "baseline":
                    notices.append({"rule_id": r["id"], "layer": layer, "msg": "cannot redefine a baseline rule; use an override"})
                    continue
            else:
                order.append(r["id"])
            e = copy.deepcopy(r)
            e["enforcement"] = e.get("enforcement") or "warn"
            e["evaluation"] = e.get("evaluation") or "Auto"
            e["status"] = e.get("status") or "active"
            e["thresholds"] = e.get("thresholds") or {}
            e["_source"] = {"rule": layer, "severity": layer, "enforcement": layer, "status": layer,
                            "thresholds": {k: layer for k in e["thresholds"]}}
            rules[r["id"]] = e
        for o in pack.get("overrides") or []:
            target = rules.get(o.get("rule_id"))
            if not target:
                notices.append({"rule_id": o.get("rule_id"), "layer": layer, "msg": "override for unknown rule ignored"})
                continue
            if o.get("expires") and o["expires"] < today:
                notices.append({"rule_id": o["rule_id"], "layer": layer, "msg": "override expired on %s and was ignored" % o["expires"]})
                continue
            for k, v in o["set"].items():
                if k == "thresholds":
                    for t, tv in (v or {}).items():
                        target["thresholds"][t] = tv
                        target["_source"]["thresholds"][t] = layer
                else:
                    target[k] = copy.deepcopy(v)
                    target["_source"][k] = layer
            target.setdefault("_overrides", []).append({"layer": layer, "set": o["set"], "justification": o.get("justification"),
                                                        "expires": o.get("expires"), "by": o.get("by")})
    return {"engine": ENGINE_VERSION, "versions": versions, "thresholds": thresholds, "thresholdSource": tsrc,
            "rules": [rules[i] for i in order], "notices": notices}


# ------------------------------------------------------------------ evaluation
def _resolve_threshold(name, rule, eff):
    if name in (rule.get("thresholds") or {}):
        return rule["thresholds"][name]
    if eff and name in (eff.get("thresholds") or {}):
        return eff["thresholds"][name]
    return None


def _resolve_num(v, rule, eff):
    if _is_obj(v) and v.get("threshold_ref"):
        return _resolve_threshold(v["threshold_ref"], rule, eff)
    return v


def _line_of(text, index):
    return text.count("\n", 0, index) + 1


def _facts_for(target):
    if "_facts" in target:
        return target["_facts"]
    kind = target.get("kind")
    if kind in (None, "bml"):
        f = _bml.analyse(target.get("text") or "")
    else:
        f = {"lines": 0, "lines_total": 0, "complexity": 0, "nesting": 0, "nesting_line": 0, "calls": [], "numbers": [], "strings": [], "loops": []}
        t = str(target.get("text") or "")
        if t:
            f["lines_total"] = len(t.split("\n"))
            f["lines"] = len([l for l in t.split("\n") if l.strip()])
    f["length_chars"] = len(str(target.get("text") or ""))
    for k, v in (target.get("metrics") or {}).items():
        f[k] = v
    target["_facts"] = f
    return f


class _Unsupported(Exception):
    pass


def _run(det, rule, target, ctx, eff):
    hits = []
    t = det["type"]
    kind = target.get("kind") or "bml"
    if t == "pattern":
        if kind not in (det.get("targets") or ["bml"]):
            return []
        raw = str(target.get("text") or "")[:MAX_TEXT]
        text = strip_code(raw) if det.get("code_only") and kind not in ("html", "template", "css") else raw
        rx = _regex(det["regex"], det.get("flags"))
        mx = min(det.get("max_hits") or MAX_HITS, MAX_HITS)
        for m in rx.finditer(text):
            hits.append({"line": _line_of(text, m.start()), "detail": raw[m.start():m.end()][:120].strip(" \t\r\n")})
            if len(hits) >= mx:
                break
        return hits
    if t == "ast_query":
        if kind != "bml":
            return []
        f = _facts_for(target)
        name_re = _regex(det["name_regex"], "i") if det.get("name_regex") else None
        assign_re = _regex(det["assign_to_regex"], "i") if det.get("assign_to_regex") else None
        value_re = _regex(det["value_regex"], "i") if det.get("value_regex") else None
        lower = [str(s).lower() for s in det.get("name_in") or []]

        def num_ok(v):
            for op in ("gt", "gte", "lt", "lte"):
                if op in det:
                    lim = _resolve_num(det[op], rule, eff)
                    if not _is_num(lim) or not _compare(v, op, lim):
                        return False
            return True

        node = det["node"]
        if node == "call":
            for c in f["calls"]:
                if det.get("inside") == "loop" and not c["in_loop"]:
                    continue
                if lower and c["name"].lower() not in lower and c["name"].split(".")[-1].lower() not in lower:
                    continue
                if name_re and not name_re.search(c["name"]):
                    continue
                hits.append({"line": c["line"], "detail": c["name"] + "()" + (" inside a loop" if c["in_loop"] else "")})
        elif node == "numeric_literal":
            for n in f["numbers"]:
                if det.get("inside") == "loop" and not n["in_loop"]:
                    continue
                if assign_re and not (n["assign_to"] and assign_re.search(n["assign_to"])):
                    continue
                if not num_ok(n["value"]):
                    continue
                hits.append({"line": n["line"], "detail": (n["assign_to"] + " = " if n["assign_to"] else "") + js_str(n["value"])})
        elif node == "string_literal":
            for s in f["strings"]:
                if det.get("inside") == "loop" and not s["in_loop"]:
                    continue
                if assign_re and not (s["assign_to"] and assign_re.search(s["assign_to"])):
                    continue
                if value_re and not value_re.search(s["value"]):
                    continue
                hits.append({"line": s["line"], "detail": '"' + s["value"][:60] + '"'})
        elif node == "loop":
            dlim = _resolve_num(det["depth_gt"], rule, eff) if "depth_gt" in det else 0
            for l in f["loops"]:
                if l["depth"] > dlim:
                    hits.append({"line": l["line"], "detail": "loop depth %d" % l["depth"]})
        return hits[:MAX_HITS]
    if t == "metric":
        f = _facts_for(target)
        val = f.get(det["metric"])
        if val is None:
            raise _Unsupported("metric %s not available" % det["metric"])
        lim = _resolve_threshold(det["threshold_ref"], rule, eff) if "threshold_ref" in det else det.get("value")
        if not _is_num(lim):
            raise _Unsupported("threshold not set")
        if _compare(val, det["operator"], lim):
            line = (f.get("nesting_line") or 1) if det["metric"] == "nesting" else (1 if det["metric"] in ("lines", "lines_total", "complexity", "length_chars") else None)
            hits.append({"line": line, "detail": "%s %s (limit %s)" % (det["metric"], js_str(val), js_str(lim)), "value": val, "limit": lim})
        return hits
    if t == "metadata":
        meta = (target.get("metadata") or {}).get(det["object"]) if target.get("metadata") else None
        if meta is None:
            raise _Unsupported("no %s metadata on this page" % det["object"])
        items = meta if isinstance(meta, list) else [meta]
        expected = _resolve_threshold(det["threshold_ref"], rule, eff) if "threshold_ref" in det else det.get("value")
        for idx, it in enumerate(items):
            v = _get_path(it, det["field"])
            op = det["operator"]
            if op == "exists":
                bad = v is not None and v != ""
            elif op == "missing":
                bad = v is None or v == ""
            elif op == "in":
                bad = isinstance(expected, list) and js_str(v) in [js_str(x) for x in expected]
            elif op == "not_in":
                bad = isinstance(expected, list) and js_str(v) not in [js_str(x) for x in expected]
            elif op == "regex":
                bad = v is not None and bool(_regex(expected, "i").search(js_str(v)))
            elif op == "not_regex":
                bad = v is None or not _regex(expected, "i").search(js_str(v))
            else:
                if v is None:
                    bad = False
                else:
                    a = v
                    if _is_num(expected):
                        try:
                            a = float(v)
                        except (TypeError, ValueError):
                            a = float("nan")
                    bad = _compare(a, op, expected)
            if bad:
                nm = None
                if _is_obj(it):
                    nm = it.get(det.get("name_field") or "name") or it.get("variableName") or it.get("id")
                nm = nm or "%s[%d]" % (det["object"], idx)
                hits.append({"line": None, "detail": "%s: %s = %s" % (js_str(nm), det["field"], js_json(v))})
        return hits[:MAX_HITS]
    if t == "dom":
        dom = (ctx or {}).get("dom")
        if not callable(dom):
            raise _Unsupported("page checks run only in the browser")
        r = dom(det["selector_ref"])
        if not r or r.get("unknown"):
            raise _Unsupported("selector %s not in the selector pack" % det["selector_ref"])
        cond = det["condition"]
        fail = (cond == "exists" and r.get("exists")) or (cond == "absent" and not r.get("exists")) or \
            (cond == "text_matches" and r.get("exists") and _regex(det["text_regex"], "i").search(r.get("text") or ""))
        if fail:
            hits.append({"line": None, "detail": "%s %s" % (det["selector_ref"], cond)})
        return hits
    if t == "composite":
        if "not" in det:
            inner = _run(det["not"], rule, target, ctx, eff)
            return [] if inner else [{"line": None, "detail": NOT_FOUND}]
        subs = det.get("all") or det.get("any") or []
        results = []
        for d in subs:
            try:
                results.append(_run(d, rule, target, ctx, eff))
            except _Unsupported:
                if "all" in det:
                    raise _Unsupported("part of the condition cannot be checked here")
                results.append(None)
        with_hits = [x for x in results if x]
        fire = len(with_hits) == len(subs) if "all" in det else len(with_hits) > 0
        if not fire:
            return []
        for x in with_hits:
            hits.extend(x)
        located = [h for h in hits if h["detail"] != NOT_FOUND]
        return (located or hits)[:MAX_HITS]
    if t in SERVER_ONLY:
        raise _Unsupported("%s rules are decided by CPQ 360 or a reviewer" % t)
    raise _Unsupported("unknown detector " + str(t))


def _applies(rule, target, ctx):
    a = rule.get("applies_to")
    if not a:
        return True
    ctx = ctx or {}
    if a.get("objects") and target.get("objectType") not in a["objects"]:
        return False
    if a.get("kinds") and (target.get("kind") or "bml") not in a["kinds"]:
        return False
    if a.get("pages") and ctx.get("pageType") and ctx["pageType"] not in a["pages"]:
        return False
    if a.get("ui") and ctx.get("ui") and ctx["ui"] not in a["ui"]:
        return False
    if a.get("environments") and ctx.get("envType") and ctx["envType"] not in a["environments"]:
        return False
    return True


def _fill(template, rule, eff, hit=None):
    if not template:
        return ""
    template = str(template)
    if not hit:
        template = re.sub(r":?\s*\{(detail|value)\}", "", template)

    def rep(m):
        name = m.group(1)
        if name == "detail" and hit:
            return hit["detail"]
        if name == "value" and hit and hit.get("value") is not None:
            return js_str(hit["value"])
        t = _resolve_threshold(name, rule, eff)
        return m.group(0) if t is None else js_str(t)
    return re.sub(r"\{([A-Za-z0-9_]+)\}", rep, str(template))


def _text_for(rule, lang):
    loc = (rule.get("messages") or {}).get(lang) if lang else None
    loc = loc or {}
    return {"message": loc.get("message") or rule.get("message"), "why": loc.get("why") or rule.get("why") or "",
            "fix": loc.get("fix") or rule.get("fix") or ""}


def evaluate(eff, target, ctx=None, role=None, lang=None, include_draft=False, only_ids=None, timings=None) -> list[dict]:
    target = dict(target or {})
    out = []
    for rule in eff.get("rules") or []:
        if only_ids is not None and rule["id"] not in only_ids:
            continue
        st = rule.get("status") or "active"
        if st in ("disabled", "retired"):
            continue
        if st != "active" and not include_draft:
            continue
        if role and role != "admin" and rule.get("personas") and role not in rule["personas"]:
            continue
        tx = _text_for(rule, lang)
        base = {"rule_id": rule["id"], "title": rule.get("title"), "family": rule.get("family"), "severity": rule.get("severity"),
                "enforcement": rule.get("enforcement") or "warn", "evaluation": rule.get("evaluation") or "Auto",
                "why": tx["why"], "fix": tx["fix"], "source": (rule.get("_source") or {}).get("rule"), "candidate": False, "hits": []}
        if not _applies(rule, target, ctx):
            base["status"] = "NOT_APPLICABLE"
            base["message"] = ""
            out.append(base)
            continue
        t0 = time.perf_counter()
        try:
            hits = _run(rule["detector"], rule, target, ctx, eff)
            unsupported = None
        except _Unsupported as e:
            hits, unsupported = [], str(e)
        except Exception as e:  # a bad rule never breaks the run
            hits, unsupported = [], "rule error: " + str(e)
        ms = (time.perf_counter() - t0) * 1000
        if timings is not None:
            timings[rule["id"]] = timings.get(rule["id"], 0) + ms
        if unsupported:
            base.update(status="NOT_TESTED", reason=unsupported, message=_fill(tx["message"], rule, eff))
            out.append(base)
            continue
        base["hits"] = [{"line": h["line"], "detail": h["detail"], "message": _fill(tx["message"], rule, eff, h)} for h in hits]
        ev = rule.get("evaluation") or "Auto"
        if hits:
            if ev == "Hybrid":
                base.update(status="NOT_TESTED", candidate=True, reason="candidate - confirm by scenario")
            elif ev in ("Scenario", "Manual"):
                base.update(status="NOT_TESTED", candidate=True, reason="decided by a reviewer")
            else:
                base["status"] = "FAIL"
        else:
            base["status"] = "NOT_TESTED" if ev in ("Scenario", "Manual") else "PASS"
            if base["status"] == "NOT_TESTED":
                base["reason"] = "needs a scenario or reviewer record"
        base["message"] = base["hits"][0]["message"] if base["hits"] else _fill(tx["message"], rule, eff)
        out.append(base)
    return out


def summarize(results) -> dict:
    s = {"PASS": 0, "FAIL": 0, "NOT_TESTED": 0, "NOT_APPLICABLE": 0, "candidates": 0,
         "bySeverity": {"Critical": 0, "High": 0, "Medium": 0, "Low": 0}, "gateFails": 0}
    for r in results:
        s[r["status"]] = s.get(r["status"], 0) + 1
        if r.get("candidate"):
            s["candidates"] += 1
        if r["status"] == "FAIL":
            s["bySeverity"][r["severity"]] += 1
            if r["enforcement"] == "gate":
                s["gateFails"] += 1
    decided = s["PASS"] + s["FAIL"]
    s["passRate"] = js_round1(100 * s["PASS"] / decided) if decided else None
    s["coverage"] = js_round1(100 * decided / (decided + s["NOT_TESTED"])) if (decided + s["NOT_TESTED"]) else None
    s["readiness"] = "BLOCKED" if s["bySeverity"]["Critical"] > 0 else ("PENDING" if s["FAIL"] > 0 or s["NOT_TESTED"] > 0 else "READY")
    return s


def counters(eff, facts) -> list[dict]:
    defs = [("lines", "Lines", "bml_max_lines"), ("complexity", "Complexity", "bml_max_complexity"), ("nesting", "Nesting", "bml_max_nesting")]
    out = []
    for key, label, th in defs:
        limit = (eff.get("thresholds") or {}).get(th)
        value = facts.get(key) or 0
        state = "ok"
        if _is_num(limit):
            if value > limit:
                state = "red"
            elif value >= 0.8 * limit:
                state = "amber"
        out.append({"key": key, "label": label, "value": value, "limit": limit, "state": state,
                    "source": (eff.get("thresholdSource") or {}).get(th)})
    return out
