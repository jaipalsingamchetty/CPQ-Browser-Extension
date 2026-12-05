# Extension API contract (`ext/1`)

All calls use `Authorization: Bearer <API key>`. JSON in and out. The extension sends `X-CPQ360-Extension: <version>`.

## Extension routes

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/ext/version` | – | `{product, version, api: "ext/1", minExtension, user: {name, role}, features}` |
| GET | `/api/ext/config` | `If-None-Match` | `{packs[], selectors, panels{role: [tabs]}, policy{freshnessDays, recordOnProd, defectTargets, ruleBudgetMs}, environments[], etag}` or `304` |
| GET | `/api/ext/context` | `host, objectType, objectName, pageType` | `{run, object{found}, findings[], guidelines[], dependents[], dependencies[], performance, metadata, gate}` |
| POST | `/api/ext/lint` | `{kind, objectType, objectName, text, metrics?, metadata?, lang?}` | `{results[], summary, counters[], facts, packVersions}`; adds p50/p95/p99 and ms per line from the loaded assessment |
| POST | `/api/ext/evidence` | `{rule_ids[], result: PASS\|FAIL, rationale, evidence_ref, steps[], snapshots[], env, host, objectType, objectName, screenshot?}` | `201 {id, status: "pending_approval"}` |
| POST | `/api/ext/defects` | `{target: jira\|ado, title, rule_id?, severity, description, steps, context, screenshot?}` | `201 {id, status: created\|queued\|failed, key?, url?}` |
| POST | `/api/ext/telemetry` | `{events: [{name}]}` | `204` (only when the user opted in) |

A result: `{rule_id, title, family, severity, enforcement, evaluation, status: PASS|FAIL|NOT_TESTED|NOT_APPLICABLE, candidate, hits: [{line, detail, message}], message, why, fix, reason, source}`.

## Admin routes (role `admin`; approve, promote, rollback and evidence decisions need `admin` or `approver`)

| Method | Path |
| --- | --- |
| GET | `/api/admin/packs`, `/api/admin/packs/{layer}`, `/api/admin/packs/{layer}/versions/{n}`, `/api/admin/packs/{layer}/diff?from=&to=` |
| PUT | `/api/admin/packs/{layer}/draft` (JSON or YAML) |
| POST | `/api/admin/packs/{layer}/dry-run`, `/approve`, `/promote`, `/rollback` |
| GET | `/api/admin/effective` (merged rules) |
| PUT | `/api/admin/selectors`, `/api/admin/settings`, `/api/admin/export` |
| GET | `/api/admin/evidence?status=`, `/api/admin/defects`, `/api/admin/defects.csv?target=jira\|ado`, `/api/admin/audit?n=` |
| POST | `/api/admin/evidence/{id}/decision {decision: approved\|rejected, note}`; the submitter cannot decide their own evidence |

Roles: `developer`, `tester`, `analyst`, `sales`, `admin`, `approver`, `portal`. `approver` is shown as `admin` panels in the extension, and `portal` as `analyst`.

## Mounting in CPQ 360

The reference server keeps everything in files (`server/cpq360_ext/store.py`). To embed the routes in CPQ 360:

- Map API keys to CPQ 360 users and roles.
- Serve packs from Administration › Rules & catalogues (the guideline catalogue is the baseline layer).
- Answer `/context` from the latest run of the project mapped to the site's host.
- Route evidence into the reviewer-record workflow so approved records update the guideline result and health score.

The engine (`server/cpq360_ext/rules.py`, `bml.py`) is self-contained and matches the browser engine exactly (`tests/py/test_parity.py`).
