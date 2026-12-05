# Oracle CPQ assessment guidelines

Version 0.9. Source review date 1 December 2026.

Synthetic test catalogue in the same format as the CPQ 360 guideline catalogue. Wording is illustrative.

## Evaluation contract

| Result | When to use |
|---|---|
| PASS | Control shown. |

## Rule catalog

### BML-001 — Query repeated in a loop

- **Method** — Static
- **Default severity** — Medium
- **Fail when** — A table query runs on every pass of a loop.
- **Evidence** — Script and loop path.
- **Remediation** — Query once before the loop. See BML-003.
- **Source** — [Example reference](https://example.com/bml)

### BML-003 — Nested iteration over large collections

- **Method** — Hybrid
- **Default severity** — Medium
- **Fail when** — Nested loops breach the runtime budget.
- **Evidence** — Script and timings.
- **Remediation** — Use keyed lookups.
- **Source** — Assessment extension.

### NUM-001 — Unguarded decimal conversion

- **Method** — Hybrid
- **Default severity** — High
- **Fail when** — Text is converted to a number without validation.
- **Evidence** — Script.
- **Remediation** — Validate before converting.
- **Source** — [Example reference](https://example.com/num)

### LIM-001 — Control characters

- **Method** — Static
- **Default severity** — Critical
- **Fail when** — Source contains a raw control character.
- **Evidence** — Source bytes.
- **Remediation** — Remove the character.
- **Source** — [Example reference](https://example.com/lim)

### APR-001 — Approval routing

- **Method** — Scenario
- **Default severity** — High
- **Fail when** — A quote above the limit is not routed to the right approver.
- **Evidence** — Non-production quote and approval history.
- **Remediation** — Correct the approval rule.
- **Source** — [Example reference](https://example.com/apr)

### REL-004 — Release record

- **Method** — Manual
- **Default severity** — Medium
- **Fail when** — No reviewer-verified release record exists.
- **Evidence** — Release record.
- **Remediation** — Record the release.
- **Source** — Assessment extension.

### DAT-001 — Data Table indexing

- **Method** — Hybrid
- **Default severity** — Medium
- **Fail when** — A large table is queried on unindexed columns.
- **Evidence** — Table metadata.
- **Remediation** — Index the queried columns.
- **Source** — [Example reference](https://example.com/dat)

### UI-011 — Strict comparisons

- **Method** — Static
- **Default severity** — Low
- **Fail when** — Script relies on loose equality.
- **Evidence** — Script.
- **Remediation** — Use strict equality.
- **Source** — [Example reference](https://example.com/ui)
