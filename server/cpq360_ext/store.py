"""File-based storage for the reference extension API.

Layout under the data directory:
  keys.json                    API keys (SHA-256 hashes only) -> user, role
  settings.json                panels per role, policy, environments, defect targets
  packs/<layer>/v<N>.json      published rule-pack versions (immutable)
  packs/<layer>/meta.json      active version, pilot rollout, draft, history
  selectors/active.json        selector pack served to the extension
  export.json                  normalised CPQ 360 assessment export (context data)
  evidence/<id>.json           submitted reviewer evidence
  defects/<id>.json            defects (and their Jira / Azure DevOps result)
  audit.jsonl                  append-only audit log

All writes go through a temp file + rename so a crash never leaves half a file.
"""
from __future__ import annotations

import copy
import datetime as dt
import hashlib
import json
import os
import secrets
import threading
from pathlib import Path

from . import rules as engine

LAYERS = engine.LAYERS
DEFAULT_SETTINGS = {
    "panels": {
        "developer": ["guidelines", "findings", "impact", "defect", "rules"],
        "tester": ["guidelines", "evidence", "defect", "findings", "impact"],
        "analyst": ["findings", "guidelines", "impact", "defect"],
        "sales": ["guidelines", "defect"],
        "admin": ["guidelines", "findings", "impact", "evidence", "defect", "rules"],
    },
    "policy": {"freshnessDays": 14, "recordOnProd": False, "defectTargets": ["jira", "ado"], "ruleBudgetMs": 50},
    "environments": [],
}
ROLES = ["developer", "tester", "analyst", "sales", "admin", "approver", "portal"]


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class StoreError(Exception):
    def __init__(self, status: int, message: str, detail=None):
        super().__init__(message)
        self.status = status
        self.message = message
        self.detail = detail


class Store:
    def __init__(self, root: str | os.PathLike):
        self.root = Path(root)
        self.lock = threading.RLock()
        for d in ("packs", "selectors", "evidence", "defects"):
            (self.root / d).mkdir(parents=True, exist_ok=True)
        for layer in LAYERS:
            (self.root / "packs" / layer).mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------ io
    def _read(self, path: Path, default=None):
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except FileNotFoundError:
            return copy.deepcopy(default)

    def _write(self, path: Path, data) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.replace(tmp, path)

    def audit(self, user: str, action: str, target: str, detail=None) -> None:
        entry = {"at": now_iso(), "user": user, "action": action, "target": target, "detail": detail}
        with self.lock, open(self.root / "audit.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def audit_tail(self, n: int = 200) -> list:
        p = self.root / "audit.jsonl"
        if not p.exists():
            return []
        with open(p, "r", encoding="utf-8") as f:
            lines = f.readlines()[-n:]
        return [json.loads(l) for l in lines if l.strip()]

    # ------------------------------------------------------------ keys
    @staticmethod
    def _hash(key: str) -> str:
        return hashlib.sha256(key.encode("utf-8")).hexdigest()

    def create_key(self, user: str, role: str) -> str:
        if role not in ROLES:
            raise StoreError(400, "role must be one of: " + ", ".join(ROLES))
        key = "c360_" + secrets.token_urlsafe(32)
        with self.lock:
            keys = self._read(self.root / "keys.json", {})
            keys[self._hash(key)] = {"user": user, "role": role, "created": now_iso()}
            self._write(self.root / "keys.json", keys)
        self.audit("system", "key.create", user, {"role": role})
        return key

    def revoke_user(self, user: str) -> int:
        with self.lock:
            keys = self._read(self.root / "keys.json", {})
            gone = [k for k, v in keys.items() if v["user"] == user]
            for k in gone:
                del keys[k]
            self._write(self.root / "keys.json", keys)
        self.audit("system", "key.revoke", user, {"count": len(gone)})
        return len(gone)

    def user_for(self, key: str):
        if not key:
            return None
        keys = self._read(self.root / "keys.json", {})
        return keys.get(self._hash(key))

    # ------------------------------------------------------------ settings
    def settings(self) -> dict:
        s = self._read(self.root / "settings.json", {})
        out = copy.deepcopy(DEFAULT_SETTINGS)
        for k, v in s.items():
            if isinstance(v, dict) and isinstance(out.get(k), dict):
                out[k].update(v)
            else:
                out[k] = v
        return out

    def save_settings(self, patch: dict, user: str) -> dict:
        allowed = {"panels", "policy", "environments"}
        bad = [k for k in patch if k not in allowed]
        if bad:
            raise StoreError(400, "unknown settings: " + ", ".join(bad))
        with self.lock:
            s = self._read(self.root / "settings.json", {})
            s.update(patch)
            self._write(self.root / "settings.json", s)
        self.audit(user, "settings.update", "settings", patch)
        return self.settings()

    # ------------------------------------------------------------ selectors
    def selectors(self):
        return self._read(self.root / "selectors" / "active.json", None)

    def save_selectors(self, pack: dict, user: str):
        if not isinstance(pack, dict) or not isinstance(pack.get("pages"), list) or not isinstance(pack.get("selectors"), dict):
            raise StoreError(400, "selector pack needs a pages list and a selectors object")
        for i, p in enumerate(pack["pages"]):
            if not isinstance(p, dict) or not p.get("id"):
                raise StoreError(400, "pages[%d] needs an id" % i)
            url = (p.get("match") or {}).get("url")
            if url:
                reason = engine.unsafe_regex_reason(url)
                if reason:
                    raise StoreError(400, "pages[%d].match.url regex %s" % (i, reason))
        with self.lock:
            old = self.selectors()
            self._write(self.root / "selectors" / "active.json", pack)
            if old:
                self._write(self.root / "selectors" / ("previous-%s.json" % dt.datetime.now().strftime("%Y%m%d%H%M%S")), old)
        self.audit(user, "selectors.publish", pack.get("version", "?"))
        return pack

    # ------------------------------------------------------------ export
    def export(self):
        return self._read(self.root / "export.json", None)

    def save_export(self, data: dict, user: str):
        with self.lock:
            self._write(self.root / "export.json", data)
        self.audit(user, "export.load", "export", {"findings": len(data.get("findings", []))})

    # ------------------------------------------------------------ rule packs
    def _meta_path(self, layer):
        return self.root / "packs" / layer / "meta.json"

    def meta(self, layer: str) -> dict:
        if layer not in LAYERS:
            raise StoreError(404, "unknown layer " + layer)
        return self._read(self._meta_path(layer), {"active": None, "versions": [], "draft": None, "pilot": None, "history": []})

    def pack_version(self, layer: str, version: int):
        return self._read(self.root / "packs" / layer / ("v%d.json" % int(version)), None)

    def known_thresholds(self, below: str) -> list:
        names = []
        for layer in LAYERS[:LAYERS.index(below)]:
            m = self.meta(layer)
            if m["active"]:
                p = self.pack_version(layer, m["active"]) or {}
                names += list((p.get("thresholds") or {}).keys())
        return names

    def active_packs(self, user: str | None = None) -> list:
        """Packs served to the extension; pilot users get the pilot version."""
        out = []
        for layer in LAYERS:
            m = self.meta(layer)
            ver = m["active"]
            if m.get("pilot") and user and user in (m["pilot"].get("users") or []):
                ver = m["pilot"]["version"]
            if ver:
                p = self.pack_version(layer, ver)
                if p:
                    out.append(p)
        return out

    def save_draft(self, layer: str, pack: dict, user: str) -> dict:
        if not isinstance(pack, dict):
            raise StoreError(400, "pack must be a JSON object")
        pack = copy.deepcopy(pack)
        pack["layer"] = layer
        v = engine.validate_pack(pack, known_thresholds=self.known_thresholds(layer))
        with self.lock:
            m = self.meta(layer)
            m["draft"] = {"pack": pack, "author": user, "at": now_iso(), "validation": v, "dry_run": None}
            self._write(self._meta_path(layer), m)
        self.audit(user, "pack.draft", layer, {"ok": v["ok"], "errors": len(v["errors"]), "rules": len(pack.get("rules") or [])})
        return {"validation": v, "draft": {"author": user, "rules": len(pack.get("rules") or [])}}

    def dry_run(self, layer: str, samples: list, user: str, budget_ms: float) -> dict:
        m = self.meta(layer)
        if not m["draft"]:
            raise StoreError(409, "no draft to test; save a draft first")
        draft = m["draft"]["pack"]
        if not m["draft"]["validation"]["ok"]:
            raise StoreError(409, "the draft has validation errors; fix them before a dry run", m["draft"]["validation"]["errors"])
        others = [p for p in self.active_packs() if p["layer"] != layer]
        before = engine.merge_packs(self.active_packs())
        after = engine.merge_packs(others + [draft])
        samples = samples or self._samples_from_export()
        if not samples:
            raise StoreError(400, "no samples: send samples [{objectName, kind, text}] or load an export with source text")
        timings_after: dict = {}
        per_rule: dict = {}
        sum_before = {"FAIL": 0, "PASS": 0, "NOT_TESTED": 0}
        sum_after = {"FAIL": 0, "PASS": 0, "NOT_TESTED": 0}
        for s in samples[:2000]:
            target = {"kind": s.get("kind", "bml"), "objectType": s.get("objectType", "bml_function"), "objectName": s.get("objectName"),
                      "text": s.get("text", ""), "metrics": s.get("metrics"), "metadata": s.get("metadata")}
            rb = engine.evaluate(before, target)
            ra = engine.evaluate(after, target, include_draft=True, timings=timings_after)
            for r in rb:
                if r["status"] in sum_before:
                    sum_before[r["status"]] += 1
            for r in ra:
                if r["status"] in sum_after:
                    sum_after[r["status"]] += 1
                pr = per_rule.setdefault(r["rule_id"], {"rule_id": r["rule_id"], "fail": 0, "pass": 0, "not_tested": 0, "hits": 0, "examples": []})
                if r["status"] == "FAIL":
                    pr["fail"] += 1
                elif r["status"] == "PASS":
                    pr["pass"] += 1
                elif r["status"] == "NOT_TESTED":
                    pr["not_tested"] += 1
                pr["hits"] += len(r["hits"])
                if r["hits"] and len(pr["examples"]) < 3:
                    pr["examples"].append({"object": s.get("objectName"), "line": r["hits"][0]["line"], "detail": r["hits"][0]["detail"]})
        n = max(1, min(len(samples), 2000))
        slow = []
        rules_by_id = {r["id"]: r for r in after["rules"]}
        for rid, ms in timings_after.items():
            avg = ms / n
            if rid in per_rule:
                per_rule[rid]["avg_ms"] = round(avg, 3)
            if avg > budget_ms:
                slow.append({"rule_id": rid, "avg_ms": round(avg, 2), "enforcement": rules_by_id.get(rid, {}).get("enforcement")})
        result = {"samples": n, "before": sum_before, "after": sum_after, "rules": sorted(per_rule.values(), key=lambda x: -x["fail"]),
                  "slow": slow, "budget_ms": budget_ms, "at": now_iso(), "by": user}
        with self.lock:
            m = self.meta(layer)
            if m["draft"]:
                m["draft"]["dry_run"] = result
                self._write(self._meta_path(layer), m)
        self.audit(user, "pack.dry_run", layer, {"samples": n, "slow": len(slow)})
        return result

    def _samples_from_export(self) -> list:
        ex = self.export() or {}
        out = []
        for a in ex.get("assets") or []:
            text = a.get("source") or a.get("text") or a.get("bml")
            if text:
                out.append({"objectName": a.get("name"), "objectType": a.get("type", "bml_function"), "kind": a.get("kind", "bml"), "text": text})
        return out

    def _needs_four_eyes(self, layer: str, draft: dict) -> bool:
        cur = None
        m = self.meta(layer)
        if m["active"]:
            cur = self.pack_version(layer, m["active"])
        cur_rules = {r["id"]: r for r in (cur or {}).get("rules") or []}
        for r in draft.get("rules") or []:
            old = cur_rules.get(r.get("id"))
            if (r.get("enforcement") == "gate" or r.get("severity") == "Critical") and old != r:
                return True
            if old and (old.get("enforcement") == "gate" or old.get("severity") == "Critical") and old != r:
                return True
        removed = set(cur_rules) - {r.get("id") for r in draft.get("rules") or []}
        if any(cur_rules[i].get("enforcement") == "gate" or cur_rules[i].get("severity") == "Critical" for i in removed):
            return True
        for o in draft.get("overrides") or []:
            if o.get("set", {}).get("status") == "disabled" or "severity" in o.get("set", {}) or "enforcement" in o.get("set", {}):
                return True
        return False

    def approve(self, layer: str, user: str, rollout: dict | None = None) -> dict:
        with self.lock:
            m = self.meta(layer)
            d = m["draft"]
            if not d:
                raise StoreError(409, "no draft to approve")
            if not d["validation"]["ok"]:
                raise StoreError(409, "the draft has validation errors", d["validation"]["errors"])
            if self._needs_four_eyes(layer, d["pack"]) and d["author"] == user:
                raise StoreError(403, "four-eyes rule: this draft changes gate or Critical rules, or weakens a rule, so it must be approved by someone other than its author (%s)" % d["author"])
            dr = d.get("dry_run")
            if dr:
                bad = [s for s in dr["slow"] if s.get("enforcement") == "warn"]
                if bad:
                    raise StoreError(409, "rules over the %s ms budget cannot be published as live 'warn' rules: %s. Change them to 'inform' or 'gate', or make them faster." % (dr["budget_ms"], ", ".join(s["rule_id"] for s in bad)))
            version = (max(m["versions"]) if m["versions"] else 0) + 1
            pack = copy.deepcopy(d["pack"])
            pack["version"] = str(version) if not pack.get("version_label") else "%s (%s)" % (version, pack["version_label"])
            pack["published"] = {"version": version, "at": now_iso(), "author": d["author"], "approver": user}
            self._write(self.root / "packs" / layer / ("v%d.json" % version), pack)
            m["versions"].append(version)
            entry = {"version": version, "at": now_iso(), "author": d["author"], "approver": user}
            if rollout and rollout.get("mode") == "pilot":
                users = [u for u in rollout.get("users") or [] if isinstance(u, str)]
                if not users:
                    raise StoreError(400, "pilot rollout needs a list of users")
                m["pilot"] = {"version": version, "users": users, "since": now_iso()}
                entry["rollout"] = "pilot"
            else:
                m["active"] = version
                m["pilot"] = None
                entry["rollout"] = "all"
            m["draft"] = None
            m["history"].append(entry)
            self._write(self._meta_path(layer), m)
        self.audit(user, "pack.publish", layer, entry)
        return {"version": version, "rollout": entry["rollout"]}

    def promote_pilot(self, layer: str, user: str) -> dict:
        with self.lock:
            m = self.meta(layer)
            if not m.get("pilot"):
                raise StoreError(409, "no pilot version to promote")
            m["active"] = m["pilot"]["version"]
            m["history"].append({"version": m["active"], "at": now_iso(), "approver": user, "rollout": "promote"})
            m["pilot"] = None
            self._write(self._meta_path(layer), m)
        self.audit(user, "pack.promote", layer, {"version": m["active"]})
        return {"active": m["active"]}

    def rollback(self, layer: str, version: int, user: str) -> dict:
        with self.lock:
            m = self.meta(layer)
            if int(version) not in m["versions"]:
                raise StoreError(404, "version %s does not exist for %s" % (version, layer))
            prev = m["active"]
            m["active"] = int(version)
            m["pilot"] = None
            m["history"].append({"version": int(version), "at": now_iso(), "approver": user, "rollout": "rollback", "from": prev})
            self._write(self._meta_path(layer), m)
        self.audit(user, "pack.rollback", layer, {"from": prev, "to": int(version)})
        return {"active": int(version), "previous": prev}

    def diff(self, layer: str, a: int, b: int) -> dict:
        pa, pb = self.pack_version(layer, a), self.pack_version(layer, b)
        if pa is None or pb is None:
            raise StoreError(404, "version not found")
        ra = {r["id"]: r for r in pa.get("rules") or []}
        rb = {r["id"]: r for r in pb.get("rules") or []}
        changed = []
        for rid in sorted(set(ra) & set(rb)):
            if ra[rid] != rb[rid]:
                fields = sorted(k for k in set(ra[rid]) | set(rb[rid]) if ra[rid].get(k) != rb[rid].get(k))
                changed.append({"rule_id": rid, "fields": fields, "from": {k: ra[rid].get(k) for k in fields}, "to": {k: rb[rid].get(k) for k in fields}})
        th = {k: {"from": (pa.get("thresholds") or {}).get(k), "to": (pb.get("thresholds") or {}).get(k)}
              for k in set(pa.get("thresholds") or {}) | set(pb.get("thresholds") or {})
              if (pa.get("thresholds") or {}).get(k) != (pb.get("thresholds") or {}).get(k)}
        return {"layer": layer, "from": a, "to": b, "added": sorted(set(rb) - set(ra)), "removed": sorted(set(ra) - set(rb)),
                "changed": changed, "thresholds": th,
                "overrides": {"from": pa.get("overrides") or [], "to": pb.get("overrides") or []} if pa.get("overrides") != pb.get("overrides") else None}

    def import_published(self, layer: str, pack: dict, user: str) -> dict:
        """Bootstrap: publish a pack directly (CLI only, e.g. the Oracle catalogue)."""
        self.save_draft(layer, pack, user)
        m = self.meta(layer)
        if not m["draft"]["validation"]["ok"]:
            raise StoreError(400, "pack is invalid", m["draft"]["validation"]["errors"])
        with self.lock:
            d = m["draft"]
            version = (max(m["versions"]) if m["versions"] else 0) + 1
            p = copy.deepcopy(d["pack"])
            p["version"] = p.get("version") or str(version)
            p["published"] = {"version": version, "at": now_iso(), "author": user, "approver": user, "import": True}
            self._write(self.root / "packs" / layer / ("v%d.json" % version), p)
            m["versions"].append(version)
            m["active"] = version
            m["draft"] = None
            m["history"].append({"version": version, "at": now_iso(), "author": user, "approver": user, "rollout": "import"})
            self._write(self._meta_path(layer), m)
        self.audit(user, "pack.import", layer, {"version": version})
        return {"version": version}

    # ------------------------------------------------------------ evidence / defects
    def _new_id(self, prefix):
        return "%s-%s-%s" % (prefix, dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d"), secrets.token_hex(3).upper())

    def save_evidence(self, payload: dict, user: dict) -> dict:
        rec = copy.deepcopy(payload)
        rec["id"] = self._new_id("EV")
        rec["submitted_by"] = user["user"]
        rec["submitted_at"] = now_iso()
        rec["status"] = "pending_approval"
        shot = rec.pop("screenshot", None)
        if shot:
            rec["screenshot_file"] = self._save_image(rec["id"], shot)
        self._write(self.root / "evidence" / (rec["id"] + ".json"), rec)
        self.audit(user["user"], "evidence.submit", rec["id"], {"rules": rec.get("rule_ids"), "result": rec.get("result")})
        return rec

    def list_evidence(self, status: str | None = None) -> list:
        out = []
        for p in sorted((self.root / "evidence").glob("EV-*.json")):
            r = self._read(p, {})
            if not status or r.get("status") == status:
                out.append(r)
        return out

    def decide_evidence(self, ev_id: str, decision: str, user: dict, note: str = "") -> dict:
        p = self.root / "evidence" / (ev_id + ".json")
        rec = self._read(p, None)
        if rec is None:
            raise StoreError(404, "evidence %s not found" % ev_id)
        if rec["status"] != "pending_approval":
            raise StoreError(409, "evidence is already " + rec["status"])
        if rec["submitted_by"] == user["user"]:
            raise StoreError(403, "you cannot approve evidence you submitted")
        if decision not in ("approved", "rejected"):
            raise StoreError(400, "decision must be approved or rejected")
        rec["status"] = decision
        rec["decided_by"] = user["user"]
        rec["decided_at"] = now_iso()
        rec["decision_note"] = note
        self._write(p, rec)
        self.audit(user["user"], "evidence." + decision, ev_id, {"note": note})
        return rec

    def save_defect(self, payload: dict, user: dict, result: dict) -> dict:
        rec = copy.deepcopy(payload)
        rec["id"] = self._new_id("DF")
        rec["raised_by"] = user["user"]
        rec["raised_at"] = now_iso()
        shot = rec.pop("screenshot", None)
        if shot:
            rec["screenshot_file"] = self._save_image(rec["id"], shot)
        rec.update(result)
        self._write(self.root / "defects" / (rec["id"] + ".json"), rec)
        self.audit(user["user"], "defect.raise", rec["id"], {"target": rec.get("target"), "status": rec.get("status"), "key": rec.get("key")})
        return rec

    def list_defects(self) -> list:
        return [self._read(p, {}) for p in sorted((self.root / "defects").glob("DF-*.json"))]

    def _save_image(self, rid: str, data_url: str):
        import base64
        if not isinstance(data_url, str) or not data_url.startswith("data:image/"):
            return None
        head, _, b64 = data_url.partition(",")
        ext = "png" if "png" in head else "jpg"
        raw = base64.b64decode(b64[: 12 * 1024 * 1024])
        name = "%s.%s" % (rid, ext)
        folder = self.root / ("evidence" if rid.startswith("EV") else "defects")
        with open(folder / name, "wb") as f:
            f.write(raw)
        return name
