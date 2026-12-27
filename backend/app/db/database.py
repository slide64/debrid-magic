from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from app.core.config import settings


@contextmanager
def connect() -> Iterator[sqlite3.Connection]:
    Path(settings.database_path).parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(settings.database_path, timeout=10)
    connection.row_factory = sqlite3.Row
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def init_database() -> None:
    with connect() as connection:
        try:
            connection.execute("PRAGMA journal_mode=WAL")
        except sqlite3.DatabaseError:
            # Keep the existing journal mode on filesystems that do not support WAL.
            pass
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY, value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS download_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                filename TEXT NOT NULL, destination TEXT NOT NULL,
                aria_gid TEXT, created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS storage_favorites (
                path TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS storage_locations (
                id TEXT PRIMARY KEY, label TEXT NOT NULL, kind TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT '', path TEXT NOT NULL DEFAULT '',
                server TEXT NOT NULL DEFAULT '', share TEXT NOT NULL DEFAULT ''
            );
            INSERT OR IGNORE INTO storage_locations(id,label,kind)
                VALUES ('default','Stockage local','local');
            CREATE TABLE IF NOT EXISTS recent_destinations (
                path TEXT PRIMARY KEY, last_used INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS download_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL, source_link TEXT NOT NULL, filename TEXT NOT NULL,
                destination TEXT NOT NULL, relative_dir TEXT NOT NULL DEFAULT '',
                state TEXT NOT NULL DEFAULT 'pending', error TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS download_queue_state ON download_queue(state, id);
            """
        )
        # An interrupted handoff may already exist in aria2; never retry implicitly.
        connection.execute(
            "UPDATE download_queue SET state='error', error=? WHERE state='processing'",
            ("Préparation interrompue par un redémarrage. Vérifie aria2 avant de relancer.",),
        )
