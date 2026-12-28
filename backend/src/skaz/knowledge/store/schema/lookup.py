"""Rebuildable name and import indexes, maintained with the parent row in indexer.py."""
from __future__ import annotations

import json
import sqlite3

from ...index.keys import doi_of, search_key, url_key

NAME = "lookup"
VERSION = 2

# A saved answer on an existing page is found by its stable block id, including after a rescan.
_SAVED = """
CREATE INDEX IF NOT EXISTS saved_answer_blocks ON blocks(block_id, page_id)
    WHERE block_id GLOB 'c-saved-*';
"""
UPGRADES = {2: _SAVED}

# A stable INTEGER PRIMARY KEY keeps FTS rowids valid across VACUUM. Parent deletion
# (including folder cascades) removes the lookup data even for non-indexer callers.
SQL = """
BEGIN;
CREATE TABLE search_labels (
    id INTEGER PRIMARY KEY,
    page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
    material_id TEXT REFERENCES materials(id) ON DELETE CASCADE,
    alias TEXT,
    folded TEXT NOT NULL,
    CHECK ((page_id IS NULL) != (material_id IS NULL))
);
CREATE INDEX labels_page ON search_labels(page_id) WHERE page_id IS NOT NULL;
CREATE INDEX labels_material ON search_labels(material_id) WHERE material_id IS NOT NULL;
CREATE VIRTUAL TABLE label_fts USING fts5(
    folded, content='search_labels', content_rowid='id',
    tokenize='trigram case_sensitive 1', detail=none, columnsize=0
);
CREATE TRIGGER label_insert AFTER INSERT ON search_labels BEGIN
    INSERT INTO label_fts(rowid,folded) VALUES(new.id,new.folded);
END;
CREATE TRIGGER label_delete AFTER DELETE ON search_labels BEGIN
    INSERT INTO label_fts(label_fts,rowid,folded) VALUES('delete',old.id,old.folded);
END;
CREATE TABLE material_keys (
    material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(material_id,kind,value)
) WITHOUT ROWID;
CREATE INDEX material_key_lookup ON material_keys(kind,value,material_id);
CREATE INDEX material_digest ON materials(json_extract(origin,'$.sha256')) WHERE json_valid(origin);
CREATE INDEX legacy_originals ON materials(created_at DESC, title COLLATE NOCASE)
    WHERE json_valid(origin) AND json_extract(origin,'$.sha256') IS NULL
      AND json_extract(origin,'$.type') IN ('file','url')
      AND kind NOT IN ('recording','audio','video','video_link');
""" + _SAVED


def put_material(conn: sqlite3.Connection, mid: str, title: str, origin: str | None) -> None:
    conn.execute("DELETE FROM search_labels WHERE material_id=?", (mid,))
    conn.execute("DELETE FROM material_keys WHERE material_id=?", (mid,))
    conn.execute("INSERT INTO search_labels(material_id,folded) VALUES(?,?)", (mid, search_key(title)))
    if not origin:
        return
    try:
        meta = json.loads(origin)
    except json.JSONDecodeError:
        return
    if not isinstance(meta, dict):
        return
    for url in (meta.get("url"), meta.get("final_url")):
        if not isinstance(url, str) or not url:
            continue
        for kind, value in (("url", url_key(url)), ("doi", doi_of(url))):
            if value:
                conn.execute("INSERT OR IGNORE INTO material_keys VALUES(?,?,?)", (mid, kind, value))


def put_page(conn: sqlite3.Connection, pid: str, title: str) -> None:
    # _put_page replaces the parent, so the previous labels already left by cascade.
    conn.execute("INSERT INTO search_labels(page_id,folded) VALUES(?,?)", (pid, search_key(title)))
    conn.execute(
        "INSERT INTO search_labels(page_id,alias,folded) "
        "SELECT page_id,alias,replace(alias_key,'ё','е') FROM aliases WHERE page_id=?", (pid,)
    )


def backfill(conn: sqlite3.Connection) -> None:
    """Run once in the same transaction as installation and schema_versions."""
    for mid, title, origin in conn.execute("SELECT id,title,origin FROM materials"):
        put_material(conn, mid, title, origin)
    for pid, title in conn.execute("SELECT id,title FROM pages"):
        put_page(conn, pid, title)
