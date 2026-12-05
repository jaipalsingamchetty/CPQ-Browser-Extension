"""Build release zips into dist/: the extension, the reference server and the full source."""
import argparse
import json
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
sys.path.insert(0, str(ROOT / "server"))


def zipdir(zpath: Path, base: Path, arc_prefix: str = "", exclude=()):
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        for p in sorted(base.rglob("*")):
            rel = p.relative_to(base)
            if p.is_dir() or any(part in exclude for part in rel.parts) or p.suffix in (".pyc", ".tmp"):
                continue
            z.write(p, arc_prefix + str(rel).replace("\\", "/"))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--catalogue", help="CPQ 360 config/cpq_guidelines.md to build into the extension (customer content: the generated pack is git-ignored)")
    args = ap.parse_args()
    from cpq360_ext import __version__ as server_version
    from cpq360_ext import catalogue, rules
    built_in = ROOT / "extension/config/catalogue-baseline.json"
    if args.catalogue:
        pack, rep = catalogue.import_file(args.catalogue)
        if not rep["valid"]:
            raise SystemExit("catalogue pack is invalid: %s" % rep["errors"][:5])
        built_in.write_text(json.dumps(pack, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print("built in: %s (%d rules, %d live)" % (pack["name"], rep["total_rules"], rep["live"]))
    elif built_in.exists():
        print("built in: existing %s" % built_in.name)
    ext_version = json.loads((ROOT / "extension/manifest.json").read_text())["version"]
    # keep the server's bundled defaults in step with the extension's starter packs
    for f in (ROOT / "extension/config").glob("*.json"):
        if f.name != built_in.name:
            shutil.copy2(f, ROOT / "server/cpq360_ext/defaults" / f.name)
    base = json.loads((ROOT / "extension/config/starter-baseline.json").read_text())
    assert rules.validate_pack(base)["ok"], "starter baseline pack is invalid"
    DIST.mkdir(exist_ok=True)
    suffix = "-with-guidelines" if built_in.exists() else ""
    ext_zip = DIST / ("cpq360-assist-extension-%s%s.zip" % (ext_version, suffix))
    # one top-level folder holding manifest.json: unzip, then "Load unpacked" that folder
    zipdir(ext_zip, ROOT / "extension", "CPQ360-Assist-%s/" % ext_version)
    srv_zip = DIST / ("cpq360-ext-server-%s.zip" % server_version)
    zipdir(srv_zip, ROOT / "server", "server/", exclude=("__pycache__", "data"))
    src_zip = DIST / ("cpq360-assist-source-%s.zip" % ext_version)
    zipdir(src_zip, ROOT, "cpq360-assist/", exclude=("__pycache__", "dist", "out", "data", "node_modules", ".git", built_in.name))
    for z in (ext_zip, srv_zip, src_zip):
        print("%-48s %6.0f KB" % (z.name, z.stat().st_size / 1024))


if __name__ == "__main__":
    main()
