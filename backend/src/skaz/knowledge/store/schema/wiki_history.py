"""Page history survives rebuilds of the pages index."""
from __future__ import annotations

import sqlite3

NAME = "wiki_history"
VERSION = 2
SQL = """
CREATE TABLE IF NOT EXISTS wiki_history (
    page_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    at TEXT NOT NULL,
    author TEXT NOT NULL CHECK(author IN ('user','agent')),
    summary TEXT NOT NULL,
    added TEXT NOT NULL,
    removed TEXT NOT NULL,
    sha TEXT NOT NULL,
    snapshot BLOB NOT NULL,
    -- Ids of the materials the change came from, JSON; empty for the user's edits and older versions.
    materials TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY(page_id,version)
) WITHOUT ROWID;
"""


def _add_materials(connection: sqlite3.Connection) -> None:
    """A start cut short after the column and before the version row runs this again."""
    if "materials" not in {row[1] for row in connection.execute("PRAGMA table_info(wiki_history)")}:
        connection.execute("ALTER TABLE wiki_history ADD COLUMN materials TEXT NOT NULL DEFAULT '[]'")


UPGRADES = {2: _add_materials}
