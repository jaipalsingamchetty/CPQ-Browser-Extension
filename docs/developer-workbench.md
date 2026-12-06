# Developer workbench

Open it from the in-page guardrail panel (**Open in workbench**) or the side panel (⌨). It works against the Oracle CPQ tab chosen at the top, in your own CPQ session, with your CPQ permissions. No CPQ 360 server is needed.

| Feature | What it does | Oracle CPQ access |
| --- | --- | --- |
| Editor | BML, JavaScript/CSS and XSL editing with syntax colouring, live guardrails (line markers, issues list, line/complexity/nesting counters), compare and download | none |
| Read from CPQ editor | Copies the code from the editor open in the CPQ tab (CodeMirror, Ace, Monaco or a plain text box) | reads the page |
| Apply to CPQ editor | Shows a diff, then writes the code into the open CPQ editor. You review it and click **Save in CPQ**. Undo works in the CPQ editor. Off on PROD and on unregistered sites | writes into the page editor only, never saves |
| Load library function | Loads a Util Library function by variable name (`namespace.name` for folders) | `GET /rest/v19/bml/library/functions/{name}` |
| Open in local editor | Writes the code to your work folder and opens it in VS Code (or your editor). Saved changes come back automatically | local companion only |
| Global search | Searches BML scripts site-wide (libraries, rules, commerce, document conditions), Data Tables by name and column, matching rows, integrations and commerce documents | `GET /rest/v19/bml/scripts` (CPQ 26A+; older releases scan the Util Library), `/datatables`, `/datatables/{t}/fields`, `/adminCustom{Table}`, `/integrationVendors`, `/commerceProcessSetups/{p}/integrations`, `/commerceProcesses/{p}/documents` |
| Quote / transaction | Finds a transaction by internal ID (bs_id) or quote number, shows key fields and lines, and opens it in CPQ | `GET /rest/v19/commerceDocumentsOraclecpqoTransaction[/{id}[/transactionLine]]` |
| Debug & test | Runs a library function with parameter values through the CPQ debug API (optionally with trace probes), saves test cases, runs them all, and generates a BML test-util function | `POST /rest/v19/bml/library/functions/actions/debug`, DEV/TEST/UAT only |
| REST explorer | GET any CPQ REST endpoint and see the JSON; copy as cURL or as a BML call | GET only |
| Snippets | Templates for util functions, Data Table lookups, REST callouts, JSON, configuration rules, commerce library, Document Designer and XSL, and test assertions | none |

File Manager has no Oracle CPQ REST API, so it cannot be searched.

## Safety

All CPQ calls go through the content script of the chosen CPQ tab. A fixed allowlist in the code (not configuration) decides what may run:

- **GET** on `/rest/v…/…` paths of the same site: allowed (read-only).
- **POST** to the BML debug action only, and only on registered DEV, TEST or UAT sites.
- **PUT, PATCH, DELETE** and every other POST: refused. The workbench never deploys, imports, updates or deletes anything in CPQ.
- Writing into the page editor is refused on PROD and on unregistered sites. Saving is always your own click in CPQ.

Debug runs the function's code on the CPQ server in debug mode. External calls inside the function (`urldata…`) still run.

## Configuration (no code change)

- `extension/config/cpq-endpoints.json`: API version, commerce process and document variable names, quote-number field, summary fields, UI link patterns. Change it for a custom commerce process or an older REST version.
- `extension/config/snippets.json`: your team's code templates.

## Local editor companion

On the developer's computer, from the server folder:

```powershell
python -m cpq360_ext companion --folder "C:\CPQWork"            # VS Code if installed, else the default editor
python -m cpq360_ext companion --folder "C:\CPQWork" --editor "notepad++"
```

Paste the printed address and token on the workbench's **Local editor** tab and connect. The companion:

- listens on 127.0.0.1 only
- requires the token
- accepts calls only from the extension
- never reads or writes outside the work folder

Files are saved as `<work folder>\<CPQ host>\<object>.bml` (or `.js` / `.xsl`).
