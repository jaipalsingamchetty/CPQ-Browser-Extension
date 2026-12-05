"""CPQ 360 assessment export -> context data for one CPQ object.

Accepts the CPQ 360 JSON export and close variants (see docs/export-format.md).
Mirrors offlineLookup() in the extension's service worker so offline mode and
server mode show the same data.
"""
from __future__ import annotations


def _arr(x):
    return x if isinstance(x, list) else []


def normalise(d: dict) -> dict:
    root = d.get("assessment") or d.get("export") or d
    run = root.get("run") or root.get("meta") or root.get("metadata")
    if run:
        run = {"id": run.get("id") or run.get("run_id"), "date": run.get("date") or run.get("completed_at") or run.get("created_at"),
               "project": run.get("project") or run.get("project_name"), "tenant": run.get("tenant")}
    deps = root.get("dependencies")
    if deps is None and isinstance(root.get("dependency_graph"), dict):
        deps = root["dependency_graph"].get("edges")
    return {
        "run": run,
        "findings": _arr(root.get("findings")),
        "guidelines": _arr(root.get("guidelines") or root.get("guideline_results") or root.get("guideline_objects")),
        "dependencies": _arr(deps),
        "performance": _arr(root.get("performance") or root.get("hotspots")),
        "assets": _arr(root.get("assets") or root.get("inventory")),
        "gate": root.get("gate") or root.get("release_gate"),
        "packs": [p for p in _arr(root.get("rule_packs") or root.get("packs")) if isinstance(p, dict) and p.get("layer")],
        "selectors": root.get("selector_pack"),
    }


def _norm(x):
    return str(x or "").strip().lower()


def _obj_of(x: dict) -> dict:
    return x.get("object") or {"type": x.get("object_type") or x.get("objectType"),
                               "name": x.get("object_name") or x.get("objectName") or x.get("asset") or x.get("asset_name")}


def lookup(ex: dict, object_type: str | None, object_name: str | None) -> dict:
    name = _norm(object_name)

    def same(o):
        if not o:
            return False
        n = _norm(o.get("name") or o.get("object_name") or o.get("objectName") or o.get("variableName") or o.get("id"))
        t = _norm(o.get("type") or o.get("object_type") or o.get("objectType"))
        return bool(n) and n == name and (not object_type or not t or t == _norm(object_type))

    findings = [f for f in ex.get("findings", []) if same(_obj_of(f))]
    guidelines = [g for g in ex.get("guidelines", []) if same(_obj_of(g))]
    deps = ex.get("dependencies", [])
    dependents = [{"name": d.get("from") or d.get("source"), "type": d.get("from_type") or d.get("source_type"), "relation": d.get("relation") or d.get("type") or "uses"}
                  for d in deps if _norm(d.get("to") or d.get("target")) == name]
    dependencies = [{"name": d.get("to") or d.get("target"), "type": d.get("to_type") or d.get("target_type"), "relation": d.get("relation") or d.get("type") or "uses"}
                    for d in deps if _norm(d.get("from") or d.get("source")) == name]
    perf = next((p for p in ex.get("performance", []) if same(_obj_of(p)) or _norm(p.get("object_name") or p.get("name")) == name), None)
    asset = next((a for a in ex.get("assets", []) if same(a)), None)
    return {
        "run": ex.get("run"),
        "object": {"type": object_type, "name": object_name, "found": bool(asset or findings or guidelines or perf)},
        "findings": findings, "guidelines": guidelines, "dependents": dependents, "dependencies": dependencies,
        "performance": perf, "metadata": (asset or {}).get("metadata"), "gate": ex.get("gate"),
    }
