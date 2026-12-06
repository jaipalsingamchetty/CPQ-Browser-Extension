"""Local-editor companion: token, folder confinement, change detection."""
import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server"))
from cpq360_ext import companion  # noqa: E402


class Companion(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.httpd, cls.token, _ = companion.serve(cls.tmp.name, 0, token="tok-123", launch=False)
        cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.tmp.cleanup()

    def req(self, method, path, body=None, token="tok-123", origin=None):
        h = {"Content-Type": "application/json"}
        if token:
            h["X-CPQ360-Token"] = token
        if origin:
            h["Origin"] = origin
        r = urllib.request.Request(self.base + path, data=json.dumps(body).encode() if body is not None else None, method=method, headers=h)
        try:
            with urllib.request.urlopen(r) as x:
                return x.status, json.loads(x.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    def test_token_and_origin(self):
        self.assertEqual(self.req("GET", "/info", token=None)[0], 401)
        self.assertEqual(self.req("GET", "/info", token="wrong")[0], 401)
        self.assertEqual(self.req("GET", "/info", origin="https://evil.example")[0], 403)
        self.assertEqual(self.req("GET", "/info", origin="chrome-extension://abc")[0], 200)

    def test_open_write_and_detect_change(self):
        s, r = self.req("POST", "/open", {"site": "acme-test.bigmachines.com", "name": "calc/../../Discount", "kind": "bml", "text": "x = 1;"})
        self.assertEqual(s, 200)
        p = Path(r["path"])
        self.assertTrue(str(p).startswith(str(Path(self.tmp.name).resolve())))
        self.assertEqual(p.suffix, ".bml")
        self.assertEqual(p.read_text(), "x = 1;")
        s, f = self.req("GET", "/file?path=%s&since=%s" % (urllib.request.quote(str(p)), r["mtime"]))
        self.assertFalse(f["changed"])
        time.sleep(0.02)
        p.write_text("x = 2;")
        s, f = self.req("GET", "/file?path=%s&since=%s" % (urllib.request.quote(str(p)), r["mtime"]))
        self.assertTrue(f["changed"])
        self.assertEqual(f["text"], "x = 2;")

    def test_cannot_read_outside_folder(self):
        outside = Path(tempfile.gettempdir()) / "cpq360-outside.txt"
        outside.write_text("secret")
        s, f = self.req("GET", "/file?path=%s" % urllib.request.quote(str(outside)))
        self.assertEqual(s, 404)


if __name__ == "__main__":
    unittest.main()
