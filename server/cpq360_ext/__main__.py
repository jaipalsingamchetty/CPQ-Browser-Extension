"""Command line: python -m cpq360_ext <command>

  serve        --data DIR [--host 127.0.0.1] [--port 8360] [--tls-cert F --tls-key F]
  create-key   --data DIR --user NAME --role developer|tester|analyst|sales|admin|approver|portal
  revoke       --data DIR --user NAME
  validate     PACK.json|PACK.yaml [--below baseline.json ...]
  import-pack  --data DIR --layer baseline|customer|project PACK.json|PACK.yaml
  load-export  --data DIR EXPORT.json
  selectors    --data DIR SELECTORS.json
  import-catalogue CPQ_GUIDELINES.md [--mapping MAP.json] [--out PACK.json] [--data DIR [--publish]]
               Convert the CPQ 360 guideline catalogue into the baseline rule pack. With --data the pack is
               saved as a baseline draft (approve it in /admin); --publish publishes it directly (bootstrap).
  companion    --folder DIR [--port 8365] [--editor "code"]
               Local-editor companion for the developer workbench (runs on the developer's PC).
  export-offline --data DIR --out FILE.json
               One file for offline mode: assessment export + active rule packs + selector pack.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import catalogue as catmod
from . import export as exportmod
from . import rules as engine
from .app import serve
from .store import Store, StoreError

HERE = Path(__file__).resolve().parent
STARTER = HERE / "defaults"


def _load(path: str):
    text = Path(path).read_text(encoding="utf-8")
    if path.endswith((".yaml", ".yml")):
        import yaml  # type: ignore
        return yaml.safe_load(text)
    return json.loads(text)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="cpq360_ext", description="CPQ 360 extension API (reference server)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("serve")
    s.add_argument("--data", required=True)
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=8360)
    s.add_argument("--tls-cert")
    s.add_argument("--tls-key")
    k = sub.add_parser("create-key")
    k.add_argument("--data", required=True)
    k.add_argument("--user", required=True)
    k.add_argument("--role", required=True)
    r = sub.add_parser("revoke")
    r.add_argument("--data", required=True)
    r.add_argument("--user", required=True)
    v = sub.add_parser("validate")
    v.add_argument("pack")
    v.add_argument("--below", nargs="*", default=[], help="lower-layer packs whose thresholds this pack may reference")
    i = sub.add_parser("import-pack")
    i.add_argument("--data", required=True)
    i.add_argument("--layer", required=True, choices=engine.LAYERS)
    i.add_argument("pack")
    e = sub.add_parser("load-export")
    e.add_argument("--data", required=True)
    e.add_argument("export")
    se = sub.add_parser("selectors")
    se.add_argument("--data", required=True)
    se.add_argument("pack")
    ic = sub.add_parser("import-catalogue")
    ic.add_argument("catalogue")
    ic.add_argument("--mapping")
    ic.add_argument("--out")
    ic.add_argument("--data")
    ic.add_argument("--publish", action="store_true")
    co = sub.add_parser("companion")
    co.add_argument("--folder", required=True)
    co.add_argument("--port", type=int, default=8365)
    co.add_argument("--editor", help='editor command, e.g. "code" (default: VS Code if found, else the system default)')
    eo = sub.add_parser("export-offline")
    eo.add_argument("--data", required=True)
    eo.add_argument("--out", required=True)
    a = ap.parse_args(argv)

    try:
        if a.cmd == "serve":
            httpd = serve(a.data, a.host, a.port, str(STARTER) if STARTER.exists() else None, a.tls_cert, a.tls_key)
            scheme = "https" if a.tls_cert else "http"
            print("CPQ 360 extension API on %s://%s:%d  (admin page: /admin)" % (scheme, a.host, a.port), flush=True)
            try:
                httpd.serve_forever()
            except KeyboardInterrupt:
                pass
            return 0
        if a.cmd == "create-key":
            print(Store(a.data).create_key(a.user, a.role))
            return 0
        if a.cmd == "revoke":
            print("revoked %d key(s)" % Store(a.data).revoke_user(a.user))
            return 0
        if a.cmd == "validate":
            known = []
            for b in a.below:
                known += list((_load(b).get("thresholds") or {}).keys())
            res = engine.validate_pack(_load(a.pack), known_thresholds=known)
            for e_ in res["errors"]:
                print("ERROR   %s: %s" % (e_["path"], e_["msg"]))
            for w in res["warnings"]:
                print("WARNING %s: %s" % (w["path"], w["msg"]))
            print("valid" if res["ok"] else "invalid")
            return 0 if res["ok"] else 1
        if a.cmd == "import-pack":
            print(json.dumps(Store(a.data).import_published(a.layer, _load(a.pack), "cli")))
            return 0
        if a.cmd == "load-export":
            data = exportmod.normalise(_load(a.export))
            Store(a.data).save_export(data, "cli")
            print("loaded %d findings, %d guideline results, %d assets" % (len(data["findings"]), len(data["guidelines"]), len(data["assets"])))
            return 0
        if a.cmd == "import-catalogue":
            pack, rep = catmod.import_file(a.catalogue, a.mapping)
            print("%s: %d catalogue rules -> %d rules (%d live in the browser, %d assessment, %d scenario, %d manual, %d gate)"
                  % (pack["name"], rep["catalogue_rules"], rep["total_rules"], rep["live"], rep["assessment"], rep["scenario"], rep["manual"], rep["gate"]))
            if rep["unknown_live_ids"]:
                print("warning: mapping lists IDs that are not in the catalogue: " + ", ".join(rep["unknown_live_ids"]))
            if not rep["valid"]:
                for e_ in rep["errors"][:30]:
                    print("ERROR   %s: %s" % (e_["path"], e_["msg"]))
                return 1
            if a.out:
                Path(a.out).write_text(json.dumps(pack, indent=1, ensure_ascii=False), encoding="utf-8")
                print("written " + a.out)
            if a.data:
                st = Store(a.data)
                if a.publish:
                    print("published baseline v%d" % st.import_published("baseline", pack, "cli")["version"])
                else:
                    st.save_draft("baseline", pack, "cli")
                    print("saved as baseline draft: dry-run and approve it in /admin")
            return 0
        if a.cmd == "companion":
            from . import companion as compmod
            httpd, token, ed = compmod.serve(a.folder, a.port, a.editor)
            print("CPQ 360 local-editor companion", flush=True)
            print("  address : http://127.0.0.1:%d" % a.port)
            print("  token   : %s" % token)
            print("  folder  : %s" % Path(a.folder).resolve())
            print("  editor  : %s" % (" ".join(ed) if ed else "system default"))
            print("Paste the address and token in the workbench (Local editor tab). Ctrl+C stops it.", flush=True)
            try:
                httpd.serve_forever()
            except KeyboardInterrupt:
                pass
            return 0
        if a.cmd == "export-offline":
            st = Store(a.data)
            ex = st.export() or {}
            sel = st.selectors() or json.loads((STARTER / "starter-selectors.json").read_text(encoding="utf-8"))
            bundle = dict(ex, rule_packs=st.active_packs(), selector_pack=sel)
            Path(a.out).write_text(json.dumps(bundle, ensure_ascii=False), encoding="utf-8")
            print("offline bundle written: %d rule packs, %d findings" % (len(bundle["rule_packs"]), len(ex.get("findings") or [])))
            return 0
        if a.cmd == "selectors":
            Store(a.data).save_selectors(_load(a.pack), "cli")
            print("selector pack published")
            return 0
    except StoreError as e:
        print("error: %s" % e.message, file=sys.stderr)
        if e.detail:
            print(json.dumps(e.detail, indent=2), file=sys.stderr)
        return 2
    return 1


if __name__ == "__main__":
    sys.exit(main())
