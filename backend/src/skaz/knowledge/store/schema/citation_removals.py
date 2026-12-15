"""Dates for old chat citations. No deleted text, origin or title is retained."""

NAME = "citation_removals"
VERSION = 1
SQL = """
CREATE TABLE IF NOT EXISTS citation_removals (
    library_id TEXT NOT NULL,
    material_id TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    PRIMARY KEY (library_id, material_id)
);
"""
