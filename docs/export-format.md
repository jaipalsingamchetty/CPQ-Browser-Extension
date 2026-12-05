# Assessment export format (offline mode and `/api/admin/export`)

The extension and server accept the CPQ 360 JSON export and close variants. Keys are matched in this order (first found wins):

| Data | Accepted keys | Item fields used |
| --- | --- | --- |
| Run | `run`, `meta`, `metadata` | `id`/`run_id`, `date`/`completed_at`/`created_at`, `project`/`project_name`, `tenant` |
| Findings | `findings` | `id`, `title`, `severity`, `category`, `line`, `guidelines`/`guideline_ids`, `recommendation`/`fix`, `url`, and the object as `object{type,name}` or `object_type`+`object_name` |
| Guideline results | `guidelines`, `guideline_results`, `guideline_objects` | `rule_id`, `title`, `status`, `severity`, `reviewer_verified`, object as above |
| Dependencies | `dependencies`, `dependency_graph.edges` | `from`/`source`, `to`/`target`, `from_type`, `to_type`, `relation` |
| Performance | `performance`, `hotspots` | `p50`, `p95`, `p99` (or `*_ms`), `ms_per_line`, `root_cause_line`, object as above |
| Assets | `assets`, `inventory` | `type`, `name`, `kind`, `source` (BML text, used by rule dry runs), `metadata` (used by `metadata` rules) |
| Release gate | `gate`, `release_gate` | `decision`, `date` |
| Rule packs | `rule_packs`, `packs` | full packs with `layer` (offline mode uses them instead of the starter pack) |
| Selector pack | `selector_pack` | as `extension/config/starter-selectors.json` |

Objects are matched by name, case-insensitively, and by type when both sides have one. `tests/fixtures/sample-export.json` is a complete example.
