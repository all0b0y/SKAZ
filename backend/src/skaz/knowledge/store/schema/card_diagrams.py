"""Validated diagram text only. The page image and OCR are never duplicated here."""
NAME = "card_diagrams"
VERSION = 2

SQL = """
CREATE TABLE IF NOT EXISTS card_diagrams (
    material_id TEXT NOT NULL,
    figure_id TEXT NOT NULL, region INTEGER NOT NULL CHECK (region >= -1),
    digest TEXT NOT NULL, version INTEGER NOT NULL, checksum BLOB NOT NULL,
    mermaid TEXT NOT NULL, labels INTEGER NOT NULL CHECK (labels > 0),
    PRIMARY KEY(material_id, figure_id, region)
) WITHOUT ROWID;
"""

# The material index is rebuilt from disk. A verified redraw cannot be rebuilt from those files.
# If startup stops after the swap but before recording v2, the same transaction can run again.
UPGRADES = {2: """
BEGIN;
ALTER TABLE card_diagrams RENAME TO card_diagrams_v1;
""" + SQL + """
INSERT INTO card_diagrams (material_id, figure_id, region, digest, version, checksum, mermaid, labels)
    SELECT material_id, figure_id, region, digest, version, checksum, mermaid, labels FROM card_diagrams_v1;
DROP TABLE card_diagrams_v1;
COMMIT;
"""}
