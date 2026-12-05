"""CPQ 360 extension API - reference server (Python standard library only).

Serves the /api/ext/* contract the CPQ 360 Assist extension uses, plus the
/api/admin/* rule-pack lifecycle (draft -> validate -> dry run -> four-eyes
approve -> publish / pilot -> rollback) and a small admin page at /admin.

In a CPQ 360 installation these routes are mounted in the CPQ 360 server and use
its users, projects and assessment store; this module is the reference
implementation and contract test bed (docs/api.md).
"""
from __future__ import annotations

import hashlib
import json
import mimetypes
import re
import time
import traceback
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from . import __version__, export as exportmod, integrations, rules as engine
from .store import Store, StoreError, now_iso

API = "ext/1"
MIN_EXTENSION = "1.0.0"
MAX_BODY = 25 * 1024 * 1024
ADMIN_DIR = Path(__file__).parent / "admin"
WRITE_ROLES = {"developer", "tester", "analyst", "admin", "approver"}
EVIDENCE_ROLES = {"developer", "tester", "analyst", "admin", "approver"}
ADMIN_ROLES = {"admin"}
APPROVER_ROLES = {"admin", "approver"}
ROLE_FOR_PANEL = {"approver": "admin", "portal": "analyst"}

try:  # YAML rule packs are optional
    import yaml  # type: ignore
except Exception:  # pragma: no cover
    yaml = None


class ApiError(Exception):
    def __init__(self, status, message, detail=None):
        super().__init__(message)
        self.status, self.message, self.detail = status, message, detail


def make_handler(store: Store, starter_dir: Path | None = None):
    class Handler(BaseHTTPRequestHandler):
        server_version = "CPQ360-ext/" + __version__
        protocol_version = "HTTP/1.1"

        # -------------------------------------------------------- plumbing
        def log_message(self, fmt, *args):  # quieter, structured
            pass

        def _send(self, status, body=b"", ctype="application/json; charset=utf-8", headers=None):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            origin = self.headers.get("Origin", "")
            if origin.startswith("chrome-extension://") or origin.startswith("extension://"):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD" and body:
                self.wfile.write(body)

        def _json(self, status, data, headers=None):
            self._send(status, json.dumps(data, ensure_ascii=False).encode("utf-8"), headers=headers)

        def _body(self):
            n = int(self.headers.get("Content-Length") or 0)
            if n > MAX_BODY:
                raise ApiError(413, "request body is larger than 25 MB")
            raw = self.rfile.read(n) if n else b""
            ctype = (self.headers.get("Content-Type") or "").lower()
            if not raw:
                return {}
            if "yaml" in ctype:
                if yaml is None:
                    raise ApiError(415, "YAML is not available on this server; send JSON")
                try:
                    return yaml.safe_load(raw.decode("utf-8"))
                except Exception as e:
                    raise ApiError(400, "invalid YAML: %s" % e)
            try:
                return json.loads(raw.decode("utf-8"))
            except ValueError as e:
                raise ApiError(400, "invalid JSON: %s" % e)

        def _user(self, roles=None):
            auth = self.headers.get("Authorization", "")
            key = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
            u = store.user_for(key)
            if not u:
                raise ApiError(401, "missing or invalid API key")
            if roles and u["role"] not in roles:
                raise ApiError(403, "role %s cannot do this" % u["role"])
            return u

        def do_OPTIONS(self):
            self._send(204, headers={"Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
                                     "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match, X-CPQ360-Extension",
                                     "Access-Control-Max-Age": "600"})

        def do_GET(self):
            self._dispatch("GET")

        def do_POST(self):
            self._dispatch("POST")

        def do_PUT(self):
            self._dispatch("PUT")

        def do_HEAD(self):
            self._dispatch("GET")

        def _dispatch(self, method):
            t0 = time.perf_counter()
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            q = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
            try:
                for m, pattern, fn in ROUTES:
                    if m != method:
                        continue
                    match = re.fullmatch(pattern, path)
                    if match:
                        return fn(self, q, *match.groups())
                if method == "GET" and (path == "/admin" or path.startswith("/admin/")):
                    return self._static(path)
                if method == "GET" and path == "/health":
                    return self._json(200, {"ok": True, "version": __version__})
                raise ApiError(404, "no route for %s %s" % (method, path))
            except ApiError as e:
                self._json(e.status, {"error": e.message, "detail": e.detail})
            except StoreError as e:
                self._json(e.status, {"error": e.message, "detail": e.detail})
            except Exception as e:  # pragma: no cover - logged, never leaked
                traceback.print_exc()
                self._json(500, {"error": "internal error", "detail": type(e).__name__})
            finally:
                ms = (time.perf_counter() - t0) * 1000
                print("%s %s %s %.0fms" % (now_iso(), method, path, ms), flush=True)

        def _static(self, path):
            rel = path[len("/admin"):].lstrip("/") or "index.html"
            f = (ADMIN_DIR / rel).resolve()
            if not str(f).startswith(str(ADMIN_DIR.resolve())) or not f.is_file():
                raise ApiError(404, "not found")
            body = f.read_bytes()
            ctype = mimetypes.guess_type(str(f))[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype.endswith("javascript"):
                ctype += "; charset=utf-8"
            self._send(200, body, ctype, headers={"Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'"})

        # -------------------------------------------------------- ext API
        def version(self, q):
            u = self._user()
            self._json(200, {"product": "CPQ 360", "version": __version__, "api": API, "minExtension": MIN_EXTENSION,
                             "user": {"name": u["user"], "role": ROLE_FOR_PANEL.get(u["role"], u["role"])},
                             "features": {"lint": True, "evidence": True, "defects": integrations.configured() or ["queued"], "context": store.export() is not None}})

        def config(self, q):
            u = self._user()
            s = store.settings()
            sel = store.selectors()
            if sel is None and starter_dir:
                sel = json.loads((starter_dir / "starter-selectors.json").read_text(encoding="utf-8"))
            body = {"packs": store.active_packs(u["user"]), "selectors": sel, "panels": s["panels"],
                    "policy": s["policy"], "environments": s["environments"]}
            etag = '"%s"' % hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()[:32]
            if self.headers.get("If-None-Match") == etag:
                return self._send(304, headers={"ETag": etag})
            body["etag"] = etag
            self._json(200, body, headers={"ETag": etag})

        def context(self, q):
            self._user()
            ex = store.export()
            if not ex:
                return self._json(200, {"run": None, "object": {"type": q.get("objectType"), "name": q.get("objectName"), "found": False},
                                        "findings": [], "guidelines": [], "dependents": [], "dependencies": [], "performance": None, "gate": None,
                                        "note": "No assessment export is loaded on the server."})
            self._json(200, exportmod.lookup(ex, q.get("objectType"), q.get("objectName")))

        def lint(self, q):
            u = self._user()
            b = self._body()
            text = b.get("text")
            if not isinstance(text, str):
                raise ApiError(400, "text is required")
            if len(text) > engine.MAX_TEXT:
                raise ApiError(413, "text is longer than %d characters" % engine.MAX_TEXT)
            eff = engine.merge_packs(store.active_packs(u["user"]))
            metrics = dict(b.get("metrics") or {})
            ex = store.export()
            if ex and b.get("objectName"):
                perf = exportmod.lookup(ex, b.get("objectType"), b.get("objectName")).get("performance")
                if perf:
                    for k_src, k_dst in (("p50", "p50_ms"), ("p95", "p95_ms"), ("p99", "p99_ms"), ("p50_ms", "p50_ms"), ("p95_ms", "p95_ms"), ("p99_ms", "p99_ms"), ("ms_per_line", "ms_per_line")):
                        if perf.get(k_src) is not None:
                            metrics.setdefault(k_dst, perf[k_src])
            target = {"kind": b.get("kind") or "bml", "objectType": b.get("objectType") or "bml_function", "objectName": b.get("objectName"),
                      "text": text, "metrics": metrics, "metadata": b.get("metadata")}
            role = ROLE_FOR_PANEL.get(u["role"], u["role"])
            facts = engine._facts_for(target)
            live = dict(eff, rules=[r for r in eff["rules"] if engine.is_live(r)])
            results = engine.evaluate(live, target, {"pageType": "bml_editor"}, role=role, lang=b.get("lang"))
            results += self._assessment_results(eff, ex, b.get("objectType"), b.get("objectName"), {r["rule_id"] for r in results})
            self._json(200, {"results": results, "summary": engine.summarize(results), "counters": engine.counters(eff, facts),
                             "facts": {k: facts.get(k) for k in ("lines", "lines_total", "complexity", "nesting")},
                             "packVersions": eff["versions"], "at": now_iso()})

        def _assessment_results(self, eff, ex, object_type, object_name, seen):
            """Results the last CPQ 360 assessment recorded for this object, for rules the browser cannot decide."""
            if not ex or not object_name:
                return []
            rules_by_id = {r["id"]: r for r in eff["rules"]}
            run = ex.get("run") or {}
            out = []
            for g in exportmod.lookup(ex, object_type, object_name).get("guidelines") or []:
                rid = g.get("rule_id") or g.get("id")
                r = rules_by_id.get(rid)
                if not r or rid in seen:
                    continue
                status = str(g.get("status") or g.get("result") or "NOT_TESTED").upper()
                if status not in engine.RESULT_STATUSES:
                    status = "NOT_TESTED"
                lines = g.get("lines") or ([g["line"]] if g.get("line") else [])
                detail = g.get("observed") if isinstance(g.get("observed"), str) else (r.get("title") or rid)
                out.append({"rule_id": rid, "title": r.get("title"), "family": r.get("family"), "severity": r.get("severity"),
                            "enforcement": r.get("enforcement") or "inform", "evaluation": r.get("evaluation") or "Auto",
                            "why": r.get("why") or "", "fix": r.get("fix") or "", "source": "assessment",
                            "candidate": bool(g.get("candidate")), "status": status,
                            "reason": "CPQ 360 assessment run %s" % (str(run.get("date") or "")[:10] or run.get("id") or ""),
                            "hits": [{"line": l, "detail": detail, "message": detail} for l in lines[:20]] or ([{"line": None, "detail": detail, "message": detail}] if status == "FAIL" else []),
                            "message": detail})
                seen.add(rid)
            return out

        def evidence(self, q):
            u = self._user(EVIDENCE_ROLES)
            b = self._body()
            ids = b.get("rule_ids")
            if not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids):
                raise ApiError(400, "rule_ids must be a non-empty list")
            known = {r["id"] for r in engine.merge_packs(store.active_packs(u["user"]))["rules"]}
            unknown = [i for i in ids if i not in known]
            if unknown:
                raise ApiError(400, "unknown rule IDs: " + ", ".join(unknown))
            if b.get("result") not in ("PASS", "FAIL"):
                raise ApiError(400, "result must be PASS or FAIL")
            if len(str(b.get("rationale") or "").strip()) < 10:
                raise ApiError(400, "a rationale of at least 10 characters is required")
            if b.get("env") == "PROD" and not store.settings()["policy"].get("recordOnProd"):
                raise ApiError(403, "evidence recorded on PROD is not accepted by policy")
            rec = store.save_evidence(b, u)
            self._json(201, {"id": rec["id"], "status": rec["status"]})

        def defects(self, q):
            u = self._user(WRITE_ROLES | {"sales", "portal"})
            b = self._body()
            if len(str(b.get("title") or "").strip()) < 5:
                raise ApiError(400, "title is required")
            targets = store.settings()["policy"].get("defectTargets") or ["jira", "ado"]
            if b.get("target") not in targets:
                raise ApiError(400, "target must be one of: " + ", ".join(targets))
            if b.get("severity") not in engine.SEVERITIES:
                b["severity"] = "Medium"
            result = integrations.create(b)
            rec = store.save_defect(b, u, result)
            self._json(201, {"id": rec["id"], "status": rec.get("status"), "key": rec.get("key"), "url": rec.get("url"), "note": rec.get("note"), "error": rec.get("error")})

        def telemetry(self, q):
            u = self._user()
            b = self._body()
            events = b.get("events") if isinstance(b.get("events"), list) else []
            with open(store.root / "telemetry.jsonl", "a", encoding="utf-8") as f:
                for e in events[:100]:
                    if isinstance(e, dict):
                        f.write(json.dumps({"at": now_iso(), "user": u["user"], "event": str(e.get("name", ""))[:60]}) + "\n")
            self._send(204)

        # -------------------------------------------------------- admin
        def admin_packs(self, q):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            out = {}
            for layer in engine.LAYERS:
                m = store.meta(layer)
                out[layer] = {"active": m["active"], "versions": m["versions"], "pilot": m.get("pilot"),
                              "draft": None if not m["draft"] else {"author": m["draft"]["author"], "at": m["draft"]["at"], "ok": m["draft"]["validation"]["ok"],
                                                                   "errors": len(m["draft"]["validation"]["errors"]), "dry_run": bool(m["draft"].get("dry_run"))}}
            self._json(200, out)

        def admin_pack(self, q, layer):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            m = store.meta(layer)
            active = store.pack_version(layer, m["active"]) if m["active"] else None
            self._json(200, {"meta": m, "active": active})

        def admin_pack_version(self, q, layer, n):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            p = store.pack_version(layer, int(n))
            if p is None:
                raise ApiError(404, "version not found")
            self._json(200, p)

        def admin_draft(self, q, layer):
            u = self._user(ADMIN_ROLES)
            self._json(200, store.save_draft(layer, self._body(), u["user"]))

        def admin_dry_run(self, q, layer):
            u = self._user(ADMIN_ROLES | APPROVER_ROLES)
            b = self._body()
            budget = float(store.settings()["policy"].get("ruleBudgetMs") or 50)
            self._json(200, store.dry_run(layer, b.get("samples") or [], u["user"], budget))

        def admin_approve(self, q, layer):
            u = self._user(APPROVER_ROLES)
            self._json(200, store.approve(layer, u["user"], (self._body() or {}).get("rollout")))

        def admin_promote(self, q, layer):
            u = self._user(APPROVER_ROLES)
            self._json(200, store.promote_pilot(layer, u["user"]))

        def admin_rollback(self, q, layer):
            u = self._user(APPROVER_ROLES)
            b = self._body()
            if "version" not in b:
                raise ApiError(400, "version is required")
            self._json(200, store.rollback(layer, int(b["version"]), u["user"]))

        def admin_diff(self, q, layer):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            try:
                a, b = int(q.get("from")), int(q.get("to"))
            except (TypeError, ValueError):
                raise ApiError(400, "from and to are required version numbers")
            self._json(200, store.diff(layer, a, b))

        def admin_effective(self, q):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            self._json(200, engine.merge_packs(store.active_packs()))

        def admin_selectors(self, q):
            u = self._user(ADMIN_ROLES)
            self._json(200, store.save_selectors(self._body(), u["user"]))

        def admin_settings_get(self, q):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            self._json(200, store.settings())

        def admin_settings_put(self, q):
            u = self._user(ADMIN_ROLES)
            self._json(200, store.save_settings(self._body(), u["user"]))

        def admin_export(self, q):
            u = self._user(ADMIN_ROLES)
            data = exportmod.normalise(self._body())
            store.save_export(data, u["user"])
            self._json(200, {"findings": len(data["findings"]), "guidelines": len(data["guidelines"]), "assets": len(data["assets"]),
                             "dependencies": len(data["dependencies"]), "run": data["run"]})

        def admin_evidence(self, q):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            self._json(200, store.list_evidence(q.get("status")))

        def admin_evidence_decide(self, q, ev_id):
            u = self._user(APPROVER_ROLES)
            b = self._body()
            self._json(200, store.decide_evidence(ev_id, b.get("decision"), u, b.get("note", "")))

        def admin_defects(self, q):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            self._json(200, store.list_defects())

        def admin_defects_csv(self, q):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            target = q.get("target", "jira")
            rows = [d for d in store.list_defects() if d.get("target") == target and d.get("status") in ("queued", "failed")]
            body = integrations.csv_export(rows, target).encode("utf-8")
            self._send(200, body, "text/csv; charset=utf-8", headers={"Content-Disposition": 'attachment; filename="cpq360-defects-%s.csv"' % target})

        def admin_audit(self, q):
            self._user(ADMIN_ROLES | APPROVER_ROLES)
            self._json(200, store.audit_tail(int(q.get("n", 200))))

    L = r"(baseline|customer|project)"
    ROUTES = [
        ("GET", r"/api/ext/version", Handler.version),
        ("GET", r"/api/ext/config", Handler.config),
        ("GET", r"/api/ext/context", Handler.context),
        ("POST", r"/api/ext/lint", Handler.lint),
        ("POST", r"/api/ext/evidence", Handler.evidence),
        ("POST", r"/api/ext/defects", Handler.defects),
        ("POST", r"/api/ext/telemetry", Handler.telemetry),
        ("GET", r"/api/admin/packs", Handler.admin_packs),
        ("GET", r"/api/admin/packs/" + L, Handler.admin_pack),
        ("GET", r"/api/admin/packs/" + L + r"/versions/(\d+)", Handler.admin_pack_version),
        ("PUT", r"/api/admin/packs/" + L + r"/draft", Handler.admin_draft),
        ("POST", r"/api/admin/packs/" + L + r"/dry-run", Handler.admin_dry_run),
        ("POST", r"/api/admin/packs/" + L + r"/approve", Handler.admin_approve),
        ("POST", r"/api/admin/packs/" + L + r"/promote", Handler.admin_promote),
        ("POST", r"/api/admin/packs/" + L + r"/rollback", Handler.admin_rollback),
        ("GET", r"/api/admin/packs/" + L + r"/diff", Handler.admin_diff),
        ("GET", r"/api/admin/effective", Handler.admin_effective),
        ("PUT", r"/api/admin/selectors", Handler.admin_selectors),
        ("GET", r"/api/admin/settings", Handler.admin_settings_get),
        ("PUT", r"/api/admin/settings", Handler.admin_settings_put),
        ("PUT", r"/api/admin/export", Handler.admin_export),
        ("GET", r"/api/admin/evidence", Handler.admin_evidence),
        ("POST", r"/api/admin/evidence/(EV-[A-Za-z0-9-]+)/decision", Handler.admin_evidence_decide),
        ("GET", r"/api/admin/defects", Handler.admin_defects),
        ("GET", r"/api/admin/defects\.csv", Handler.admin_defects_csv),
        ("GET", r"/api/admin/audit", Handler.admin_audit),
    ]
    return Handler


def serve(data_dir: str, host: str = "127.0.0.1", port: int = 8360, starter_dir: str | None = None, tls_cert=None, tls_key=None):
    store = Store(data_dir)
    handler = make_handler(store, Path(starter_dir) if starter_dir else None)
    httpd = ThreadingHTTPServer((host, port), handler)
    httpd.daemon_threads = True
    if tls_cert:
        import ssl
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(tls_cert, tls_key)
        httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    return httpd
