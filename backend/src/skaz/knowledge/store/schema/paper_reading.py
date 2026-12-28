"""Furthest reading position, scoped like material_activity and preserved across index rebuilds."""

NAME = "paper_reading"
VERSION = 1

SQL = """
CREATE TABLE IF NOT EXISTS paper_reading (
    library_id TEXT NOT NULL,
    material_id TEXT NOT NULL,
    percent INTEGER NOT NULL CHECK(percent BETWEEN 0 AND 100),
    PRIMARY KEY (library_id, material_id)
) WITHOUT ROWID;
"""
