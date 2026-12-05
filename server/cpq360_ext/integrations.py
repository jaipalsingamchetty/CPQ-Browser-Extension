"""Defect creation in Jira (REST v2) or Azure DevOps (work items API 7.0).

Configured by environment variables; when a target is not configured the defect
is stored as 'queued' and can be exported as CSV for import (the same route the
CPQ 360 report centre already offers).

Jira:   CPQ360_JIRA_URL, CPQ360_JIRA_USER, CPQ360_JIRA_TOKEN, CPQ360_JIRA_PROJECT, CPQ360_JIRA_ISSUETYPE (default Bug)
Azure:  CPQ360_ADO_ORG_URL (https://dev.azure.com/org), CPQ360_ADO_PROJECT, CPQ360_ADO_PAT, CPQ360_ADO_TYPE (default Bug)
"""
from __future__ import annotations

import base64
import csv
import io
import json
import os
import urllib.error
import urllib.parse
import urllib.request

SEV_TO_JIRA = {"Critical": "Highest", "High": "High", "Medium": "Medium", "Low": "Low"}
SEV_TO_ADO = {"Critical": "1 - Critical", "High": "2 - High", "Medium": "3 - Medium", "Low": "4 - Low"}


def _env(name):
    return os.environ.get(name, "").strip()


def configured() -> list:
    out = []
    if all(_env(k) for k in ("CPQ360_JIRA_URL", "CPQ360_JIRA_USER", "CPQ360_JIRA_TOKEN", "CPQ360_JIRA_PROJECT")):
        out.append("jira")
    if all(_env(k) for k in ("CPQ360_ADO_ORG_URL", "CPQ360_ADO_PROJECT", "CPQ360_ADO_PAT")):
        out.append("ado")
    return out


def describe(d: dict) -> str:
    c = d.get("context") or {}
    parts = [d.get("description") or "", ""]
    if d.get("rule_id"):
        parts.append("Guardrail rule: %s" % d["rule_id"])
    parts.append("Object: %s (%s)" % (c.get("objectName") or "-", c.get("objectType") or "-"))
    parts.append("Site: %s (%s)" % (c.get("host") or "-", c.get("env") or "-"))
    if c.get("url"):
        parts.append("Page: %s" % c["url"])
    if c.get("packVersions"):
        parts.append("Rule packs: %s" % ", ".join("%s %s" % kv for kv in c["packVersions"].items()))
    if d.get("steps"):
        parts += ["", "Steps to reproduce:", d["steps"]]
    parts += ["", "Raised from CPQ 360 Assist."]
    return "\n".join(parts).strip()


def _post(url, headers, body, timeout=20):
    req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8") or "{}")


def create(d: dict) -> dict:
    target = d.get("target")
    if target not in configured():
        return {"status": "queued", "note": "%s is not configured on the server; the defect is queued for CSV export." % (target or "target")}
    try:
        if target == "jira":
            base = _env("CPQ360_JIRA_URL").rstrip("/")
            auth = base64.b64encode(("%s:%s" % (_env("CPQ360_JIRA_USER"), _env("CPQ360_JIRA_TOKEN"))).encode()).decode()
            body = {"fields": {"project": {"key": _env("CPQ360_JIRA_PROJECT")}, "summary": d["title"][:250],
                               "issuetype": {"name": _env("CPQ360_JIRA_ISSUETYPE") or "Bug"}, "description": describe(d),
                               "labels": ["cpq360"] + ([d["rule_id"]] if d.get("rule_id") else []),
                               "priority": {"name": SEV_TO_JIRA.get(d.get("severity"), "Medium")}}}
            res = _post(base + "/rest/api/2/issue", {"Authorization": "Basic " + auth, "Content-Type": "application/json", "Accept": "application/json"}, body)
            return {"status": "created", "key": res.get("key"), "url": "%s/browse/%s" % (base, res.get("key"))}
        if target == "ado":
            org = _env("CPQ360_ADO_ORG_URL").rstrip("/")
            proj = urllib.parse.quote(_env("CPQ360_ADO_PROJECT"))
            wtype = urllib.parse.quote(_env("CPQ360_ADO_TYPE") or "Bug")
            auth = base64.b64encode((":" + _env("CPQ360_ADO_PAT")).encode()).decode()
            ops = [{"op": "add", "path": "/fields/System.Title", "value": d["title"][:250]},
                   {"op": "add", "path": "/fields/Microsoft.VSTS.TCM.ReproSteps", "value": describe(d).replace("\n", "<br>")},
                   {"op": "add", "path": "/fields/Microsoft.VSTS.Common.Severity", "value": SEV_TO_ADO.get(d.get("severity"), "3 - Medium")},
                   {"op": "add", "path": "/fields/System.Tags", "value": "cpq360" + ("; " + d["rule_id"] if d.get("rule_id") else "")}]
            req = urllib.request.Request("%s/%s/_apis/wit/workitems/$%s?api-version=7.0" % (org, proj, wtype),
                                         data=json.dumps(ops).encode(), method="POST",
                                         headers={"Authorization": "Basic " + auth, "Content-Type": "application/json-patch+json"})
            with urllib.request.urlopen(req, timeout=20) as r:
                res = json.loads(r.read().decode())
            return {"status": "created", "key": str(res.get("id")), "url": (res.get("_links") or {}).get("html", {}).get("href")}
    except urllib.error.HTTPError as e:
        return {"status": "failed", "error": "%s returned HTTP %s" % (target, e.code), "note": "Stored on the server; retry or export as CSV."}
    except Exception as e:  # network, DNS, timeouts
        return {"status": "failed", "error": "%s: %s" % (target, e), "note": "Stored on the server; retry or export as CSV."}
    return {"status": "queued"}


def csv_export(defects: list, target: str) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    if target == "ado":
        w.writerow(["Work Item Type", "Title", "Repro Steps", "Severity", "Tags"])
        for d in defects:
            w.writerow(["Bug", d.get("title"), describe(d), SEV_TO_ADO.get(d.get("severity"), "3 - Medium"), "cpq360; " + (d.get("rule_id") or "")])
    else:
        w.writerow(["Summary", "Issue Type", "Priority", "Description", "Labels"])
        for d in defects:
            w.writerow([d.get("title"), "Bug", SEV_TO_JIRA.get(d.get("severity"), "Medium"), describe(d), "cpq360 " + (d.get("rule_id") or "")])
    return buf.getvalue()
