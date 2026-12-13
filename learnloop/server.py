"""Local web server: JSON API plus the static front end. Listens on localhost only."""
from __future__ import annotations

import json
import mimetypes
import os
import re
import sys
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .db import DB
from .engine import Engine, UserError
from .llm import PRESETS

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATIC = os.path.join(ROOT, "static")
ALLOWED_HOSTS = ("localhost", "127.0.0.1")


def build_routes(e: Engine) -> list:
    """(method, path regex, handler(match, body) -> JSON-able)."""
    i = lambda m, n=1: int(m.group(n))
    return [
        ("GET", r"/api/state", lambda m, b: {**e.state(), "presets": PRESETS}),
        ("POST", r"/api/settings", lambda m, b: e.save_settings(b)),
        ("POST", r"/api/models", lambda m, b: {"models": e.list_models(b)}),
        ("POST", r"/api/placement", lambda m, b: e.placement(
            str(b.get("topic", "")), str(b.get("goal", "")), str(b.get("level", "beginner")))),
        ("POST", r"/api/paths", lambda m, b: e.create_path(
            str(b.get("topic", "")), str(b.get("goal", "")), str(b.get("level", "beginner")),
            b.get("placement_token"), b.get("answers"))),
        ("GET", r"/api/paths/(\d+)", lambda m, b: e.path_view(i(m))),
        ("DELETE", r"/api/paths/(\d+)", lambda m, b: e.delete_path(i(m)) or {"ok": True}),
        ("POST", r"/api/paths/(\d+)/lessons", lambda m, b: e.add_lesson(
            i(m), str(b.get("title", "")), int(b["after"]) if b.get("after") else None)),
        ("GET", r"/api/lessons/(\d+)", lambda m, b: e.lesson_view(i(m))),
        ("DELETE", r"/api/lessons/(\d+)", lambda m, b: e.remove_lesson(i(m))),
        ("POST", r"/api/lessons/(\d+)/skip", lambda m, b: e.skip_lesson(i(m))),
        ("POST", r"/api/lessons/(\d+)/restore", lambda m, b: e.restore_lesson(i(m))),
        ("POST", r"/api/lessons/(\d+)/move", lambda m, b: e.move_lesson(i(m), str(b.get("direction", "")))),
        ("POST", r"/api/lessons/(\d+)/catchup", lambda m, b: e.add_catchup(i(m))),
        ("POST", r"/api/lessons/(\d+)/tutor", lambda m, b: e.tutor_ask(i(m), str(b.get("message", "")))),
        ("DELETE", r"/api/lessons/(\d+)/tutor", lambda m, b: e.tutor_clear(i(m))),
        ("POST", r"/api/lessons/(\d+)/prepare", lambda m, b: e.prepare_lesson(i(m))),
        ("POST", r"/api/lessons/(\d+)/swap", lambda m, b: e.swap_video(i(m))),
        ("POST", r"/api/lessons/(\d+)/video", lambda m, b: e.set_video(i(m), str(b.get("url", "")))),
        ("POST", r"/api/lessons/(\d+)/requiz", lambda m, b: e.new_quiz(i(m))),
        ("GET", r"/api/lessons/(\d+)/quiz", lambda m, b: {"questions": e.quiz_view(i(m))}),
        ("POST", r"/api/lessons/(\d+)/submit", lambda m, b: e.submit_quiz(i(m), b.get("answers") or {})),
        ("POST", r"/api/check", lambda m, b: e.check(int(b.get("question_id", 0)), b.get("answer"))),
        ("GET", r"/api/review", lambda m, b: {"cards": e.review_queue()}),
        ("POST", r"/api/review/(\d+)", lambda m, b: e.review_answer(i(m), b.get("answer"))),
    ]


def make_handler(engine: Engine):
    routes = [(method, re.compile(pattern + r"/?$"), fn) for method, pattern, fn in build_routes(engine)]

    class Handler(BaseHTTPRequestHandler):
        server_version = "LearnLoop"

        def log_message(self, fmt, *args):  # keep the terminal quiet
            pass

        def _send(self, status: int, body: bytes, ctype: str) -> None:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status: int, data) -> None:
            self._send(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8")

        def _host_ok(self) -> bool:
            # Refuse requests addressed to another name (DNS rebinding from a web page).
            host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
            return host in ALLOWED_HOSTS

        def _api(self, method: str) -> None:
            path = self.path.split("?", 1)[0]
            body = {}
            if method in ("POST", "DELETE"):
                # Requiring JSON blocks cross-site form posts from other pages.
                if method == "POST" and "application/json" not in (self.headers.get("Content-Type") or ""):
                    return self._json(415, {"error": "Send JSON."})
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                try:
                    body = json.loads(raw) if raw else {}
                except json.JSONDecodeError:
                    return self._json(400, {"error": "Invalid JSON."})
                if not isinstance(body, dict):
                    return self._json(400, {"error": "Send a JSON object."})
            for m_method, pattern, fn in routes:
                match = pattern.fullmatch(path)
                if match and m_method == method:
                    try:
                        return self._json(200, fn(match, body))
                    except UserError as e:
                        return self._json(400, {"error": str(e)})
                    except Exception as e:  # show the cause instead of a blank failure
                        traceback.print_exc()
                        return self._json(500, {"error": f"Unexpected error: {type(e).__name__}: {e}"})
            self._json(404, {"error": "Not found."})

        def _static(self) -> None:
            rel = self.path.split("?", 1)[0].lstrip("/") or "index.html"
            full = os.path.realpath(os.path.join(STATIC, rel))
            if not full.startswith(os.path.realpath(STATIC) + os.sep) or not os.path.isfile(full):
                full = os.path.join(STATIC, "index.html")
            with open(full, "rb") as f:
                self._send(200, f.read(), mimetypes.guess_type(full)[0] or "application/octet-stream")

        def do_GET(self):
            if not self._host_ok():
                return self._json(403, {"error": "Forbidden host."})
            self._api("GET") if self.path.startswith("/api/") else self._static()

        def do_POST(self):
            if not self._host_ok():
                return self._json(403, {"error": "Forbidden host."})
            self._api("POST")

        def do_DELETE(self):
            if not self._host_ok():
                return self._json(403, {"error": "Forbidden host."})
            self._api("DELETE")

    return Handler


def main() -> None:
    port = int(os.environ.get("LEARNLOOP_PORT", "8420"))
    db_path = os.environ.get("LEARNLOOP_DB", os.path.join(ROOT, "data", "learnloop.db"))
    engine = Engine(DB(db_path))
    server = ThreadingHTTPServer(("127.0.0.1", port), make_handler(engine))
    print(f"LearnLoop is running at http://localhost:{port}  (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
