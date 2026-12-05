"""Oracle CPQ assessment guideline catalogue (Markdown) -> baseline rule pack.

The catalogue is CPQ 360's config/cpq_guidelines.md: every '### <ID> — <title>' section
with Method / Default severity / Fail when / Evidence / Remediation / Source bullets is a
rule (parsing mirrors cpqis/guidelines.py). Every rule is imported:

- rules listed under 'live' in the detector mapping run in the browser as users type;
- Scenario rules become 'scenario' rules (decided by recorded scenarios + approval);
- Manual rules become 'manual' rules (reviewer records);
- all others become 'assessment' rules, decided by the CPQ 360 assessment run.

A new catalogue version, or a change to which rules run live, is a re-import: no code change.
"""
from __future__ import annotations

import copy
import json
import re
from pathlib import Path

from . import rules as engine

RULE_RE = re.compile(r"^###\s+([A-Z]+-\d+)\s+[—–-]\s+(.+?)\s*$")
FIELD_RE = re.compile(r"^-\s+\*\*(.+?)\*\*\s+[—–-]\s+(.*)$")
LINK_RE = re.compile(r"\[([^\]]+)\]\((https?://[^)]+)\)")
REF_RE = re.compile(r"\b([A-Z]{2,5}-\d{3})\b")
METHODS = {"Static", "Hybrid", "Scenario", "Runtime", "Manual"}
SEV = {"critical": "Critical", "high": "High", "medium": "Medium", "low": "Low"}
FAMILY_NAMES = {
    "BML": "BML scripting", "DAT": "Data Tables", "COM": "Commerce design", "CFG": "Configuration", "PRC": "Pricing", "APR": "Approvals",
    "UI": "UI customisation", "REL": "Release and migration", "INT": "Integration", "DOC": "Documents", "OPS": "Runtime performance",
    "PERF": "Oracle performance best practices", "LIM": "Application boundaries and limits", "COMP": "Protocols and browsers", "ERR": "Error handling",
    "SEC": "Security", "CART": "Shopping Cart", "DEL": "Delimited data", "NUM": "String-to-number conversion", "IMG": "Images",
    "PROF": "Participant Profiles", "RST": "Configuration SOAP-to-REST migration", "XLS": "FO-to-XLS output", "XSL": "XSLT templates",
}
DEFAULT_MAPPING = Path(__file__).parent / "defaults" / "catalogue-detectors.json"


def _clean(s):
    return LINK_RE.sub(lambda m: m.group(1), s or "").strip()


def parse(text: str) -> dict:
    lines = text.splitlines()
    head = {"title": None, "version": None, "review_date": None}
    for ln in lines[:12]:
        if ln.startswith("# ") and not head["title"]:
            head["title"] = ln[2:].strip()
        m = re.match(r"\s*Version\s+(\d+(?:\.\d+)*)\.?\s*(?:Source review date\s+(.+?)\.)?", ln)
        if m:
            head["version"], head["review_date"] = m.group(1), m.group(2)
    rules, order, section, cur = {}, [], "", None
    for ln in lines:
        if ln.startswith("## "):
            section, cur = ln[3:].strip(), None
            continue
        m = RULE_RE.match(ln)
        if m:
            cur = {"id": m.group(1), "title": m.group(2).strip(), "section": section, "family": m.group(1).split("-")[0],
                   "method": None, "severity": None, "fail_when": "", "evidence": "", "remediation": "", "sources": [], "source_text": "", "extension": False}
            if cur["id"] in rules:
                raise ValueError("duplicate rule ID in catalogue: " + cur["id"])
            rules[cur["id"]] = cur
            order.append(cur["id"])
            continue
        fm = FIELD_RE.match(ln)
        if cur and fm:
            k, v = fm.group(1).strip().lower(), fm.group(2).strip()
            if k == "method":
                cur["method"] = v.split()[0].capitalize() if v else None
            elif k.startswith("default severity"):
                cur["severity"] = v.split()[0].lower() if v else None
            elif k.startswith("fail when"):
                cur["fail_when"] = _clean(v)
            elif k == "evidence":
                cur["evidence"] = _clean(v)
            elif k == "remediation":
                cur["remediation"] = _clean(v)
            elif k == "source":
                cur["source_text"] = _clean(v)
                cur["sources"] = [{"label": a, "url": u} for a, u in LINK_RE.findall(v)]
                cur["extension"] = "assessment extension" in v.lower()
    for r in rules.values():
        refs = set(REF_RE.findall(" ".join([r["fail_when"], r["evidence"], r["remediation"]]))) - {r["id"]}
        r["related"] = sorted(x for x in refs if x in rules)
        r["severity"] = r["severity"] if r["severity"] in SEV else "medium"
        r["method"] = r["method"] if r["method"] in METHODS else "Hybrid"
    return {**head, "rules": [rules[i] for i in order]}


def _sentence(s):
    s = (s or "").strip()
    return s if not s or s.endswith((".", "!", "?")) else s + "."


def build_pack(cat: dict, mapping: dict | None = None) -> tuple[dict, dict]:
    """Return (pack, report). The pack is a baseline-layer rule pack."""
    mapping = mapping or json.loads(DEFAULT_MAPPING.read_text(encoding="utf-8"))
    live = mapping.get("live") or {}
    gate = set(mapping.get("gate_rules") or [])
    meval = mapping.get("method_evaluation") or {}
    fam_pages = mapping.get("family_pages") or {}
    ids = {r["id"] for r in cat["rules"]}
    report = {"catalogue_rules": len(cat["rules"]), "live": 0, "assessment": 0, "scenario": 0, "manual": 0,
              "unknown_live_ids": sorted(set(live) - ids), "by_method": {}, "gate": 0}
    out = [copy.deepcopy(p) for p in mapping.get("policy_rules") or []]
    for r in cat["rules"]:
        report["by_method"][r["method"]] = report["by_method"].get(r["method"], 0) + 1
        sev = SEV[r["severity"]]
        lm = live.get(r["id"])
        rule = {
            "id": r["id"], "family": FAMILY_NAMES.get(r["family"], r["family"]), "title": r["title"], "severity": sev,
            "why": "Fails when: " + _sentence(r["fail_when"]), "fix": _sentence(r["remediation"]),
            "status": "active", "source": r["source_text"],
            "catalogue": {"method": r["method"], "section": r["section"], "fail_when": r["fail_when"], "evidence": r["evidence"],
                          "sources": r["sources"], "related": r["related"], "assessment_extension": r["extension"]},
        }
        if lm:
            rule["evaluation"] = lm.get("evaluation") or meval.get(r["method"], "Hybrid")
            rule["detector"] = copy.deepcopy(lm["detector"])
            rule["message"] = lm.get("message") or (r["title"] + ": {detail}.")
            if lm.get("applies_to"):
                rule["applies_to"] = copy.deepcopy(lm["applies_to"])
            report["live"] += 1
        else:
            rule["evaluation"] = meval.get(r["method"], "Hybrid")
            rule["message"] = _sentence(r["title"])
            if r["method"] == "Scenario":
                rule["detector"] = {"type": "scenario", "steps": [_sentence("Evidence to collect: " + (r["evidence"] or "a non-production scenario"))],
                                    "expected": _sentence("The fail condition does not occur: " + r["fail_when"])}
                report["scenario"] += 1
            elif r["method"] == "Manual":
                rule["detector"] = {"type": "manual", "evidence_needed": r["evidence"]}
                report["manual"] += 1
            else:
                rule["detector"] = {"type": "assessment", "evidence_needed": r["evidence"]}
                report["assessment"] += 1
            pages = fam_pages.get(r["family"])
            if pages:
                rule["applies_to"] = {"pages": list(pages)}
        if r["id"] in gate or sev == "Critical":
            rule["enforcement"] = "gate"
            report["gate"] += 1
        else:
            rule["enforcement"] = "warn" if lm else "inform"
        out.append(rule)
    pack = {
        "layer": "baseline",
        "version": "catalogue-%s" % (cat.get("version") or "unversioned"),
        "name": "%s v%s" % (cat.get("title") or "Oracle CPQ assessment guidelines", cat.get("version") or "?"),
        "description": "Imported from the CPQ 360 guideline catalogue (review date %s) with detector mapping %s. %d rules run live in the browser; the rest are decided by the CPQ 360 assessment run, recorded scenarios or reviewer records."
                       % (cat.get("review_date") or "unknown", mapping.get("version", "?"), report["live"]),
        "thresholds": dict(mapping.get("thresholds") or {}),
        "rules": out,
    }
    v = engine.validate_pack(pack)
    report["valid"] = v["ok"]
    report["errors"] = v["errors"]
    report["warnings"] = len(v["warnings"])
    report["total_rules"] = len(out)
    return pack, report


def import_file(path: str, mapping_path: str | None = None) -> tuple[dict, dict]:
    cat = parse(Path(path).read_text(encoding="utf-8"))
    mapping = json.loads(Path(mapping_path).read_text(encoding="utf-8")) if mapping_path else None
    return build_pack(cat, mapping)
