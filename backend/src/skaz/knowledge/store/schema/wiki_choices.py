"""Decisions belong to the library, even when its index is rebuilt or its folder moves."""

NAME = "wiki_choices"
VERSION = 1
SQL = """
CREATE TABLE IF NOT EXISTS wiki_deleted (
    undo_id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    title TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    snapshot BLOB NOT NULL,
    merged_into TEXT
);
CREATE INDEX IF NOT EXISTS wiki_deleted_age ON wiki_deleted(deleted_at);
CREATE INDEX IF NOT EXISTS wiki_deleted_page ON wiki_deleted(page_id);
-- No foreign key to the snapshot. A decision outlives both the copy and a rebuild of pages.
CREATE TABLE IF NOT EXISTS wiki_suppressed (
    library_id TEXT NOT NULL,
    material_id TEXT NOT NULL,
    name TEXT NOT NULL,
    undo_id TEXT NOT NULL,
    -- Another page already had this name at the deletion, so its presence says nothing new.
    shared INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(library_id,material_id,name,undo_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS wiki_suppressed_name ON wiki_suppressed(library_id,name);
CREATE INDEX IF NOT EXISTS wiki_suppressed_undo ON wiki_suppressed(undo_id);
CREATE TABLE IF NOT EXISTS wiki_omitted (
    library_id TEXT NOT NULL,
    material_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    PRIMARY KEY(library_id,material_id,page_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS wiki_kept (
    library_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    PRIMARY KEY(library_id,page_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS wiki_merged_names (
    library_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    name TEXT NOT NULL,
    undo_id TEXT NOT NULL,
    PRIMARY KEY(library_id,name,page_id,undo_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS wiki_merged_page ON wiki_merged_names(library_id,page_id);
CREATE INDEX IF NOT EXISTS wiki_merged_undo ON wiki_merged_names(undo_id);
"""
