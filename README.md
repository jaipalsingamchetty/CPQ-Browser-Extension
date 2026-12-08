# CPQ 360 Assist

A Chrome / Edge extension (Manifest V3) that brings CPQ 360 assessment evidence and configurable guardrails into Oracle CPQ, for developers, testers, business analysts and sales users. It is read-only to Oracle CPQ.

| Part | Folder | What it is |
| --- | --- | --- |
| Extension | `extension/` | The browser extension (load unpacked, or pack for the Web Store / policy install) |
| Extension API (reference server) | `server/` | `/api/ext/*` and the rule-pack admin API, plus an admin page at `/admin`. Python 3.9+ standard library only (PyYAML optional) |
| Tests | `tests/` | JS unit tests, Python server tests, JS/Python engine parity tests, Chrome end-to-end test |
| Docs | `docs/` | API contract, rule authoring, export format, deployment |

## Developer workbench (v1.2)

v1.2.1 adds a **Connection** tab: register the site as DEV/TEST/UAT, sign in to REST with a CPQ user or token on SSO sites, and set custom commerce process and document names. See [docs/developer-workbench.md](docs/developer-workbench.md#connection-tab-per-site).

Open it from the in-page panel or the side panel (⌨). It works in your own CPQ session on the CPQ tab you choose. See `docs/developer-workbench.md`.

- **Editor:** BML, JS/CSS and XSL editing with live guardrails. **Read from** the CPQ editor, and **Apply to** it after a diff (you still click Save in CPQ; off on PROD). Load a Util Library function by name, compare changes, and open the code in **VS Code or any local editor** with automatic sync back (local companion).
- **Global search:** BML scripts site-wide (CPQ 26A global search, with a fallback for older releases), Data Tables by name, column and row values, integrations and commerce documents.
- **Quote / transaction ID:** look up by bs_id or quote number, see the lines, and open the transaction in CPQ.
- **Debug & test:** run a function through the CPQ debug API with parameter values and value tracing. Save test cases, run them all, and generate a BML test-util function.
- **REST explorer** (GET) and a **snippet library** (`config/snippets.json`).
- **Read-only to CPQ data:** a fixed allowlist permits only GETs plus the debug POST on DEV/TEST/UAT.

## What it does (release 1.0)

| Requirement | Where |
| --- | --- |
| GEN-01 context detection, driven by a remote **selector pack** | `src/content/context.js`, `config/starter-selectors.json` |
| GEN-02 side panel: Guidelines, Findings, Impact, Evidence, Defect, Rules | `src/sidepanel/` |
| GEN-03 environment banner; red line + recording off on PROD and unregistered sites | `src/content/ui.js`, `src/lib/settings.js` |
| GEN-04 role-based panels (role comes from CPQ 360) | server `settings.panels` |
| GEN-06 freshness warning when the assessment is older than the policy | side panel header |
| DEV-01 inline guardrail lint with editor markers (CodeMirror 5, Ace, Monaco, textarea) | `src/content/bridge.js`, `src/engine/` |
| DEV-02 line / complexity / nesting counters from tenant thresholds (amber at 80%) | dock + side panel |
| DEV-03 "Check now" full server check (adds CPQ-log metrics such as p95) | `POST /api/ext/lint` |
| DEV-04 impact (dependents / dependencies) and performance | Impact tab |
| QA-01/02 scenario recorder (masked values, quote snapshots) → reviewer evidence with approval | Evidence tab, `POST /api/ext/evidence` |
| QA-03 defects to Jira / Azure DevOps (queued + CSV when not configured) | Defect tab, `POST /api/ext/defects` |
| CFG-01…14 configurable guardrails: rules, thresholds, messages, personas, selectors are **data** | `docs/rule-authoring.md` |
| Offline mode: load a CPQ 360 JSON export, no server | Options page |

**All 233 CPQ 360 guidelines.** `python -m cpq360_ext import-catalogue <cpq_guidelines.md>` turns the CPQ 360 guideline catalogue into the baseline rule layer:

- 26 rules run live in the browser.
- 115 rules are decided by the assessment run.
- 92 rules are decided by recorded scenarios or reviewer records.

See `docs/rule-authoring.md`.

**Guardrails are data.** Every rule names one of ten built-in detector types (`pattern`, `ast_query`, `metric`, `metadata`, `dependency`, `dom`, `composite`, `scenario`, `manual`, `assessment`) and fills in parameters. Admins add or change rules in CPQ 360 (draft → validate → dry run → four-eyes approval → publish, optionally to pilot users) and every extension picks them up within 15 minutes. No code change, build or store release. Only a new detector *type* needs code.

## Fastest start: no server

`python3 tools/build.py --catalogue <CPQ360>/config/cpq_guidelines.md` builds `dist/cpq360-assist-extension-<version>-with-guidelines.zip` with all 233 guidelines built in:

1. Unzip it.
2. In `chrome://extensions`, turn on Developer mode, choose **Load unpacked**, and select the `CPQ360-Assist-<version>` folder (the one that contains `manifest.json`).
3. Open an Oracle CPQ page.

Live checks, the Rules tab and evidence download all work without a server. Connect a server for assessment findings, evidence approval and defects. The catalogue is customer content: the generated `extension/config/catalogue-baseline.json` is git-ignored, so never commit it.

## Quick start with the reference server (local, 5 minutes)

```bash
# 1. Reference server
cd server
python3 -m cpq360_ext import-catalogue <CPQ360>/config/cpq_guidelines.md --data ./data --publish   # all 233 guidelines
#   (or the illustrative starter pack: import-pack --data ./data --layer baseline ../extension/config/starter-baseline.json)
python3 -m cpq360_ext import-pack --data ./data --layer customer ../extension/config/sample-customer.json
python3 -m cpq360_ext load-export --data ./data ../tests/fixtures/sample-export.json   # or your CPQ 360 export
python3 -m cpq360_ext create-key --data ./data --user you --role developer           # prints an API key
python3 -m cpq360_ext create-key --data ./data --user admin1 --role admin
python3 -m cpq360_ext create-key --data ./data --user approver1 --role approver
python3 -m cpq360_ext serve --data ./data --port 8360
#    admin page: http://127.0.0.1:8360/admin
```

2. Chrome → `chrome://extensions` → Developer mode → **Load unpacked** → select `extension/`.
3. The Settings page opens: server URL `http://127.0.0.1:8360`, paste your key, **Save and connect**. Register your CPQ sites (DEV / TEST / UAT / PROD).
4. Open an Oracle CPQ page and click the toolbar icon for the side panel.

For production, run the server behind HTTPS (or `--tls-cert/--tls-key`), or mount the same routes in the CPQ 360 server (see `docs/api.md`).

## Tests

```bash
node --test tests/js/*.test.js                 # 25 engine, detection, settings and workbench tests
python3 -m unittest discover -s tests/py       # 29 server, catalogue, companion and JS/Python parity tests
CPQ360_CATALOGUE=<CPQ360>/config/cpq_guidelines.md python3 -m unittest tests/py/test_catalogue.py   # also imports the real catalogue
python3 tests/e2e/run_e2e.py                   # 30 checks: real extension in Chrome for Testing against mock CPQ pages
python3 tests/e2e/run_workbench_e2e.py         # 31 checks: developer workbench against a mock CPQ REST API
```

The end-to-end test needs Playwright (Python) and Chrome for Testing or Chromium. Branded Chrome 137+ ignores `--load-extension`. It covers connection, live lint with CodeMirror markers, server check, side panel tabs, a rule published by an admin reaching an open page with no release, recorder masking, evidence approval, defects, the PROD banner and recording refusal.

## Build

```bash
python3 tools/build.py      # dist/cpq360-assist-extension-1.0.0.zip and dist/cpq360-ext-server-1.5.0-ext.zip
```

## Security model (summary)

- Host access only to `*.bigmachines.com`, `*.oraclecloud.com` and the configured CPQ 360 server (requested at runtime). No `<all_urls>`, cookies or history permissions.
- Read-only to Oracle CPQ data: the guardrails make no requests to CPQ. The developer workbench calls CPQ REST in the user's own session, through a fixed allowlist: GET only, plus the BML debug action on DEV/TEST/UAT. Code can be written into the open page editor (not saved) on non-PROD sites only.
- No third-party endpoints, no analytics SDKs, no remote code. Rule packs are declarative and validated: unknown detector types or parameters are rejected, and regexes are checked for catastrophic backtracking.
- API key in `chrome.storage.session` by default. "Remember on this device" is opt-in, and sign-out clears cached data.
- Recorder masks passwords, card, account, email and phone fields (configurable in the selector pack). Recording is off on PROD and unregistered sites, and the server refuses PROD evidence by policy.
- All UI text is set with `textContent`; extension pages and the admin page run under a strict CSP.

## Known limits

- `config/starter-selectors.json` is a starting point. Oracle CPQ markup differs by release and site, so validate the selectors on each client site and publish corrections as a selector pack. No extension release is needed.
- The starter rule pack (`AST-*`) is illustrative and used only when nothing is connected. In production, import the CPQ 360 guideline catalogue as the baseline layer.
- Live checks see one script at a time. Rules CPQ 360 decides through helper resolution, metadata or telemetry are candidates in the browser; the assessment result stays the authority.
- Regex safety is enforced by validation (no back-references, nested quantifiers, look-behind or possessive forms) and a per-rule time budget in the dry run, not by the RE2 engine.
- The reference server stores data in files. In a CPQ 360 installation, mount the routes on its user, project and assessment store.
- Monaco and Ace marker support is implemented but was end-to-end tested only with CodeMirror 5 and textarea.
