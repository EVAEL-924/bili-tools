"""Shared video references only. Playback progress stays in each browser."""
from __future__ import annotations

import json
import math
import re
import sqlite3
import time
from pathlib import Path
from uuid import uuid4

from server.media import cover_url, describe_url


def normalize_entry(raw: dict) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("无效的视频记录")
    route = describe_url(raw.get("targetUrl"))
    if not route or route["pageKind"] != "video":
        raise ValueError("请添加 B 站视频或番剧")
    media_id = route["mediaId"]
    key = str(raw.get("libraryKey", ""))
    if route["libraryKey"].startswith("list:") or not re.fullmatch(r"(?:ugc|season):[0-9]+", key):
        key = route["libraryKey"]
    members = raw.get("mediaIds", [])
    if not isinstance(members, list):
        members = []
    members = list(dict.fromkeys([media_id, *[
        item for item in members[:3000]
        if isinstance(item, str) and re.fullmatch(r"BV\w+|av\d+|ep\d+|ss\d+", item)
    ]]))[:3000]
    try:
        duration = float(raw.get("duration", 0))
    except (ValueError, TypeError):
        duration = 0
    return {
        "libraryKey": key,
        "title": str(raw.get("title") or "Bilibili 视频")[:200],
        "videoTitle": str(raw.get("videoTitle") or "")[:200],
        "coverUrl": cover_url(raw.get("coverUrl")),
        "episodeTitle": str(raw.get("episodeTitle") or "")[:120],
        "mediaIds": members,
        "mediaId": media_id,
        "mediaType": route["mediaType"],
        "part": route["part"],
        "targetUrl": route["targetUrl"],
        "duration": max(0, duration) if math.isfinite(duration) else 0,
    }


class SharedLibrary:
    def __init__(self, path: str | Path):
        self.path = Path(path)

    def _connect(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path)
        db.execute("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, library_key TEXT UNIQUE, data TEXT NOT NULL, added_at REAL NOT NULL)")
        db.execute("CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL)")
        db.execute("INSERT OR IGNORE INTO metadata VALUES (1, 0)")
        db.commit()
        return db

    def snapshot(self) -> dict:
        db = self._connect()
        try:
            # Read the revision and entries from the same database snapshot.
            db.execute("BEGIN")
            revision = db.execute("SELECT revision FROM metadata WHERE id = 1").fetchone()[0]
            entries = [json.loads(row[0]) for row in db.execute("SELECT data FROM items ORDER BY added_at DESC, id")]
            return {"type": "shared_library", "revision": revision, "entries": entries}
        finally:
            db.close()

    def add(self, raw: dict) -> str:
        entry = normalize_entry(raw)
        db = self._connect()
        try:
            with db:
                db.execute("BEGIN IMMEDIATE")
                previous = db.execute("SELECT id, data FROM items WHERE library_key = ?", (entry["libraryKey"],)).fetchone()
                if not previous and not entry["libraryKey"].startswith("list:"):
                    # A known collection member must not create a second row.
                    previous = next((row for row in db.execute("SELECT id, data FROM items")
                                     if not json.loads(row[1])["libraryKey"].startswith("list:")
                                     and entry["mediaId"] in json.loads(row[1])["mediaIds"]), None)
                if previous:
                    return previous[0]
                if db.execute("SELECT COUNT(*) FROM items").fetchone()[0] >= 500:
                    raise ValueError("共享列表已满，请先移除部分视频")
                entry["id"] = uuid4().hex
                entry["addedAt"] = int(time.time() * 1000)
                db.execute("INSERT INTO items VALUES (?, ?, ?, ?)",
                           (entry["id"], entry["libraryKey"], json.dumps(entry, ensure_ascii=False, allow_nan=False), time.time()))
                db.execute("UPDATE metadata SET revision = revision + 1 WHERE id = 1")
                return entry["id"]
        finally:
            db.close()

    def remove(self, entry_id: str) -> None:
        if not isinstance(entry_id, str) or not re.fullmatch(r"[0-9a-f]{32}", entry_id):
            raise ValueError("无效的视频记录")
        db = self._connect()
        try:
            with db:
                removed = db.execute("DELETE FROM items WHERE id = ?", (entry_id,)).rowcount
                if removed:
                    db.execute("UPDATE metadata SET revision = revision + 1 WHERE id = 1")
        finally:
            db.close()
