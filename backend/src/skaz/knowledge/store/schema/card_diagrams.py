"""Validated diagram text only. The page image and OCR are never duplicated here."""
NAME = "card_diagrams"
VERSION = 1

SQL = """
CREATE TABLE IF NOT EXISTS card_diagrams (
    material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
    figure_id TEXT NOT NULL, region INTEGER NOT NULL CHECK (region >= -1),
    digest TEXT NOT NULL, version INTEGER NOT NULL, checksum BLOB NOT NULL,
    mermaid TEXT NOT NULL, labels INTEGER NOT NULL CHECK (labels > 0),
    PRIMARY KEY(material_id, figure_id, region)
) WITHOUT ROWID;
"""
