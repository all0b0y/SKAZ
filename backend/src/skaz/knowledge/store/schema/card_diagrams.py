"""Validated diagram text only. The page image and OCR are never duplicated here."""
import sqlite3

NAME = "card_diagrams"
VERSION = 3

_LEGACY = """
CREATE TABLE IF NOT EXISTS card_diagrams (
    material_id TEXT NOT NULL,
    figure_id TEXT NOT NULL, region INTEGER NOT NULL CHECK (region >= -1),
    digest TEXT NOT NULL, version INTEGER NOT NULL, checksum BLOB NOT NULL,
    mermaid TEXT NOT NULL, labels INTEGER NOT NULL CHECK (labels > 0),
    PRIMARY KEY(material_id, figure_id, region)
) WITHOUT ROWID;
"""

# The material index is rebuilt from disk. A verified redraw cannot be rebuilt from those files.
# Both v1 and v2 have the same eight columns. Upgrade them in one transaction.
_MIGRATE = """
BEGIN;
ALTER TABLE card_diagrams RENAME TO card_diagrams_v1;
""" + _LEGACY + """
INSERT INTO card_diagrams (material_id, figure_id, region, digest, version, checksum, mermaid, labels)
    SELECT material_id, figure_id, region, digest, version, checksum, mermaid, labels FROM card_diagrams_v1;
DROP TABLE card_diagrams_v1;
COMMIT;
"""

SQL = _LEGACY.replace(
    "PRIMARY KEY(material_id, figure_id, region)",
    "variant TEXT NOT NULL DEFAULT '', metadata TEXT NOT NULL DEFAULT '', "
    "PRIMARY KEY(material_id, figure_id, region, variant)",
)


def _variants(connection: sqlite3.Connection) -> None:
    if any(row[1] == "variant" for row in connection.execute("PRAGMA table_info(card_diagrams)")):
        return
    connection.executescript(_MIGRATE.replace(_LEGACY, SQL))


# Replaying either step after a successful swap must not collapse distinct variants.
UPGRADES = {2: _variants, 3: _variants}
