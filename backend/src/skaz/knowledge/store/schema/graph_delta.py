"""Derived wiki graph. Queue invalidations in the same transaction as their index changes."""

from __future__ import annotations

import sqlite3

NAME = "graph_delta"
VERSION = 2


def _reclassify(connection: sqlite3.Connection) -> None:
    if not any(row[1] == "destination" for row in connection.execute("PRAGMA table_info(graph_refs)")):
        connection.execute("ALTER TABLE graph_refs ADD COLUMN destination TEXT")
    # Re-read blocks once: v1 discarded a text link when a navigation list came first.
    connection.execute("INSERT OR IGNORE INTO graph_dirty SELECT id FROM pages")


UPGRADES = {2: _reclassify}

# Keep the last indexed spelling of a destination until refresh. Page writes are commonly a
# DELETE followed by an INSERT. Cascading these rows would lose the old name on rename.
SQL = """
CREATE TABLE IF NOT EXISTS graph_dirty(page_id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS graph_names(
    page_id TEXT PRIMARY KEY, path TEXT NOT NULL, title_key TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS graph_name_path ON graph_names(path);
CREATE INDEX IF NOT EXISTS graph_name_title ON graph_names(title_key);

-- Include unresolved links. A new, renamed or deleted page can make a title ambiguous or unique.
CREATE TABLE IF NOT EXISTS graph_refs(
    source TEXT NOT NULL, target TEXT NOT NULL, title_key TEXT NOT NULL,
    kind TEXT NOT NULL, block_id TEXT NOT NULL, ordinal INTEGER NOT NULL, destination TEXT,
    PRIMARY KEY(source, target, kind)
);
CREATE INDEX IF NOT EXISTS graph_ref_path ON graph_refs(target, source);
CREATE INDEX IF NOT EXISTS graph_ref_title ON graph_refs(title_key, source);

-- Seed the first refresh of an existing profile, including obsolete edges from the old index.
INSERT OR IGNORE INTO graph_dirty SELECT id FROM pages;
INSERT OR IGNORE INTO graph_dirty SELECT src_id FROM edges WHERE src_kind='page';
"""

for _table, _key in (("pages", "id"), ("blocks", "page_id")):
    for _event, _rows in (("insert", ("new",)), ("delete", ("old",)), ("update", ("old", "new"))):
        _body = "".join(
            f"INSERT INTO graph_dirty VALUES ({row}.{_key}) ON CONFLICT DO NOTHING;\n" for row in _rows
        )
        SQL += f"""
CREATE TRIGGER IF NOT EXISTS graph_dirty_{_table}_{_event} AFTER {_event} ON {_table} BEGIN
    {_body}
END;
"""
