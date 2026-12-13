"""SQLite storage. One short-lived connection per operation keeps threading simple."""
from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS paths (
  id INTEGER PRIMARY KEY, topic TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL DEFAULT 'beginner', status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY, path_id INTEGER NOT NULL REFERENCES paths(id) ON DELETE CASCADE,
  position INTEGER NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL DEFAULT '',
  search_query TEXT NOT NULL DEFAULT '', concepts TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'locked',
  video_id TEXT, video_title TEXT, channel TEXT, duration_s INTEGER, pick_reason TEXT,
  transcript TEXT, summary TEXT, key_points TEXT NOT NULL DEFAULT '[]',
  tried_videos TEXT NOT NULL DEFAULT '[]', best_pct INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY, lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  type TEXT NOT NULL, payload TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY, lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  correct INTEGER NOT NULL, total INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY,
  question_id INTEGER NOT NULL UNIQUE REFERENCES questions(id) ON DELETE CASCADE,
  ease REAL NOT NULL DEFAULT 2.5, interval INTEGER NOT NULL DEFAULT 0,
  reps INTEGER NOT NULL DEFAULT 0, due TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activity (day TEXT PRIMARY KEY, xp INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS tutor_messages (
  id INTEGER PRIMARY KEY, lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  role TEXT NOT NULL, content TEXT NOT NULL
);
"""
# Columns added after the first release: (table, column, definition).
ADDED_COLUMNS = [
    ("lessons", "note", "TEXT"),
    ("lessons", "origin", "TEXT NOT NULL DEFAULT 'plan'"),  # plan | user | catchup
    ("attempts", "missed", "TEXT NOT NULL DEFAULT '[]'"),
]


class DB:
    def __init__(self, path: str):
        self.path = path
        if path != ":memory:":
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self._memory = sqlite3.connect(path, check_same_thread=False) if path == ":memory:" else None
        with self.tx() as c:
            c.executescript(SCHEMA)
            for table, column, definition in ADDED_COLUMNS:
                have = {r["name"] for r in c.execute(f"PRAGMA table_info({table})")}
                if column not in have:
                    c.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
        if path != ":memory:":
            os.chmod(path, 0o600)  # the file holds API keys

    @contextmanager
    def tx(self):
        conn = self._memory or sqlite3.connect(self.path, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            if not self._memory:
                conn.close()

    def all(self, sql: str, args=()) -> list[dict]:
        with self.tx() as c:
            return [dict(r) for r in c.execute(sql, args).fetchall()]

    def one(self, sql: str, args=()) -> dict | None:
        rows = self.all(sql, args)
        return rows[0] if rows else None

    def run(self, sql: str, args=()) -> int:
        with self.tx() as c:
            return c.execute(sql, args).lastrowid

    def get_setting(self, key: str, default: str = "") -> str:
        row = self.one("SELECT value FROM settings WHERE key=?", (key,))
        return row["value"] if row else default

    def set_setting(self, key: str, value: str) -> None:
        self.run("INSERT INTO settings(key,value) VALUES(?,?) "
                 "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))
