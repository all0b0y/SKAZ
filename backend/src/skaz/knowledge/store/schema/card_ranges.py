"""Seek table for SKAZ's portable document cards. No duplicate text or image data."""
NAME = 'card_ranges'
VERSION = 2

_LAYOUTS = """
CREATE TABLE IF NOT EXISTS card_layouts (
    material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
    page INTEGER NOT NULL, digest TEXT NOT NULL, version INTEGER NOT NULL,
    regions BLOB NOT NULL, PRIMARY KEY(material_id, page)
) WITHOUT ROWID;
"""
UPGRADES = {2: _LAYOUTS}
SQL = """
CREATE TABLE IF NOT EXISTS card_heads (
    material_id TEXT PRIMARY KEY REFERENCES materials(id) ON DELETE CASCADE,
    digest TEXT NOT NULL, stamp TEXT NOT NULL, pages INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS card_ranges (
    material_id TEXT NOT NULL REFERENCES card_heads(material_id) ON DELETE CASCADE,
    key TEXT NOT NULL, offset INTEGER NOT NULL, size INTEGER NOT NULL, hash BLOB NOT NULL,
    PRIMARY KEY(material_id, key)
) WITHOUT ROWID;
""" + _LAYOUTS
