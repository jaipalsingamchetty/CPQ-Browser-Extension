# Writing guardrail rules

## Using the CPQ 360 guideline catalogue (all 233 rules)

CPQ 360's catalogue (`config/cpq_guidelines.md`, v1.21: 233 rules in 24 families) becomes the **baseline layer**:

```bash
cd server
python -m cpq360_ext import-catalogue "<path>/config/cpq_guidelines.md" --data ./data            # saved as a baseline draft
#   then dry-run and approve it in /admin (four-eyes), or for the first set-up:
python -m cpq360_ext import-catalogue "<path>/config/cpq_guidelines.md" --data ./data --publish
python -m cpq360_ext import-catalogue "<path>/config/cpq_guidelines.md" --out baseline.json      # just write the pack
```

Every catalogue rule is imported with its method, severity, fail condition, evidence, remediation, sources and related rules:

| How it is decided | Rules (v1.21) | In the extension |
| --- | --- | --- |
| Live in the browser (mapping file `server/cpq360_ext/defaults/catalogue-detectors.json`) | 26 | Checked as the user types, with line markers; "Check now" repeats the check on the server |
| CPQ 360 assessment (`assessment` detector) | 115 | Result for the object comes from the last assessment run (side panel and "Check now") |
| Recorded scenario (`scenario`) | 86 | Listed for testers in the Evidence tab (searchable; rules for the current page first) |
| Reviewer record (`manual`) | 6 | Listed in the Evidence tab |

Release-gate rules (LIM-001, PRC-003, APR-001, APR-002, INT-001, DOC-001, REL-002, REL-004, CFG-002, ERR-004, NUM-004) and Critical rules are `gate`. Live rules are `warn`, and the rest are `inform`. The importer also adds the customer-policy review triggers POL-BML-001..003 (250 lines, complexity 15, nesting 4).

A new catalogue version is a re-import. To run another rule live, or to change a live check, edit the mapping file (`live` section) and re-import. Neither needs a code change.

Live checks see one script at a time. Where CPQ 360 resolves helper calls or uses metadata or telemetry, the mapping marks the browser check `Hybrid`, so a match is a candidate, not a FAIL. The assessment result stays the authority.

The catalogue is customer-supplied content: keep it on the CPQ 360 server. The extension receives it through `/api/ext/config` and does not bundle it. For offline users, `python -m cpq360_ext export-offline --data ./data --out offline.json` writes one file with the export, the rule packs and the selector pack.

Rules live in **rule packs**: JSON or YAML documents in three layers.

| Layer | Who owns it | Notes |
| --- | --- | --- |
| `baseline` | CPQ 360 (the Oracle CPQ guideline catalogue) | Read-only to customers; replaced as a whole. Cannot carry overrides. |
| `customer` | The client's CPQ CoE | New rules, tenant thresholds, overrides of baseline rules |
| `project` | A project or environment | Narrow changes; same powers as `customer` |

The effective rule set is merged baseline → customer → project, and a later layer wins. A customer or project pack can add rules and override fields of existing rules, but it cannot redefine a baseline rule. The extension shows which layer set each value.

## Pack format

```yaml
layer: customer
version: "3"
thresholds:            # tenant-wide named values; rules refer to them by name
  bml_max_lines: 200
  max_discount_pct: 30
rules:
  - id: CUS-PRC-014                     # ABC-123 / CUS-PRC-014 style, unique
    family: Pricing
    title: No hard-coded discount above the approval limit
    severity: High                      # Critical | High | Medium | Low  (score weights 4/3/2/1)
    enforcement: gate                   # inform (hint) | warn (lint underline) | gate (counts toward release gate)
    evaluation: Auto                    # Auto | Hybrid | Scenario | Manual
    applies_to: { kinds: [bml], objects: [bml_function], pages: [bml_editor], environments: [DEV, TEST] }
    detector:
      type: ast_query
      node: numeric_literal
      assign_to_regex: discount
      gt: { threshold_ref: max_discount_pct }
    thresholds: {}                      # rule-level values (override pack thresholds for this rule)
    message: "Discount above {max_discount_pct}% is hard-coded: {detail}."
    why: Bypasses the approval chain.
    fix: Read the limit from the Discount_Limits Data Table.
    messages: { de: { message: "Rabatt über {max_discount_pct}% ist fest codiert: {detail}." } }
    personas: [developer, tester]       # developer | tester | analyst | sales | admin
    status: active                      # draft | review | approved | active | retired | disabled
overrides:
  - rule_id: AST-BML-005
    set: { severity: Low, enforcement: inform }
    justification: Debug output is allowed on DEV during the Q1 rebuild   # >= 10 characters
    expires: "2027-03-31"                                                  # required when weakening
```

Placeholders in `message`: any threshold name, `{detail}` (what matched) and `{value}` (metric value).

## Detector types

| Type | Checks | Parameters |
| --- | --- | --- |
| `pattern` | Regex over text (BML, script, css, html, template) | `regex`, `flags` (`i`, `m`), `targets`, `max_hits`, `code_only` (ignore comments and string contents in BML and scripts) |
| `ast_query` | BML structure | `node`: `call` \| `numeric_literal` \| `string_literal` \| `loop`; `name_in`, `name_regex`, `inside: loop`, `assign_to_regex`, `value_regex`, `gt`/`gte`/`lt`/`lte` (number or `{threshold_ref}`), `depth_gt` |
| `metric` | A measured value | `metric`: `lines`, `lines_total`, `complexity`, `nesting`, `length_chars`, `p50_ms`, `p95_ms`, `p99_ms`, `ms_per_line`, `error_rate`; `operator`: `gt`, `gte`, `lt`, `lte`, `eq`, `ne`; `value` or `threshold_ref` |
| `metadata` | Properties of attributes, Data Tables, actions, approvals, users… | `object`, `field` (dot path), `operator` (+ `in`, `not_in`, `exists`, `missing`, `regex`, `not_regex`), `value` / `threshold_ref`, `name_field` |
| `dependency` | Dependency-graph conditions (server) | `relation`: `fan_in`, `fan_out`, `cycle`, `orphan`; `count_gt` |
| `dom` | An element on the live CPQ page (browser) | `selector_ref` (a name in the selector pack), `condition`: `exists`, `absent`, `text_matches`; `text_regex` |
| `composite` | Combination | exactly one of `all: [...]`, `any: [...]`, `not: {...}` |
| `scenario` | A tester checklist; decided by a recorded scenario + approver | `steps`, `expected` |
| `manual` | Reviewer judgement | `evidence_needed` |
| `assessment` | Decided by the CPQ 360 assessment run (cross-object, metadata, telemetry) | `evidence_needed` |

Results follow the CPQ 360 evaluation contract:

- `Auto` rules return PASS or FAIL.
- `Hybrid` matches are candidates: NOT_TESTED until a scenario or telemetry confirms them. No match means PASS (no candidate found).
- `Scenario` and `Manual` rules are never decided by the tool.
- NOT_APPLICABLE results are not counted as passes.

## Safety rules (enforced at validation)

- Only the parameters listed above are accepted. Anything else is rejected, including scripts, code or URLs to fetch.
- Regex: at most 500 characters. Back-references, inline flags, look-behind and named groups, atomic groups, possessive quantifiers and nested quantifiers such as `(a+)+` are rejected. The pattern must work the same in JavaScript and Python.
- Disabling a rule, or changing its severity or enforcement, needs a justification and an expiry date. Expired overrides lapse automatically.
- Publishing a draft that adds, changes or removes a `gate` or Critical rule, or that weakens a rule, needs a second person (four-eyes).
- A dry run times each rule. Rules over the policy budget (`policy.ruleBudgetMs`, default 50 ms per object) cannot be published as live `warn` rules.

## Workflow

1. **Draft:** `PUT /api/admin/packs/{layer}/draft` (JSON or `application/yaml`), or the admin page. The draft is validated on save.
2. **Dry run:** `POST /api/admin/packs/{layer}/dry-run` with `samples`, or without them to use assets with source text from the loaded export. Shows fails and passes before and after, per-rule hits and timings.
3. **Approve:** `POST /api/admin/packs/{layer}/approve` (admin or approver; four-eyes where required). Optional `{"rollout": {"mode": "pilot", "users": [...]}}`, then `POST …/promote`.
4. **Rollback:** `POST /api/admin/packs/{layer}/rollback {"version": N}`. Compare versions with `GET …/diff?from=&to=`.

Extensions fetch `GET /api/ext/config` (ETag) at start-up and every 15 minutes. Every step is in the audit log.

Validate a pack offline: `python3 -m cpq360_ext validate pack.yaml --below baseline.json`.
