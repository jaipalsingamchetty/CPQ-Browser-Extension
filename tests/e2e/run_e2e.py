"""End-to-end test: the real extension in Chrome against mock Oracle CPQ pages and the reference server.

Usage: python3 tests/e2e/run_e2e.py [--chrome /usr/bin/google-chrome] [--keep]
Needs: playwright (Python) and Chrome for Testing or Chromium (branded Chrome ignores --load-extension).
Screenshots go to tests/e2e/out/.
"""
import argparse
import functools
import http.server
import json
import shutil
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server"))
from cpq360_ext.app import serve  # noqa: E402
from cpq360_ext import export as exportmod  # noqa: E402
from cpq360_ext.store import Store  # noqa: E402

OUT = ROOT / "tests/e2e/out"
SITE_PORT = 8711
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + name + (("  -- " + str(detail)) if detail and not cond else ""), flush=True)


class SiteHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = dict(http.server.SimpleHTTPRequestHandler.extensions_map, **{".jsp": "text/html"})

    def log_message(self, *a):
        pass


def start_site():
    h = functools.partial(SiteHandler, directory=str(ROOT / "tests/e2e/site"))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", SITE_PORT), h)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def build_test_extension(dst: Path):
    """Copy the extension and allow http:// on the mock hosts + the local server (test build only)."""
    shutil.copytree(ROOT / "extension", dst)
    m = json.loads((dst / "manifest.json").read_text())
    m["host_permissions"] += ["http://*.bigmachines.com/*", "http://127.0.0.1/*"]
    for cs in m["content_scripts"]:
        cs["matches"] += ["http://*.bigmachines.com/*"]
    (dst / "manifest.json").write_text(json.dumps(m, indent=2))


def admin(base, key, method, path, body):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), method=method,
                                 headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read().decode())


def shadow_text(page):
    return page.evaluate("() => { const h = document.getElementById('cpq360-assist-root'); return h && h.shadowRoot ? h.shadowRoot.textContent : ''; }")


def wait_for(fn, timeout=10.0, step=0.2):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(step)
    return last


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--chrome", default="/usr/bin/google-chrome")
    ap.add_argument("--keep", action="store_true")
    a = ap.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="cpq360-e2e-"))
    data = work / "data"
    store = Store(data)
    key_qa = store.create_key("qa.user", "tester")
    key_admin = store.create_key("ann.admin", "admin")
    key_appr = store.create_key("bob.approver", "approver")
    store.import_published("baseline", json.loads((ROOT / "extension/config/starter-baseline.json").read_text()), "setup")
    store.import_published("customer", json.loads((ROOT / "extension/config/sample-customer.json").read_text()), "setup")
    store.save_export(exportmod.normalise(json.loads((ROOT / "tests/fixtures/sample-export.json").read_text())), "setup")
    store.save_settings({"environments": [{"host": "acme-test.bigmachines.com", "label": "Acme TEST", "type": "TEST"},
                                          {"host": "acme.bigmachines.com", "label": "Acme", "type": "PROD"}]}, "setup")
    httpd = serve(str(data), "127.0.0.1", 0, str(ROOT / "extension/config"))
    server = "http://127.0.0.1:%d" % httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    site = start_site()
    ext = work / "ext"
    build_test_extension(ext)
    T = "http://acme-test.bigmachines.com:%d" % SITE_PORT
    P = "http://acme.bigmachines.com:%d" % SITE_PORT

    with sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            str(work / "profile"), executable_path=a.chrome, headless=True,
            args=["--disable-extensions-except=" + str(ext), "--load-extension=" + str(ext),
                  "--host-resolver-rules=MAP *.bigmachines.com 127.0.0.1", "--no-first-run"],
            viewport={"width": 1280, "height": 860})
        sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=15000)
        ext_id = sw.url.split("/")[2]
        check("extension service worker started", ext_id)
        time.sleep(1)
        for p in ctx.pages[1:]:
            p.close()  # the options tab opened on install

        # ---------------------------------------------------------- options: connect
        opt = ctx.new_page()
        opt.goto("chrome-extension://%s/src/options/options.html" % ext_id)
        opt.wait_for_selector("body[data-ready='true']", timeout=8000)
        opt.fill("#serverUrl", server)
        opt.fill("#apiKey", key_qa)
        opt.click("#btnSave")
        conn = wait_for(lambda: "Connected" in (opt.text_content("#connOut") or "") and opt.text_content("#connOut"))
        check("options: connects to CPQ 360 and shows user and role", conn and "qa.user (tester)" in conn, opt.text_content("#connOut"))
        rules_txt = wait_for(lambda: "CPQ 360 server" in (opt.text_content("#rulesOut") or "") and opt.text_content("#rulesOut"))
        check("options: rules come from the server (baseline + customer)", rules_txt and "customer pack" in rules_txt, rules_txt)
        opt.screenshot(path=str(OUT / "01-options.png"), full_page=True)

        # ---------------------------------------------------------- BML editor (CodeMirror)
        page = ctx.new_page()
        page.goto(T + "/admin/bm/lib/edit_function.jsp?variableName=calcDiscount")
        txt = wait_for(lambda: "fail" in shadow_text(page) and shadow_text(page), 12)
        check("BML page: environment pill shows Acme TEST", "Acme TEST" in (txt or ""), txt[:200] if txt else txt)
        check("BML page: dock lists AST-BML-004 (bmql in loop)", "AST-BML-004" in (txt or ""))
        check("BML page: dock lists customer rule CUS-PRC-014", "CUS-PRC-014" in (txt or ""))
        marked = wait_for(lambda: page.evaluate("document.querySelectorAll('.CodeMirror .cpq360-line').length"), 5)
        check("BML page: CodeMirror lines are marked", marked and marked >= 2, marked)
        lines = page.evaluate("Array.from(document.querySelectorAll('.CodeMirror .cpq360-line')).map(e => e.closest('.CodeMirror-code > div') ? Array.from(e.closest('.CodeMirror-code').children).indexOf(e.closest('.CodeMirror-code > div')) + 1 : 0)")
        check("BML page: marked lines are 4 (bmql) and 6 (discount 35)", sorted(set(lines)) == [4, 6], lines)
        page.screenshot(path=str(OUT / "02-bml-editor-dock.png"))

        # live re-lint as the developer types
        page.evaluate("window.cm.replaceRange('\\n    apiToken = \"tok_live_8f2a91\";', {line: 5, ch: 999})")
        txt2 = wait_for(lambda: "AST-BML-006" in shadow_text(page) and shadow_text(page), 6)
        check("BML page: typing a hard-coded token adds AST-BML-006 live", txt2)
        # Check now on the server
        page.evaluate("document.getElementById('cpq360-assist-root').shadowRoot.querySelector('button.primary').click()")
        toast = wait_for(lambda: "CPQ 360 check finished" in shadow_text(page), 8)
        check("BML page: 'Check now' runs the server check", toast)
        perf = wait_for(lambda: "AST-PRF-001" in shadow_text(page), 3)
        check("BML page: server check adds p95 budget rule from CPQ logs (AST-PRF-001)", perf)

        tab_id = sw.evaluate("async () => (await chrome.tabs.query({url: '*://acme-test.bigmachines.com/admin/*'}))[0].id")
        sp = ctx.new_page()
        sp.goto("chrome-extension://%s/src/sidepanel/sidepanel.html?tabId=%d" % (ext_id, tab_id))
        sp.wait_for_selector("#t-guidelines", timeout=8000)
        g = wait_for(lambda: "Failing" in (sp.text_content("#p-guidelines") or "") and sp.text_content("#p-guidelines"), 6)
        check("side panel: guidelines tab shows failing rules", g and "AST-BML-004" in g, (g or "")[:200])
        check("side panel: header shows object and run date", "calcDiscount" in sp.text_content("#objName") and "run 2026-11-28" in sp.text_content("#dataMeta"),
              sp.text_content("#dataMeta"))
        check("side panel: release gate pill", (sp.text_content("#gate") or "").startswith("GO WITH CONDITIONS"))
        sp.click("#t-findings")
        f = wait_for(lambda: "F-0012" in (sp.text_content("#p-findings") or "") and sp.text_content("#p-findings"))
        check("side panel: findings from the last assessment (F-0012, F-0031)", f and "F-0031" in f, (f or "")[:200])
        sp.click("#t-impact")
        im = sp.text_content("#p-impact") or ""
        check("side panel: impact shows dependents and p95", "pricingRule_Main" in im and "4100 ms" in im, im[:200])
        sp.set_viewport_size({"width": 420, "height": 900})
        sp.click("#t-guidelines")
        sp.screenshot(path=str(OUT / "03-sidepanel-guidelines.png"), full_page=True)

        # ---------------------------------------------------------- rule published by an admin, no code change
        new_customer = json.loads((ROOT / "extension/config/sample-customer.json").read_text())
        new_customer["rules"].append({"id": "CUS-INT-020", "family": "Integration", "title": "Region literal in BML", "severity": "Medium",
                                      "enforcement": "warn", "message": "Region is hard-coded: {detail}.", "fix": "Read the region from the quote.",
                                      "detector": {"type": "ast_query", "node": "string_literal", "value_regex": "^(EMEA|APAC|AMER)$"}})
        admin(server, key_admin, "PUT", "/api/admin/packs/customer/draft", new_customer)
        admin(server, key_admin, "POST", "/api/admin/packs/customer/dry-run", {"samples": []})
        admin(server, key_appr, "POST", "/api/admin/packs/customer/approve", {})
        opt.bring_to_front()
        opt.click("#btnRefresh")   # same as the 15-minute refresh, on demand
        time.sleep(1.5)
        page.bring_to_front()
        newrule = wait_for(lambda: "CUS-INT-020" in shadow_text(page), 8)
        check("guardrails: newly published rule reaches the open page with no release", newrule)

        # ---------------------------------------------------------- textarea editor
        ta = ctx.new_page()
        ta.goto(T + "/admin/scripts/edit.jsp")
        tt = wait_for(lambda: "AST-BML-006" in shadow_text(ta) and shadow_text(ta), 8)
        check("textarea editor: credential rule AST-BML-006 (Critical) found", tt)

        # ---------------------------------------------------------- transaction: recorder, evidence, defect
        tx = ctx.new_page()
        tx.goto(T + "/commerce/buyside/document.jsp?bs_id=Q-1001")
        time.sleep(1.5)
        tx_id = sw.evaluate("async () => (await chrome.tabs.query({url: '*://acme-test.bigmachines.com/commerce/*'}))[0].id")
        sp2 = ctx.new_page()
        sp2.set_viewport_size({"width": 420, "height": 1000})
        sp2.goto("chrome-extension://%s/src/sidepanel/sidepanel.html?tabId=%d" % (ext_id, tx_id))
        sp2.wait_for_selector("#t-evidence", timeout=8000)
        rec_name = wait_for(lambda: "Q-1001" in (sp2.text_content("#objName") or ""), 6)
        check("side panel: transaction recognised (Q-1001)", rec_name, sp2.text_content("#objName"))
        sp2.click("#t-evidence")
        sp2.click("text=Start recording")
        time.sleep(0.8)
        tx.bring_to_front()
        tx.fill("#disc", "18")
        tx.select_option("#region", "EMEA")
        tx.fill("#cc", "4111111111111111")
        tx.fill("#pw", "secret-pass")
        tx.click("#submit_for_approval")
        time.sleep(1.0)
        rec_pill = "Recording" in shadow_text(tx)
        check("transaction: recording pill shown on the page", rec_pill)
        sp2.bring_to_front()
        sp2.click("text=Capture quote values")
        time.sleep(0.8)
        steps = sw.evaluate("async (id) => (await chrome.storage.session.get('rec:' + id))['rec:' + id]", tx_id)
        st = steps["steps"]
        check("recorder: 5 steps captured", len(st) == 5, [s["label"] + "=" + str(s.get("value")) for s in st])
        vals = {s["label"]: s.get("value") for s in st}
        check("recorder: labels resolved and region text captured", vals.get("Region") == "EMEA" and vals.get("Discount %") == "18", vals)
        check("recorder: card number and password masked", vals.get("Customer card") == "••••" and vals.get("Approval password") == "••••", vals)
        snap = steps["snapshots"][-1]
        check("recorder: quote snapshot (total, approval, 3 lines)", snap["total"] == "12,400.00" and snap["approval"].startswith("Pending") and snap["lineCount"] == 3, snap)
        sp2.click("text=Stop recording")
        time.sleep(0.5)
        sp2.check("#evRules input[value='AST-APR-001']")
        sp2.fill("#evWhy", "Quote Q-1001 at 18% routed to the Regional Director and could not be ordered")
        sp2.fill("#evRef", "TC-APR-001 / Q-1001")
        sp2.uncheck("#evShot")
        sp2.click("#p-evidence button.btn.primary:has-text('Submit for approval')")
        ok = wait_for(lambda: "Submitted:" in (sp2.text_content("#evOut") or "") and sp2.text_content("#evOut"), 8)
        if not ok:
            print("   evidence panel says:", sp2.text_content("#p-evidence")[-400:])
        check("evidence: submitted to CPQ 360 for approval", ok, sp2.text_content("#evOut"))
        sp2.screenshot(path=str(OUT / "04-sidepanel-evidence.png"), full_page=True)
        ev = store.list_evidence("pending_approval")
        check("evidence: stored with rule, steps and masked values", ev and ev[-1]["rule_ids"] == ["AST-APR-001"] and len(ev[-1]["steps"]) == 5
              and "4111" not in json.dumps(ev[-1]), ev[-1]["rule_ids"] if ev else None)
        sp2.click("#t-defect")
        sp2.fill("#dfTitle", "Q-1001: approval routed with card captured on quote")
        sp2.fill("#dfDesc", "Customer card field accepts a full card number.")
        sp2.uncheck("#dfShot")
        sp2.click("text=Create defect")
        dres = wait_for(lambda: "Created" in (sp2.text_content("#p-defect") or ""), 8)
        check("defect: raised through CPQ 360 (queued: no Jira configured)", dres and store.list_defects()[-1]["status"] == "queued")

        # ---------------------------------------------------------- PROD safety
        prod = ctx.new_page()
        prod.goto(P + "/commerce/buyside/document.jsp?bs_id=Q-9")
        ptxt = wait_for(lambda: "PRODUCTION" in shadow_text(prod) and shadow_text(prod), 8)
        check("PROD: red banner and 'recording off'", ptxt and "recording off" in ptxt, ptxt)
        prod.screenshot(path=str(OUT / "05-prod-banner.png"))
        prod_id = sw.evaluate("async () => (await chrome.tabs.query({url: '*://acme.bigmachines.com/*'}))[0].id")
        sp3 = ctx.new_page()
        sp3.goto("chrome-extension://%s/src/sidepanel/sidepanel.html?tabId=%d" % (ext_id, prod_id))
        res = sp3.evaluate("(id) => new Promise(r => chrome.runtime.sendMessage({type: 'recorder:start', tabId: id}, x => r(x)))", prod_id)
        check("PROD: recorder start is refused by policy", res and res.get("ok") is False and "PROD" in res.get("error", ""), res)

        # ---------------------------------------------------------- page never changed by the extension
        page.bring_to_front()
        unchanged = page.evaluate("window.cm.getValue().indexOf('discount = 35;') > 0")
        check("read-only: editor content untouched except the test's own edit", unchanged)
        ctx.close()

    httpd.shutdown()
    site.shutdown()
    if not a.keep:
        shutil.rmtree(work, ignore_errors=True)
    passed = sum(1 for r in results if r[1])
    print("\n%d/%d end-to-end checks passed" % (passed, len(results)))
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
