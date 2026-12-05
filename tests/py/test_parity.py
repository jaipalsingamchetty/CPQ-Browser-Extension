"""The browser engine (JS) and the server engine (Python) must agree exactly."""
import json
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server"))
from cpq360_ext import bml, rules  # noqa: E402


def load(p):
    return json.loads((ROOT / p).read_text(encoding="utf-8"))


class Parity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        out = subprocess.run(["node", str(ROOT / "tests/parity/run_js.js")], capture_output=True, text=True, check=True)
        cls.js = json.loads(out.stdout)
        cls.v = load("tests/vectors/cases.json")
        cls.packs = {"baseline": load("extension/config/starter-baseline.json"),
                     "customer": load("extension/config/sample-customer.json"),
                     "project": cls.v["project_pack"],
                     "catalogue": load("tests/vectors/catalogue-sample-pack.json")}

    def test_cases(self):
        self.assertEqual(len(self.js["cases"]), len(self.v["cases"]))
        for c, js in zip(self.v["cases"], self.js["cases"]):
            with self.subTest(case=c["name"]):
                eff = rules.merge_packs([self.packs[p] for p in c["packs"]], now=self.v["now"])
                target = dict(c["target"])
                if target.get("metadata") is None:
                    target.pop("metadata", None)
                res = rules.evaluate(eff, target, c["ctx"], role=c.get("role"), lang=c.get("lang"))
                self.assertEqual(bml.analyse(c["target"].get("text") or ""), js["facts"])
                self.assertEqual(eff["notices"], js["notices"])
                self.assertEqual(eff["versions"], js["versions"])
                self.assertEqual(eff["thresholds"], js["thresholds"])
                self.assertEqual([r["rule_id"] for r in res], [r["rule_id"] for r in js["results"]])
                for a, b in zip(res, js["results"]):
                    self.assertEqual(a, b, msg="rule %s" % a["rule_id"])
                self.assertEqual(rules.summarize(res), js["summary"])

    def test_validation(self):
        invalid = load("tests/vectors/invalid-packs.json")
        for p, js in zip(invalid, self.js["invalid"]):
            v = rules.validate_pack(p)
            with self.subTest(pack=json.dumps(p)[:80]):
                self.assertEqual(v["ok"], js["ok"])
                self.assertFalse(v["ok"])
                self.assertEqual(sorted(e["path"] + " | " + e["msg"].split(":")[0] for e in v["errors"]), js["errors"])
                self.assertEqual(sorted(w["path"] for w in v["warnings"]), js["warnings"])

    def test_bundled_packs_valid(self):
        self.assertTrue(rules.validate_pack(self.packs["catalogue"])["ok"])
        for k, js in self.js["valid"].items():
            self.assertTrue(js["ok"], (k, js["errors"]))
        known = list(self.packs["baseline"]["thresholds"])
        self.assertTrue(rules.validate_pack(self.packs["baseline"])["ok"])
        self.assertTrue(rules.validate_pack(self.packs["customer"], known)["ok"])
        self.assertTrue(rules.validate_pack(self.packs["project"], known + list(self.packs["customer"]["thresholds"]))["ok"])


if __name__ == "__main__":
    unittest.main()
