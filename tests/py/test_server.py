"""Reference server: ext API contract, rule-pack lifecycle and guardrail acceptance tests."""
import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server"))
from cpq360_ext.app import serve  # noqa: E402
from cpq360_ext.store import Store  # noqa: E402

BASELINE = json.loads((ROOT / "extension/config/starter-baseline.json").read_text())
CUSTOMER = json.loads((ROOT / "extension/config/sample-customer.json").read_text())
EXPORT = json.loads((ROOT / "tests/fixtures/sample-export.json").read_text())


class Server(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.store = Store(cls.tmp.name)
        cls.keys = {u: cls.store.create_key(u, r) for u, r in
                    [("dev", "developer"), ("qa", "tester"), ("ann", "admin"), ("bob", "approver"), ("sam", "sales")]}
        cls.store.import_published("baseline", BASELINE, "setup")
        cls.httpd = serve(cls.tmp.name, "127.0.0.1", 0, str(ROOT / "extension/config"))
        cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.tmp.cleanup()

    def call(self, method, path, user="dev", body=None, headers=None, raw=None, ctype="application/json"):
        h = {"Authorization": "Bearer " + self.keys[user]} if user else {}
        h.update(headers or {})
        data = None
        if raw is not None:
            data = raw.encode()
            h["Content-Type"] = ctype
        elif body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                txt = r.read().decode()
                return r.status, (json.loads(txt) if txt and r.headers.get("Content-Type", "").startswith("application/json") else txt), r.headers
        except urllib.error.HTTPError as e:
            txt = e.read().decode()
            return e.code, (json.loads(txt) if txt else None), e.headers

    # ------------------------------------------------------------------ contract
    def test_01_auth(self):
        self.assertEqual(self.call("GET", "/api/ext/version", user=None)[0], 401)
        s, b, _ = self.call("GET", "/api/ext/version")
        self.assertEqual(s, 200)
        self.assertEqual(b["api"], "ext/1")
        self.assertEqual(b["user"], {"name": "dev", "role": "developer"})
        self.assertEqual(self.call("PUT", "/api/admin/packs/customer/draft", user="dev", body={})[0], 403)

    def test_02_config_etag(self):
        s, b, h = self.call("GET", "/api/ext/config")
        self.assertEqual(s, 200)
        self.assertEqual([p["layer"] for p in b["packs"]], ["baseline"])
        self.assertIn("pages", b["selectors"])
        s2, _, _ = self.call("GET", "/api/ext/config", headers={"If-None-Match": h["ETag"]})
        self.assertEqual(s2, 304)

    def test_03_lint(self):
        s, b, _ = self.call("POST", "/api/ext/lint", body={"text": "for a in b { r = bmql(\"x\"); }", "objectName": "calcDiscount"})
        self.assertEqual(s, 200)
        r = {x["rule_id"]: x for x in b["results"]}
        self.assertEqual(r["AST-BML-004"]["status"], "FAIL")
        self.assertEqual(b["packVersions"], {"baseline": "starter-1.0"})
        self.assertEqual([c["value"] for c in b["counters"]], [1, 2, 1])
        self.assertEqual(self.call("POST", "/api/ext/lint", body={})[0], 400)

    # ------------------------------------------------------------------ guardrail lifecycle (acceptance)
    def test_10_add_rule_no_code_change(self):
        """CFG acceptance: an admin adds CUS-PRC-014; it is served and enforced without any release."""
        bml = "discount = 45;"
        before = self.call("POST", "/api/ext/lint", body={"text": bml})[1]
        self.assertNotIn("CUS-PRC-014", [r["rule_id"] for r in before["results"]])
        yaml_pack = (ROOT / "tests/fixtures/customer-pack.yaml").read_text()
        s, b, _ = self.call("PUT", "/api/admin/packs/customer/draft", user="ann", raw=yaml_pack, ctype="application/yaml")
        self.assertEqual(s, 200, b)
        self.assertTrue(b["validation"]["ok"], b["validation"]["errors"])
        s, dr, _ = self.call("POST", "/api/admin/packs/customer/dry-run", user="ann", body={"samples": [{"objectName": "calc", "text": bml}, {"objectName": "ok", "text": "discount = 10;"}]})
        self.assertEqual(s, 200, dr)
        cus = next(x for x in dr["rules"] if x["rule_id"] == "CUS-PRC-014")
        self.assertEqual((cus["fail"], cus["pass"]), (1, 1))
        # four-eyes: author cannot approve a gate rule
        s, b, _ = self.call("POST", "/api/admin/packs/customer/approve", user="ann", body={})
        self.assertEqual(s, 403)
        self.assertIn("four-eyes", b["error"])
        s, b, _ = self.call("POST", "/api/admin/packs/customer/approve", user="bob", body={})
        self.assertEqual(s, 200, b)
        self.assertEqual(b["rollout"], "all")
        after = self.call("POST", "/api/ext/lint", body={"text": bml})[1]
        r = next(x for x in after["results"] if x["rule_id"] == "CUS-PRC-014")
        self.assertEqual(r["status"], "FAIL")
        self.assertEqual(r["source"], "customer")
        cfg = self.call("GET", "/api/ext/config")[1]
        self.assertEqual([p["layer"] for p in cfg["packs"]], ["baseline", "customer"])

    def test_11_threshold_change(self):
        """Changing the BML line threshold changes counters and findings on the next refresh."""
        src = "\n".join("x%d = %d;" % (i, i) for i in range(210))
        self.assertEqual(self.call("POST", "/api/ext/lint", body={"text": src})[1]["counters"][0]["limit"], 200)
        pack = json.loads(json.dumps(CUSTOMER))
        pack["thresholds"]["bml_max_lines"] = 220
        pack["overrides"] = []
        self.assertTrue(self.call("PUT", "/api/admin/packs/customer/draft", user="ann", body=pack)[1]["validation"]["ok"])
        s, b, _ = self.call("POST", "/api/admin/packs/customer/approve", user="bob", body={})
        self.assertEqual(s, 200, b)
        res = self.call("POST", "/api/ext/lint", body={"text": src})[1]
        self.assertEqual(res["counters"][0]["limit"], 220)
        self.assertEqual(next(x for x in res["results"] if x["rule_id"] == "AST-BML-001")["status"], "PASS")

    def test_12_disable_needs_justification(self):
        pack = json.loads(json.dumps(CUSTOMER))
        pack["overrides"] = [{"rule_id": "AST-BML-004", "set": {"status": "disabled"}}]
        s, b, _ = self.call("PUT", "/api/admin/packs/customer/draft", user="ann", body=pack)
        self.assertFalse(b["validation"]["ok"])
        s, b, _ = self.call("POST", "/api/admin/packs/customer/approve", user="bob", body={})
        self.assertEqual(s, 409)

    def test_13_rollback_and_diff(self):
        meta = self.call("GET", "/api/admin/packs/customer", user="ann")[1]["meta"]
        self.assertGreaterEqual(len(meta["versions"]), 2)
        first, active = meta["versions"][0], meta["active"]
        d = self.call("GET", "/api/admin/packs/customer/diff?from=%d&to=%d" % (first, active), user="ann")[1]
        self.assertIn("bml_max_lines", d["thresholds"])
        s, b, _ = self.call("POST", "/api/admin/packs/customer/rollback", user="bob", body={"version": first})
        self.assertEqual((s, b["active"]), (200, first))
        src = "\n".join("x%d = %d;" % (i, i) for i in range(210))
        self.assertEqual(self.call("POST", "/api/ext/lint", body={"text": src})[1]["counters"][0]["limit"], 200)

    def test_14_rejects_scripts_and_unknown_detectors(self):
        bad = {"rules": [{"id": "CUS-X-1", "title": "t", "severity": "Low", "message": "m", "detector": {"type": "javascript", "code": "fetch('x')"}}]}
        s, b, _ = self.call("PUT", "/api/admin/packs/customer/draft", user="ann", body=bad)
        self.assertFalse(b["validation"]["ok"])
        self.assertIn('unknown detector type "javascript"', b["validation"]["errors"][0]["msg"])

    def test_15_slow_rule_blocked_as_warn(self):
        slow = {"rules": [{"id": "CUS-SLOW-1", "title": "slow", "severity": "Low", "enforcement": "warn", "message": "m", "fix": "f",
                           "detector": {"type": "pattern", "regex": "x"}}]}
        self.assertTrue(self.call("PUT", "/api/admin/packs/project/draft", user="ann", body=slow)[1]["validation"]["ok"])
        self.call("PUT", "/api/admin/settings", user="ann", body={"policy": {"ruleBudgetMs": 0.000001}})
        try:
            dr = self.call("POST", "/api/admin/packs/project/dry-run", user="ann", body={"samples": [{"text": "x" * 20000}]})[1]
            self.assertTrue(any(s["rule_id"] == "CUS-SLOW-1" for s in dr["slow"]))
            s, b, _ = self.call("POST", "/api/admin/packs/project/approve", user="bob", body={})
            self.assertEqual(s, 409)
            self.assertIn("budget", b["error"])
        finally:
            self.call("PUT", "/api/admin/settings", user="ann", body={"policy": {"ruleBudgetMs": 50}})

    def test_16_pilot_rollout(self):
        p = {"rules": [{"id": "PRJ-PIL-1", "title": "pilot", "severity": "Low", "enforcement": "inform", "message": "m", "fix": "f", "detector": {"type": "pattern", "regex": "pilotword"}}]}
        self.call("PUT", "/api/admin/packs/project/draft", user="ann", body=p)
        s, b, _ = self.call("POST", "/api/admin/packs/project/approve", user="ann", body={"rollout": {"mode": "pilot", "users": ["qa"]}})
        self.assertEqual((s, b["rollout"]), (200, "pilot"))
        layers_dev = [x["layer"] for x in self.call("GET", "/api/ext/config", user="dev")[1]["packs"]]
        layers_qa = [x["layer"] for x in self.call("GET", "/api/ext/config", user="qa")[1]["packs"]]
        self.assertNotIn("project", layers_dev)
        self.assertIn("project", layers_qa)
        self.assertEqual(self.call("POST", "/api/admin/packs/project/promote", user="bob", body={})[0], 200)
        self.assertIn("project", [x["layer"] for x in self.call("GET", "/api/ext/config", user="dev")[1]["packs"]])

    # ------------------------------------------------------------------ context, evidence, defects
    def test_20_context_from_export(self):
        self.assertEqual(self.call("PUT", "/api/admin/export", user="ann", body=EXPORT)[0], 200)
        s, b, _ = self.call("GET", "/api/ext/context?host=x&objectType=bml_function&objectName=calcDiscount")
        self.assertEqual(s, 200)
        self.assertTrue(b["object"]["found"])
        self.assertEqual(len(b["findings"]), 2)
        self.assertEqual([d["name"] for d in b["dependents"]], ["pricingRule_Main", "quoteDoc_Template"])
        self.assertEqual(b["performance"]["p95"], 4100)
        lint = self.call("POST", "/api/ext/lint", body={"text": "x = 1;", "objectName": "calcDiscount", "objectType": "bml_function"})[1]
        self.assertEqual(next(r for r in lint["results"] if r["rule_id"] == "AST-PRF-001")["status"], "FAIL")

    def test_21_evidence_flow(self):
        body = {"rule_ids": ["AST-APR-001"], "result": "PASS", "rationale": "Quote Q-1 routed to the regional approver", "env": "TEST",
                "objectName": "Q-1", "steps": [{"action": "click", "label": "Submit"}], "screenshot": "data:image/png;base64,iVBORw0KGgo="}
        self.assertEqual(self.call("POST", "/api/ext/evidence", user="sam", body=body)[0], 403)
        self.assertEqual(self.call("POST", "/api/ext/evidence", user="qa", body=dict(body, rule_ids=["NOPE-1"]))[0], 400)
        self.assertEqual(self.call("POST", "/api/ext/evidence", user="qa", body=dict(body, rationale="short"))[0], 400)
        self.assertEqual(self.call("POST", "/api/ext/evidence", user="qa", body=dict(body, env="PROD"))[0], 403)
        s, b, _ = self.call("POST", "/api/ext/evidence", user="qa", body=body)
        self.assertEqual((s, b["status"]), (201, "pending_approval"))
        pending = self.call("GET", "/api/admin/evidence?status=pending_approval", user="bob")[1]
        self.assertEqual(pending[0]["screenshot_file"], b["id"] + ".png")
        s, d, _ = self.call("POST", "/api/admin/evidence/%s/decision" % b["id"], user="bob", body={"decision": "approved", "note": "ok"})
        self.assertEqual((s, d["status"]), (200, "approved"))

    def test_22_defects_queue_and_csv(self):
        s, b, _ = self.call("POST", "/api/ext/defects", body={"target": "jira", "title": "calcDiscount: bmql in loop", "severity": "High",
                                                               "rule_id": "AST-BML-004", "description": "d", "steps": "1. open", "context": {"host": "h"}})
        self.assertEqual((s, b["status"]), (201, "queued"))
        self.assertEqual(self.call("POST", "/api/ext/defects", body={"target": "github", "title": "xxxxxx"})[0], 400)
        s, csv, _ = self.call("GET", "/api/admin/defects.csv?target=jira", user="ann")
        self.assertEqual(s, 200)
        self.assertIn("calcDiscount: bmql in loop", csv)

    def test_30_audit(self):
        actions = [a["action"] for a in self.call("GET", "/api/admin/audit", user="ann")[1]]
        for a in ("pack.draft", "pack.dry_run", "pack.publish", "pack.rollback", "evidence.submit", "evidence.approved", "defect.raise"):
            self.assertIn(a, actions)

    def test_31_admin_page_served_with_csp(self):
        s, body, h = self.call("GET", "/admin", user=None)
        self.assertEqual(s, 200)
        self.assertIn("Rules &amp; catalogues", body)
        self.assertIn("script-src 'self'", h["Content-Security-Policy"])
        self.assertEqual(self.call("GET", "/admin/../app.py", user=None)[0], 404)


if __name__ == "__main__":
    unittest.main()
