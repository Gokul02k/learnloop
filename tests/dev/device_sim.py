"""Test-only server that runs the front end the way the Android app does.

It serves static/ with a stand-in for the app's native bridge (window.LearnLoopNative), so
the on-device engine runs in a desktop browser. Network requests from the engine are relayed
through /dev/http. Never use this as the real app: /dev/http is an open relay on localhost.

    .venv/bin/python tests/dev/device_sim.py [port]
"""
import json
import mimetypes
import os
import sys
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

STATIC = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "static")
SHIM = """<script>
window.__exported = null;
window.__importText = null;
window.LearnLoopNative = {
  onmessage: null,
  postMessage(raw) {
    const req = JSON.parse(raw);
    const reply = (data) => this.onmessage({ data: JSON.stringify({ id: req.id, ...data }) });
    if (req.op === "http") {
      fetch("/dev/http", { method: "POST", body: raw }).then((r) => r.json()).then(reply, (e) => reply({ error: String(e) }));
    } else if (req.op === "export") { window.__exported = req; reply({ ok: true }); }
    else if (req.op === "import") { reply(window.__importText ? { text: window.__importText } : { cancelled: true }); }
    else if (req.op === "info") { reply({ version: "sim build", versionCode: 101, manifestUrl: location.origin + "/dev/version.json" }); }
    else if (req.op === "updateInstall") { window.__installs = (window.__installs || 0) + 1; reply(window.__installs === 1 ? { needsPermission: true } : { ok: true }); }
    else if (req.op === "reminderGet") { reply(window.__reminder || { enabled: false, hour: 19, minute: 0, allowed: true }); }
    else if (req.op === "reminderSet") { window.__reminder = { enabled: req.enabled, hour: req.hour, minute: req.minute, allowed: true }; reply({ ok: true }); }
    else if (req.op === "studySync") { window.__study = req; reply({ ok: true }); }
    else reply({ ok: true });
  },
};
</script>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, body, ctype):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        rel = self.path.split("?", 1)[0].lstrip("/") or "index.html"
        if rel == "dev/version.json":  # a published build newer than the simulated app (101)
            return self._send(200, b'{"versionCode": 107, "build": 7, "notes": "Reminders and updates"}', "application/json")
        full = os.path.realpath(os.path.join(STATIC, rel))
        if not full.startswith(os.path.realpath(STATIC) + os.sep) or not os.path.isfile(full):
            return self._send(404, b"not found", "text/plain")
        with open(full, "rb") as f:
            body = f.read()
        if rel == "index.html":
            body = body.replace(b"<!-- On-device engine", SHIM.encode() + b"\n<!-- On-device engine", 1)
        self._send(200, body, mimetypes.guess_type(full)[0] or "application/octet-stream")

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
        out = {}
        try:
            r = urllib.request.Request(req["url"], method=req["method"], headers=req.get("headers") or {},
                                       data=req["body"].encode() if req.get("body") else None)
            try:
                with urllib.request.urlopen(r, timeout=120) as res:
                    out = {"status": res.status, "body": res.read().decode("utf-8", "replace")}
            except urllib.error.HTTPError as e:
                out = {"status": e.code, "body": e.read().decode("utf-8", "replace")}
        except Exception as e:  # network failure
            out = {"error": f"Network error: {e}"}
        self._send(200, json.dumps(out).encode(), "application/json")


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8431
    print(f"Device simulation at http://localhost:{port}")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
