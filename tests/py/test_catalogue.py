"""Guideline catalogue import: every catalogue rule becomes a rule; mapped rules run live."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server"))
from cpq360_ext import catalogue, rules  # noqa: E402
from cpq360_ext.store import Store  # noqa: E402

FIXTURE = ROOT / "tests/fixtures/sample-catalogue.md"


class Catalogue(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cat = catalogue.parse(FIXTURE.read_text(encoding="utf-8"))
        cls.pack, cls.rep = catalogue.build_pack(cls.cat)
        cls.by_id = {r["id"]: r for r in cls.pack["rules"]}

    def test_parse(self):
        self.assertEqual((self.cat["version"], self.cat["review_date"]), ("0.9", "1 December 2026"))
        self.assertEqual(len(self.cat["rules"]), 8)
        b1 = self.cat["rules"][0]
        self.assertEqual((b1["id"], b1["method"], b1["severity"], b1["related"]), ("BML-001", "Static", "medium", ["BML-003"]))
        self.assertEqual(b1["sources"], [{"label": "Example reference", "url": "https://example.com/bml"}])

    def test_every_rule_imported_and_valid(self):
        self.assertTrue(self.rep["valid"], self.rep["errors"])
        self.assertEqual(self.rep["catalogue_rules"], 8)
        self.assertEqual(self.rep["total_rules"], 8 + 3)  # + customer-policy review triggers
        self.assertEqual((self.rep["live"], self.rep["assessment"], self.rep["scenario"], self.rep["manual"]), (5, 1, 1, 1))
        self.assertEqual(self.pack["layer"], "baseline")
        self.assertEqual(self.pack["version"], "catalogue-0.9")

    def test_mapping(self):
        b = self.by_id
        self.assertEqual(b["BML-001"]["detector"]["type"], "ast_query")
        self.assertEqual(b["BML-001"]["enforcement"], "warn")
        self.assertEqual(b["LIM-001"]["enforcement"], "gate")          # Critical
        self.assertEqual(b["REL-004"]["enforcement"], "gate")          # release-gate rule
        self.assertEqual(b["REL-004"]["detector"]["type"], "manual")
        self.assertEqual(b["APR-001"]["detector"]["type"], "scenario")
        self.assertEqual(b["APR-001"]["applies_to"], {"pages": ["transaction"]})
        self.assertEqual(b["DAT-001"]["detector"]["type"], "assessment")
        self.assertEqual(b["DAT-001"]["enforcement"], "inform")
        self.assertEqual(b["NUM-001"]["catalogue"]["fail_when"], "Text is converted to a number without validation.")
        self.assertTrue(b["BML-003"]["catalogue"]["assessment_extension"])

    def test_live_evaluation(self):
        eff = rules.merge_packs([self.pack])
        live = dict(eff, rules=[r for r in eff["rules"] if rules.is_live(r)])
        src = 'for a in b {\n  r = bmql("select x from T");\n  for c in d { y = atof(c); }\n}\n// atof is fine in comments; isnumber( in a "string"\n'
        res = {r["rule_id"]: r for r in rules.evaluate(live, {"kind": "bml", "text": src})}
        self.assertEqual(res["BML-001"]["status"], "FAIL")
        self.assertEqual([h["line"] for h in res["BML-001"]["hits"]], [2])
        self.assertTrue(res["BML-003"]["candidate"])
        n = res["NUM-001"]
        self.assertEqual((n["status"], n["candidate"], [h["line"] for h in n["hits"]]), ("NOT_TESTED", True, [3]))  # comment/string isnumber ignored
        self.assertEqual(res["UI-011"]["status"], "NOT_APPLICABLE")
        guarded = src + "if (isnumber(c)) { y = 1; }\n"
        self.assertEqual({r["rule_id"]: r for r in rules.evaluate(live, {"kind": "bml", "text": guarded})}["NUM-001"]["status"], "PASS")
        self.assertNotIn("APR-001", res)  # scenario/assessment/manual rules are not live

    def test_mapping_change_is_data_only(self):
        mapping = json.loads(catalogue.DEFAULT_MAPPING.read_text())
        mapping["live"]["DAT-001"] = {"evaluation": "Hybrid", "applies_to": {"kinds": ["bml"]},
                                      "detector": {"type": "pattern", "regex": "bmql\\s*\\(", "flags": "i", "targets": ["bml"]}}
        pack, rep = catalogue.build_pack(self.cat, mapping)
        self.assertTrue(rep["valid"])
        self.assertEqual(rep["live"], 6)

    def test_cli_import_to_draft(self):
        with tempfile.TemporaryDirectory() as d:
            out = subprocess.run([sys.executable, "-m", "cpq360_ext", "import-catalogue", str(FIXTURE), "--data", d],
                                 cwd=ROOT / "server", capture_output=True, text=True)
            self.assertEqual(out.returncode, 0, out.stderr + out.stdout)
            self.assertIn("5 live in the browser", out.stdout)
            m = Store(d).meta("baseline")
            self.assertTrue(m["draft"]["validation"]["ok"])
            self.assertIsNone(m["active"])

    def test_server_check_adds_assessment_results(self):
        import threading
        import urllib.request
        from cpq360_ext.app import serve
        from cpq360_ext import export as exportmod
        with tempfile.TemporaryDirectory() as d:
            st = Store(d)
            key = st.create_key("dev", "developer")
            st.import_published("baseline", self.pack, "t")
            ex = json.loads((ROOT / "tests/fixtures/sample-export.json").read_text())
            ex["guidelines"].append({"rule_id": "DAT-001", "title": "Data Table indexing", "status": "FAIL", "severity": "Medium",
                                     "object": {"type": "bml_function", "name": "calcDiscount"}, "observed": "Discount_Limits queried on unindexed region"})
            st.save_export(exportmod.normalise(ex), "t")
            httpd = serve(d, "127.0.0.1", 0)
            threading.Thread(target=httpd.serve_forever, daemon=True).start()
            try:
                req = urllib.request.Request("http://127.0.0.1:%d/api/ext/lint" % httpd.server_address[1], method="POST",
                                             data=json.dumps({"text": 'for a in b { bmql("x"); }', "objectName": "calcDiscount", "objectType": "bml_function"}).encode(),
                                             headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"})
                res = {r["rule_id"]: r for r in json.loads(urllib.request.urlopen(req).read())["results"]}
            finally:
                httpd.shutdown()
        self.assertEqual(res["BML-001"]["status"], "FAIL")           # live
        self.assertEqual(res["DAT-001"]["status"], "FAIL")           # from the assessment run
        self.assertEqual(res["DAT-001"]["source"], "assessment")
        self.assertIn("2026-11-28", res["DAT-001"]["reason"])
        self.assertEqual(res["APR-001"]["status"], "NOT_TESTED")     # recorded NOT_TESTED in the run
        self.assertNotIn("REL-004", res)                             # no result recorded: not listed

    @unittest.skipUnless(os.environ.get("CPQ360_CATALOGUE"), "set CPQ360_CATALOGUE to the real config/cpq_guidelines.md")
    def test_real_catalogue(self):
        pack, rep = catalogue.import_file(os.environ["CPQ360_CATALOGUE"])
        self.assertTrue(rep["valid"], rep["errors"][:5])
        self.assertEqual(rep["unknown_live_ids"], [])
        self.assertEqual(rep["catalogue_rules"], rep["total_rules"] - 3)


if __name__ == "__main__":
    unittest.main()
