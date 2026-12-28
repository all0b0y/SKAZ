"""Fold Cyrillic ё only in FTS postings. Snippets read the original, including wiki link labels."""
import sqlite3

from ...markdown.page import plain_text

NAME = "library_search"
VERSION = 1


def register(connection: sqlite3.Connection) -> None:
    connection.create_function("skaz_plain_text", 1, plain_text, deterministic=True)


def _index(table: str, columns: tuple[str, str], content: str) -> str:
    first, second = columns

    def folded(prefix: str) -> str:
        text = prefix + "text"
        if table == "blocks" and prefix:
            text = f"skaz_plain_text({text})"
        return f"replace(replace({text},'ё','е'),'Ё','Е')"

    add = (f"INSERT INTO {table}_fts(rowid,text,{first},{second}) "
           f"VALUES(new.rowid,{folded('new.')},new.{first},new.{second});")
    remove = (f"INSERT INTO {table}_fts({table}_fts,rowid,text,{first},{second}) "
              f"VALUES('delete',old.rowid,{folded('old.')},old.{first},old.{second});")
    return f"""
DROP TRIGGER IF EXISTS {table}_fts_forget;
DROP TABLE IF EXISTS {table}_fts;
CREATE VIRTUAL TABLE {table}_fts USING fts5(
 text,{first} UNINDEXED,{second} UNINDEXED,content='{content}',tokenize='unicode61 remove_diacritics 2'
);
INSERT INTO {table}_fts(rowid,text,{first},{second})
 SELECT rowid,{folded('')},{first},{second} FROM {content};
CREATE TRIGGER {table}_fts_append AFTER INSERT ON {table} BEGIN {add} END;
CREATE TRIGGER {table}_fts_forget AFTER DELETE ON {table} BEGIN {remove} END;
CREATE TRIGGER {table}_fts_change AFTER UPDATE OF text,{first},{second} ON {table} BEGIN
 {remove} {add}
END;
"""


# Only library edits invalidate a search. Writing a chat receipt or charging a read must not.
_REVISION = "".join(
    f"CREATE TRIGGER search_{table}_{event} AFTER {event} ON {table} BEGIN "
    "UPDATE search_revision SET revision=revision+1; END;\n"
    for table in ("materials", "fragments", "pages", "blocks", "search_labels", "page_folders", "folders")
    for event in ("insert", "update", "delete")
)

SQL = (
    """
BEGIN IMMEDIATE;
CREATE TABLE search_revision(revision INTEGER NOT NULL);
INSERT INTO search_revision VALUES(1);
CREATE INDEX speech_end ON fragments(material_id,coalesce(end_ms,start_ms)) WHERE start_ms IS NOT NULL;
CREATE INDEX block_order ON blocks(page_id,ordinal);
CREATE VIEW block_content AS
 SELECT rowid AS rowid,skaz_plain_text(text) AS text,page_id,block_id FROM blocks;
"""
    + _index("fragments", ("material_id", "seg"), "fragments")
    + _index("blocks", ("page_id", "block_id"), "block_content")
    + _REVISION
    + """
INSERT OR REPLACE INTO schema_versions(name,version) VALUES('library_search',1);
COMMIT;
"""
)
