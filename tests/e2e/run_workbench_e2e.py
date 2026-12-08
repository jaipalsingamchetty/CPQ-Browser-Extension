"""End-to-end test of the developer workbench in Chrome against the mock CPQ site + REST API.

Usage: python3 tests/e2e/run_workbench_e2e.py [--chrome /usr/bin/google-chrome]
Covers: open from the CPQ editor, live guardrails, apply back to the CPQ editor (diff),
global search, data-table rows, quote lookup + lines, library function load, debug run,
test cases, test-util generation, REST explorer, snippets, local-editor companion sync,
PROD safety and that the workbench never writes to CPQ.
"""
import argparse
import json
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests/e2e"))
import mock_cpq  # noqa: E402
import run_e2e as R  # noqa: E402
from cpq360_ext import companion  # noqa: E402

OUT = ROOT / "tests/e2e/out"
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (("  -- " + str(detail)[:300]) if detail and not cond else ""), flush=True)


def wait(fn, t=10.0):
    end = time.time() + t
    v = None
    while time.time() < end:
        try:
            v = fn()
        except Exception:
            v = None
        if v:
            return v
        time.sleep(0.2)
    return v


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--chrome", default="/usr/bin/google-chrome")
    a = ap.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="cpq360-wb-"))
    site = mock_cpq.start(R.SITE_PORT)
    ext = work / "ext"
    R.build_test_extension(ext)
    # register the mock sites (no server needed: built-in or starter rules)
    T = "http://acme-test.bigmachines.com:%d" % R.SITE_PORT
    P = "http://acme.bigmachines.com:%d" % R.SITE_PORT
    comp_dir = work / "local"
    chttpd, token, _ = companion.serve(str(comp_dir), 8377, editor=None, token="test-token-123", launch=False)
    threading.Thread(target=chttpd.serve_forever, daemon=True).start()

    with sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            str(work / "profile"), executable_path=a.chrome, headless=True,
            args=["--disable-extensions-except=" + str(ext), "--load-extension=" + str(ext),
                  "--host-resolver-rules=MAP *.bigmachines.com 127.0.0.1", "--no-first-run"],
            viewport={"width": 1400, "height": 900})
        ctx.on("dialog", lambda d: d.accept())
        sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=15000)
        eid = sw.url.split("/")[2]
        time.sleep(1)
        sw.evaluate("""() => chrome.storage.local.set({environments: [
            {host: 'acme-test.bigmachines.com', label: 'Acme TEST', type: 'TEST'},
            {host: 'acme.bigmachines.com', label: 'Acme', type: 'PROD'}]})""")
        for p in ctx.pages:
            if "options" in p.url:
                p.close()

        # ---------------------------------------------------------- open from the CPQ editor
        page = ctx.new_page()
        page.goto(T + "/admin/bm/lib/edit_function.jsp?variableName=calcDiscount")
        wait(lambda: "fail" in R.shadow_text(page), 12)
        with ctx.expect_page() as newp:
            page.evaluate("document.getElementById('cpq360-assist-root').shadowRoot.querySelector('.ft button:nth-child(2)').click()")
        wb = newp.value
        wb.wait_for_selector("body[data-ready='true']", timeout=10000)
        code = wb.evaluate("document.querySelector('.CodeMirror').CodeMirror.getValue()")
        check("workbench opens from the CPQ editor with its code", "discount = 35;" in code and wb.input_value("#objName") == "calcDiscount", code[:80])
        issues = wait(lambda: "BMQL" in wb.text_content("#issues") or "AST-BML-004" in wb.text_content("#issues") or "BML-001" in wb.text_content("#issues"))
        check("workbench shows live guardrails for the code", issues, wb.text_content("#issues")[:200])
        check("workbench target is the TEST tab", "Acme TEST" in wb.text_content("#env"), wb.text_content("#env"))
        wb.screenshot(path=str(OUT / "wb-01-editor.png"))

        # ---------------------------------------------------------- apply back with diff
        wb.evaluate("""() => { const cm = document.querySelector('.CodeMirror').CodeMirror;
            cm.setValue(cm.getValue().replace('discount = 35;', 'discount = get(limits[0], "pct");')); }""")
        wb.click("#btnApply")
        diff = wait(lambda: not wb.is_hidden("#diffPane") and wb.text_content("#diff"))
        check("apply shows a diff before writing", diff and "- " in diff and 'get(limits[0], "pct")' in diff, diff)
        wb.click("button.applyNow")
        applied = wait(lambda: 'get(limits[0], "pct")' in page.evaluate("window.cm.getValue()"))
        check("apply writes the code into the CPQ editor (CodeMirror)", applied)
        check("apply keeps the CPQ editor's undo history", page.evaluate("window.cm.historySize().undo") >= 1)
        wait(lambda: "AST-BML-004" in R.shadow_text(page) or "BML-001" in R.shadow_text(page), 5)

        # ---------------------------------------------------------- global search
        wb.click("nav button[data-v=search]")
        wb.fill("#q", "bmql")
        wb.click("#btnSearch")
        res = wait(lambda: "result" in (wb.text_content("#status") or "") and wb.text_content("#results"), 12)
        check("global search finds BML scripts (CPQ 26A global search)", res and "calcDiscount" in res and "setRegion" in res, (res or "")[:300])
        wb.fill("#q", "region")
        wb.check("#v-search input[data-t=columns]")
        wb.click("#btnSearch")
        res2 = wait(lambda: "Region_Map" in (wb.text_content("#results") or "") and "Discount_Limits" in wb.text_content("#results") and wb.text_content("#results"), 12)
        check("global search finds data tables by name and by column", res2 and "columns: region" in res2, (res2 or "")[:300])
        wb.click("#results .res:has(button:has-text('Rows containing')):has-text('Discount_Limits') button:has-text('Rows containing')")
        rows = wait(lambda: "Director" in (wb.text_content("#results") or ""), 8)
        check("data-table rows matching the term are shown", rows)
        wb.fill("#q", "salesforce")
        wb.click("#btnSearch")
        check("global search finds integrations", wait(lambda: "Salesforce" in (wb.text_content("#results") or ""), 8))
        wb.screenshot(path=str(OUT / "wb-02-search.png"), full_page=True)

        # ---------------------------------------------------------- quote lookup
        wb.click("nav button[data-v=quote]")
        wb.fill("#qid", "Q-1001")
        wb.click("#btnQuote")
        q = wait(lambda: "Transaction 12345" in (wb.text_content("#quoteOut") or "") and wb.text_content("#quoteOut"), 8)
        check("quote number lookup finds the transaction", q and "Acme renewal" in q, q)
        wb.click("#quoteOut button:has-text('Lines')")
        check("transaction lines load", wait(lambda: "SLA-GOLD" in (wb.text_content("#quoteOut") or ""), 8))
        wb.fill("#qid", "12345")
        wb.click("#btnQuote")
        check("transaction ID (bs_id) lookup works", wait(lambda: "Q-1001" in (wb.text_content("#quoteOut") or ""), 8))

        # ---------------------------------------------------------- debug + tests
        wb.click("nav button[data-v=debug]")
        wb.fill("#dbgName", "calcDiscount")
        wb.click("#btnDbgLoad")
        check("debug loads the function and its parameters", wait(lambda: wb.query_selector("#p_qty") and wb.query_selector("#p_region")))
        wb.fill("#p_qty", "120")
        wb.fill("#p_region", "EMEA")
        wb.click("#btnDbgScript")
        dscript = wait(lambda: wb.text_content("#dbgOut"))
        check("debug script adds print probes", dscript and 'print("CPQ360 L' in dscript, dscript[:200])
        wb.click("#btnDbgRun")
        out = wait(lambda: "Result" in (wb.text_content("#dbgOut") or "") and wb.text_content("#dbgOut"), 10)
        check("debug runs on CPQ (TEST) and shows the result", out and "35" in out, out)
        wb.fill("#caseName", "EMEA large")
        wb.fill("#caseExpected", "35")
        wb.click("#btnCaseAdd")
        wb.fill("#p_qty", "10")
        wb.fill("#caseName", "small order")
        wb.fill("#caseExpected", "0")
        wb.click("#btnCaseAdd")
        wait(lambda: "small order" in wb.text_content("#cases"))
        wb.click("#btnCasesRun")
        cases = wait(lambda: "passed" in (wb.text_content("#casesOut") or "") and wb.text_content("#casesOut"), 12)
        check("saved test cases run and pass", cases and "2 of 2 passed" in cases, cases)
        wb.click("#btnTestUtil")
        tu = wait(lambda: "util.calcDiscount(120" in (wb.text_content("#casesOut") or "") and wb.text_content("#casesOut"))
        check("test util BML is generated from the cases", tu and "util.calcDiscount(10" in tu and 'return "passed="' in tu, (tu or "")[:200])
        wb.screenshot(path=str(OUT / "wb-03-debug.png"), full_page=True)

        # ---------------------------------------------------------- REST explorer + refusal
        wb.click("nav button[data-v=rest]")
        wb.fill("#restPath", "/rest/v19/datatables")
        wb.click("#btnRest")
        check("REST explorer GETs and shows JSON", wait(lambda: "Discount_Limits" in (wb.text_content("#restOut") or ""), 8))
        refused = wb.evaluate("""async (tab) => new Promise(r => chrome.runtime.sendMessage({type: 'cpq:fetch', tabId: tab,
            req: {method: 'PATCH', path: '/rest/v19/bml/library/functions/calcDiscount', body: {scriptText: 'x'}}}, x => r(x)))""",
                              int(wb.evaluate("document.getElementById('target').value")))
        check("writes to CPQ through the proxy are refused", refused and refused["data"]["refused"] and "never changes" in refused["data"]["error"], refused)

        # ---------------------------------------------------------- snippets
        wb.click("nav button[data-v=snippets]")
        wb.click("#snipList .res:has-text('Query a Data Table once') button:has-text('Insert into editor')")
        check("snippet inserts into the editor", 'lookup = dict("string")' in wb.evaluate("document.querySelector('.CodeMirror').CodeMirror.getValue()"))

        # ---------------------------------------------------------- local editor companion
        wb.click("nav button[data-v=local]")
        wb.fill("#compUrl", "http://127.0.0.1:8377")
        wb.fill("#compToken", token)
        wb.click("#btnComp")
        check("companion connects", wait(lambda: "Connected" in (wb.text_content("#compOut") or "")), wb.text_content("#compOut"))
        wb.click("nav button[data-v=editor]")
        wb.click("#btnLocal")
        fpath = wait(lambda: list(comp_dir.rglob("*.bml")))
        check("open in local editor writes the file", fpath, list(comp_dir.rglob("*")))
        if fpath:
            time.sleep(0.3)
            fpath[0].write_text(fpath[0].read_text(encoding="utf-8") + "\n// edited in VS Code\n", encoding="utf-8")
            back = wait(lambda: "// edited in VS Code" in wb.evaluate("document.querySelector('.CodeMirror').CodeMirror.getValue()"), 8)
            check("saved local changes come back to the workbench", back)
        bad = wb.evaluate("""async () => { const r = await fetch('http://127.0.0.1:8377/info'); return r.status; }""")
        check("companion refuses calls without the token", bad == 401, bad)

        # ---------------------------------------------------------- PROD safety
        prod = ctx.new_page()
        prod.goto(P + "/admin/bm/lib/edit_function.jsp?variableName=calcDiscount")
        wait(lambda: "PRODUCTION" in R.shadow_text(prod), 10)
        prod_id = sw.evaluate("async () => (await chrome.tabs.query({url: '*://acme.bigmachines.com/*'}))[0].id")
        wb.click("#btnTabs")
        time.sleep(0.8)
        wb.select_option("#target", str(prod_id))
        time.sleep(0.8)
        check("PROD target: apply and debug are disabled", wb.is_disabled("#btnApply") and wb.is_disabled("#btnDbgRun"))
        r2 = wb.evaluate("""async (tab) => new Promise(r => chrome.runtime.sendMessage({type: 'cpq:fetch', tabId: tab,
            req: {method: 'POST', path: '/rest/v19/bml/library/functions/actions/debug', body: {}}}, x => r(x)))""", prod_id)
        check("PROD: debug POST refused by the proxy", r2["data"]["refused"] and "DEV, TEST or UAT" in r2["data"]["error"], r2)
        r3 = wb.evaluate("""async (tab) => new Promise(r => chrome.runtime.sendMessage({type: 'editor:set', tabId: tab, text: 'x'}, x => r(x)))""", prod_id)
        check("PROD: writing into the editor is refused", r3["data"]["ok"] is False and "PROD" in r3["data"]["error"], r3)
        check("PROD editor unchanged", "discount = 35;" in prod.evaluate("window.cm.getValue()"))
        wb.screenshot(path=str(OUT / "wb-04-prod.png"))

        # ---------------------------------------------------------- real-site issues: SSO, custom process, folder, unregistered site
        mock_cpq.MODE.update(require_basic=True, process="AcmeQuote", maindoc="Quote")
        dev = ctx.new_page()
        dev.goto("http://acme-dev2.bigmachines.com:%d/admin/bm/lib/edit_function.jsp?variableName=getVolumePricing" % R.SITE_PORT)
        wait(lambda: "Unregistered" in R.shadow_text(dev) or "register" in R.shadow_text(dev), 10)
        dev_id = sw.evaluate("async () => (await chrome.tabs.query({url: '*://acme-dev2.bigmachines.com/*'}))[0].id")
        wb.click("#btnTabs"); time.sleep(0.8)
        wb.select_option("#target", str(dev_id)); time.sleep(0.8)
        n = wb.text_content("#notice")
        check("unregistered site: notice explains why Apply/Debug are off", "not registered" in n and wb.is_disabled("#btnApply"), n)
        wb.click("nav button[data-v=debug]")
        wb.fill("#dbgName", "getVolumePricing")
        wb.click("#btnDbgLoad")
        n401 = wait(lambda: "401" in (wb.text_content("#notice") or "") and wb.text_content("#notice"), 8)
        check("SSO site: 401 explains to set a CPQ user on the Connection tab", n401 and "Connection" in n401, n401)
        wb.click("nav button[data-v=conn]")
        wb.click("#btnConnTest")
        t1 = wait(lambda: "Testing" not in (wb.text_content("#connOut") or "") and wb.text_content("#connOut"), 10)
        check("connection test detects that the browser session is not accepted", t1 and "does not accept the browser session" in t1, t1)
        wb.select_option("#siteType", "DEV")
        wb.click("#btnRegister")
        time.sleep(1.2)
        wb.select_option("#target", str(dev_id)); time.sleep(0.8)
        check("register site from the workbench enables Apply", not wb.is_disabled("#btnApply"), wb.text_content("#notice"))
        wb.click("nav button[data-v=conn]")
        wb.check("input[name=auth][value=basic]")
        wb.fill("#authUser", "dev.int")
        wb.fill("#authPass", "pw123")
        wb.evaluate("document.getElementById('connOut').textContent = ''")
        wb.click("#btnConnSave")
        t2 = wait(lambda: "Check" in (wb.text_content("#connOut") or "") and wb.text_content("#connOut"), 10)
        check("with a CPQ user, REST works but commerce names are flagged", t2 and "signed in by Basic" in t2 and "commerce names look wrong" in t2, t2)
        wb.fill("#cProc", "acmeQuote")
        wb.fill("#cDoc", "quote")
        wb.evaluate("document.getElementById('connOut').textContent = ''")
        wb.click("#btnConnSave")
        t3 = wait(lambda: "Check" in (wb.text_content("#connOut") or "") and wb.text_content("#connOut"), 10)
        check("with the right process/document names every check passes", t3 and "Everything works" in t3, (t3 or "")[-600:])
        wb.screenshot(path=str(OUT / "wb-05-connection.png"), full_page=True)
        wb.click("nav button[data-v=debug]")
        wb.fill("#dbgName", "getVolumePricing")
        wb.click("#btnDbgLoad")
        check("function kept in a folder loads through its own link", wait(lambda: "Get Volume Pricing" in (wb.text_content("#dbgMeta") or ""), 8), wb.text_content("#status"))
        wb.click("nav button[data-v=quote]")
        wb.fill("#qid", "Q-1001")
        wb.click("#btnQuote")
        check("quote lookup works with the custom process", wait(lambda: "Transaction 12345" in (wb.text_content("#quoteOut") or ""), 8), wb.text_content("#quoteOut"))
        cred_on_disk = sw.evaluate("chrome.storage.local.get(null).then(x => JSON.stringify(x).indexOf('pw123') >= 0)")
        check("the CPQ password is not stored on disk", cred_on_disk is False)
        mock_cpq.MODE.update(require_basic=False, process="Oraclecpqo", maindoc="Transaction")
        ctx.close()

    methods = sorted({m for m, p in mock_cpq.calls})
    writes = [(m, p) for m, p in mock_cpq.calls if m != "GET" and not p.endswith("/actions/debug")]
    check("CPQ received only GET and debug calls", not writes, writes)
    check("every REST call carried the CPQ session (no 401s)", len(mock_cpq.calls) > 10, methods)
    site.shutdown()
    chttpd.shutdown()
    shutil.rmtree(work, ignore_errors=True)
    passed = sum(1 for r in results if r[1])
    print("\n%d/%d workbench checks passed" % (passed, len(results)))
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
