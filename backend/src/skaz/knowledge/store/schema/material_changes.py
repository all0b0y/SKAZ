"""Recovery records live outside the rebuildable library index."""
import sqlite3

NAME = "material_changes"
VERSION = 3

_REVIEW = """
CREATE TABLE IF NOT EXISTS publication_local_review (
    id TEXT PRIMARY KEY
) WITHOUT ROWID;
-- Old estimates may have been formed from unrelated numbers. Recheck locally,
-- once, in the background scan. Never depend on a network opt-in for this.
INSERT OR IGNORE INTO publication_local_review SELECT id FROM materials;
"""

def _detach_review(connection: sqlite3.Connection) -> None:
    # A rebuild empties materials before it repopulates it. v2 could silently
    # discard pending reviews, so requeue current IDs once. User dates win.
    if connection.execute("PRAGMA foreign_key_list(publication_local_review)").fetchone():
        connection.executescript("""
            BEGIN;
            ALTER TABLE publication_local_review RENAME TO publication_review_v2;
        """ + _REVIEW + """
            INSERT OR IGNORE INTO publication_local_review SELECT id FROM publication_review_v2;
            DROP TABLE publication_review_v2;
            COMMIT;
        """)
    else:
        connection.executescript(_REVIEW)


UPGRADES = {2: _REVIEW, 3: _detach_review}

SQL = _REVIEW + """
CREATE TABLE IF NOT EXISTS material_changes (
    library_id TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
    committed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(library_id, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS material_relinks (
    library_id TEXT NOT NULL, material_id TEXT NOT NULL, page_id TEXT NOT NULL,
    old_target TEXT NOT NULL, folder_changed INTEGER NOT NULL,
    PRIMARY KEY(library_id, material_id, page_id, old_target)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS paper_position (
    library_id TEXT NOT NULL, material_id TEXT NOT NULL,
    percent INTEGER NOT NULL CHECK(percent BETWEEN 0 AND 100),
    PRIMARY KEY(library_id, material_id)
) WITHOUT ROWID;
"""
