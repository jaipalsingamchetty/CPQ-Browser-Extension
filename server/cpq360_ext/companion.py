"""Local-editor companion for the CPQ 360 developer workbench.

Runs on the developer's own computer, listens on 127.0.0.1 only, and needs the token it
prints at start-up. The workbench sends code; the companion writes it under one folder,
opens it in VS Code (or the editor you name, or the system default) and reports when the
file is saved so the workbench can load the change.

    python -m cpq360_ext companion --folder "C:\\CPQWork" [--port 8365] [--editor "code"]
"""
from __future__ import annotations

import json
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

EXT = {"bml": ".bml", "script": ".js", "template": ".xsl"}
MAX_TEXT = 5 * 1024 * 1024


def safe(name: str, default: str = "untitled") -> str:
    n = re.sub(r"[^A-Za-z0-9 ._-]+", "_", str(name or "")).strip(" .")
    return (n or default)[:100]


def find_editor(preferred: str | None):
    if preferred:
        return shlex.split(preferred, posix=os.name != "nt")
    for cand in ("code", "code.cmd", "code-insiders", "codium"):
        p = shutil.which(cand)
        if p:
            return [p]
    return None


def open_file(path: Path, editor_cmd):
    if editor_cmd:
        subprocess.Popen(editor_cmd + [str(path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return os.path.basename(editor_cmd[0])
    if sys.platform.startswith("win"):
        os.startfile(str(path))  # type: ignore[attr-defined]  # noqa: S606
        return "default editor"
    opener = "open" if sys.platform == "darwin" else "xdg-open"
    if shutil.which(opener):
        subprocess.Popen([opener, str(path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return "default editor"
    return "none (open the file yourself)"


def make_handler(folder: Path, token: str, editor_cmd, launch=True):
    folder = folder.resolve()

    class H(BaseHTTPRequestHandler):
        server_version = "CPQ360-companion/1.0"

        def log_message(self, *a):
            pass

        def _send(self, code, obj):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            origin = self.headers.get("Origin", "")
            if origin.startswith("chrome-extension://") or origin.startswith("extension://"):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Headers", "Content-Type, X-CPQ360-Token")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.end_headers()
            self.wfile.write(body)

        def _auth(self):
            if not secrets.compare_digest(self.headers.get("X-CPQ360-Token", ""), token):
                self._send(401, {"error": "wrong or missing token"})
                return False
            origin = self.headers.get("Origin")
            if origin and not (origin.startswith("chrome-extension://") or origin.startswith("extension://")):
                self._send(403, {"error": "only the browser extension may call the companion"})
                return False
            return True

        def _inside(self, p: str):
            try:
                rp = Path(p).resolve()
            except Exception:
                return None
            return rp if str(rp).startswith(str(folder) + os.sep) else None

        def do_OPTIONS(self):
            self._send(204, {})

        def do_GET(self):
            if not self._auth():
                return
            u = urllib.parse.urlparse(self.path)
            q = dict(urllib.parse.parse_qsl(u.query))
            if u.path == "/info":
                return self._send(200, {"folder": str(folder), "editor": " ".join(editor_cmd) if editor_cmd else "system default"})
            if u.path == "/file":
                p = self._inside(q.get("path", ""))
                if not p or not p.is_file():
                    return self._send(404, {"error": "file not found in the work folder"})
                mtime = str(p.stat().st_mtime_ns)
                if q.get("since") == mtime:
                    return self._send(200, {"changed": False, "mtime": mtime})
                return self._send(200, {"changed": True, "mtime": mtime, "text": p.read_text(encoding="utf-8", errors="replace")})
            self._send(404, {"error": "unknown path"})

        def do_POST(self):
            if not self._auth():
                return
            if urllib.parse.urlparse(self.path).path != "/open":
                return self._send(404, {"error": "unknown path"})
            n = int(self.headers.get("Content-Length") or 0)
            if n > MAX_TEXT:
                return self._send(413, {"error": "file too large"})
            try:
                b = json.loads(self.rfile.read(n).decode("utf-8") or "{}")
            except ValueError:
                return self._send(400, {"error": "invalid JSON"})
            text = b.get("text")
            if not isinstance(text, str):
                return self._send(400, {"error": "text is required"})
            d = folder / safe(b.get("site"), "local")
            d.mkdir(parents=True, exist_ok=True)
            p = d / (safe(b.get("name")) + EXT.get(b.get("kind"), ".txt"))
            with open(p, "w", encoding="utf-8", newline="") as f:
                f.write(text)
            used = open_file(p, editor_cmd) if launch else "not launched"
            self._send(200, {"path": str(p), "mtime": str(p.stat().st_mtime_ns), "editor": used})

    return H


def serve(folder: str, port: int = 8365, editor: str | None = None, token: str | None = None, launch: bool = True):
    f = Path(folder)
    f.mkdir(parents=True, exist_ok=True)
    token = token or secrets.token_urlsafe(18)
    editor_cmd = find_editor(editor)
    httpd = ThreadingHTTPServer(("127.0.0.1", port), make_handler(f, token, editor_cmd, launch))
    return httpd, token, editor_cmd
