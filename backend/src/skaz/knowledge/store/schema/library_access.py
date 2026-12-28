"""Small access indexes for a ready library; fragments own the text shared with FTS5."""
from __future__ import annotations

NAME = 'library_access'
VERSION = 5

_SECTION_INDEXES = """
CREATE INDEX IF NOT EXISTS wiki_section_title ON pages(kind,title COLLATE NOCASE,id);
CREATE INDEX IF NOT EXISTS chat_catalog_order ON chat_threads(updated_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS chat_pinned_order ON chat_threads(pinned,updated_at DESC,id DESC);
"""
_FOLDER_ORDER = """
CREATE INDEX IF NOT EXISTS folder_directory_order ON folders(
 CASE WHEN id='fld-inbox' THEN 0 WHEN id='fld-explore' THEN 1 WHEN system THEN 2 ELSE 3 END,
  name COLLATE NOCASE,id);
"""
_DATE_QUEUE = """
CREATE TABLE IF NOT EXISTS publication_pending(
 id TEXT PRIMARY KEY REFERENCES materials(id) ON DELETE CASCADE, token TEXT NOT NULL
) WITHOUT ROWID;
-- Seed IDs only. A prior date, if available, is reused at preparation time.
INSERT OR IGNORE INTO publication_pending SELECT m.id,hex(randomblob(16)) FROM materials m;
CREATE TRIGGER IF NOT EXISTS publication_new AFTER INSERT ON materials BEGIN
 INSERT OR REPLACE INTO publication_pending VALUES(new.id,hex(randomblob(16))); END;
CREATE TRIGGER IF NOT EXISTS publication_changed AFTER UPDATE OF stamp ON material_access
 WHEN old.stamp IS NOT NULL AND old.stamp IS NOT new.stamp BEGIN
 DELETE FROM material_publications WHERE material_id=new.id;
 INSERT OR REPLACE INTO publication_pending VALUES(new.id,hex(randomblob(16))); END;
CREATE TRIGGER IF NOT EXISTS publication_gone AFTER DELETE ON materials BEGIN
 DELETE FROM material_publications WHERE material_id=old.id; END;
"""
_DATE_EDITS = """
-- The material index can be rebuilt from scratch or switched to another library.
-- Only explicit user choices survive this, keyed by the library they belong to.
CREATE TABLE IF NOT EXISTS publication_overrides(
 library_id TEXT NOT NULL, material_id TEXT NOT NULL, year INTEGER, month INTEGER,
 publication_date TEXT, precision TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(library_id, material_id)
) WITHOUT ROWID;
DROP TRIGGER IF EXISTS publication_new;
DROP TRIGGER IF EXISTS publication_changed;
DROP TRIGGER IF EXISTS publication_gone;
CREATE TRIGGER publication_new AFTER INSERT ON materials BEGIN
 INSERT OR REPLACE INTO material_publications
   (material_id,year,month,publication_date,precision,origin,updated_at,checked_at)
 SELECT p.material_id,p.year,p.month,p.publication_date,p.precision,'user',p.updated_at,p.updated_at
 FROM publication_overrides p JOIN library_state s ON p.library_id=s.library_id
 WHERE p.material_id=new.id;
 INSERT OR REPLACE INTO publication_pending VALUES(new.id,hex(randomblob(16)));
END;
CREATE TRIGGER publication_changed AFTER UPDATE OF stamp ON material_access
 WHEN old.stamp IS NOT NULL AND old.stamp IS NOT new.stamp BEGIN
 DELETE FROM material_publications WHERE material_id=new.id AND origin<>'user';
 INSERT OR REPLACE INTO publication_pending VALUES(new.id,hex(randomblob(16)));
END;
CREATE TRIGGER publication_gone AFTER DELETE ON materials BEGIN
 DELETE FROM material_publications WHERE material_id=old.id;
END;
-- Previously completed unknowns can be retried after the cooldown.
INSERT OR IGNORE INTO publication_pending SELECT id,hex(randomblob(16)) FROM materials;
"""
UPGRADES = {2: _SECTION_INDEXES, 3: _FOLDER_ORDER, 4: _DATE_QUEUE, 5: _DATE_EDITS}

# One transaction: an interrupted upgrade leaves either the v5 FTS table or the complete new one.
# Keep the indexed source row IDs intact. No original file, citation, chat or wiki is rewritten.
SQL = (
    """
BEGIN;
CREATE INDEX IF NOT EXISTS material_chronology ON materials(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS material_folder_chronology ON materials(folder_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS material_title_order ON materials(title COLLATE NOCASE, id);
CREATE INDEX IF NOT EXISTS execution_material ON wiki_execution(json_extract(data,'$.material_id'));
CREATE INDEX IF NOT EXISTS job_material_state ON jobs(target_id,kind,created_at DESC);
CREATE INDEX IF NOT EXISTS fragment_order ON fragments(material_id, ordinal);
CREATE INDEX IF NOT EXISTS fragment_clock ON fragments(material_id, start_ms) WHERE start_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS fragment_pages ON fragments(material_id, page, seg) WHERE page IS NOT NULL;
CREATE INDEX IF NOT EXISTS sources_by_material ON page_sources(material_id,page_id);
CREATE TABLE IF NOT EXISTS material_access(
    id TEXT PRIMARY KEY REFERENCES materials(id) ON DELETE CASCADE,
    n INTEGER NOT NULL DEFAULT 0, span_ms INTEGER NOT NULL DEFAULT 0,
    stamp TEXT, source_revision TEXT
) WITHOUT ROWID;
INSERT OR IGNORE INTO material_access(id,n,span_ms)
 SELECT m.id,count(f.seg),coalesce(max(coalesce(f.end_ms,f.start_ms)-f.start_ms),0)
 FROM materials m LEFT JOIN fragments f ON f.material_id=m.id GROUP BY m.id;
CREATE TABLE IF NOT EXISTS folder_access(
    id TEXT PRIMARY KEY REFERENCES folders(id) ON DELETE CASCADE, n INTEGER NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO folder_access SELECT f.id,count(m.id) FROM folders f
 LEFT JOIN materials m ON m.folder_id=f.id GROUP BY f.id;
CREATE TRIGGER IF NOT EXISTS folder_access_new AFTER INSERT ON folders BEGIN
 INSERT INTO folder_access VALUES(new.id,0); END;
CREATE TRIGGER IF NOT EXISTS material_access_new AFTER INSERT ON materials BEGIN
 INSERT INTO material_access(id) VALUES(new.id);
 UPDATE folder_access SET n=n+1 WHERE id=new.folder_id; END;
CREATE TRIGGER IF NOT EXISTS material_access_gone AFTER DELETE ON materials BEGIN
 UPDATE folder_access SET n=n-1 WHERE id=old.folder_id; END;
CREATE TRIGGER IF NOT EXISTS material_access_move AFTER UPDATE OF folder_id ON materials
 WHEN new.folder_id != old.folder_id BEGIN
 UPDATE folder_access SET n=n-1 WHERE id=old.folder_id;
 UPDATE folder_access SET n=n+1 WHERE id=new.folder_id; END;
CREATE TRIGGER IF NOT EXISTS access_append AFTER INSERT ON fragments BEGIN
 UPDATE material_access SET n=n+1,span_ms=max(span_ms,coalesce(new.end_ms-new.start_ms,0))
  WHERE id=new.material_id;
END;
CREATE TRIGGER IF NOT EXISTS access_drop AFTER DELETE ON fragments BEGIN
 UPDATE material_access SET n=n-1 WHERE id=old.material_id;
END;
DROP TRIGGER IF EXISTS fragments_fts_forget;
DROP TABLE fragments_fts;
CREATE VIRTUAL TABLE fragments_fts USING fts5(text,material_id UNINDEXED,seg UNINDEXED,
 content='fragments',tokenize='unicode61 remove_diacritics 2');
INSERT INTO fragments_fts(fragments_fts) VALUES('rebuild');
CREATE TRIGGER fragments_fts_forget AFTER DELETE ON fragments BEGIN
 INSERT INTO fragments_fts(fragments_fts,rowid,text,material_id,seg)
 VALUES('delete',old.rowid,old.text,old.material_id,old.seg);
END;
INSERT OR REPLACE INTO schema_versions(name,version) VALUES('library_access',1);
COMMIT;
"""
    + _SECTION_INDEXES
    + _FOLDER_ORDER
    + _DATE_QUEUE
    + _DATE_EDITS
)
