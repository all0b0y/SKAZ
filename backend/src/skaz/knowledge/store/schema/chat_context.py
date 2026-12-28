"""Small, transactional change tokens for chat context and authorization.

Install after the source tables, including on libraries populated before these triggers existed.
New identities get fresh tokens even if a deleted id is reused. No dependence on wall clocks.
"""
NAME = "chat_context"
VERSION = 1


def _sources(table: str, children: dict[str, str]) -> str:
    versions = f"chat_{table}_versions"
    sql = f"""
CREATE TABLE IF NOT EXISTS {versions} (
    id TEXT PRIMARY KEY REFERENCES {table}(id) ON DELETE CASCADE,
    version TEXT NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO {versions} SELECT id, hex(randomblob(16)) FROM {table};
CREATE TRIGGER IF NOT EXISTS chat_{table}_new AFTER INSERT ON {table} BEGIN
    INSERT INTO {versions} VALUES(new.id, hex(randomblob(16)));
END;
"""
    for source, key in {table: "id", **children}.items():
        for event in ("insert", "update", "delete"):
            if table == source and event != "update":
                continue
            ids = [f"{side}.{key}" for side, skip in (("new", "delete"), ("old", "insert")) if event != skip]
            sql += f"""
CREATE TRIGGER IF NOT EXISTS chat_{source}_{event} AFTER {event} ON {source} BEGIN
    UPDATE {versions} SET version=hex(randomblob(16)) WHERE id IN ({",".join(ids)});
END;
"""
    return sql


def _invalidate(field: str, *tables: str, events: tuple[str, ...] = ("insert", "update", "delete")) -> str:
    return "".join(
        f"CREATE TRIGGER IF NOT EXISTS chat_{field}_{table}_{event} AFTER {event} ON {table} BEGIN "
        f"UPDATE chat_context_revision SET {field}={field}+1; END;\n"
        for table in tables for event in events
    )


SQL = (
    """
BEGIN IMMEDIATE;
CREATE INDEX IF NOT EXISTS chat_live_recordings ON materials(kind,status,created_at);
CREATE TABLE IF NOT EXISTS chat_context_revision(
    id INTEGER PRIMARY KEY CHECK(id=1), catalog INTEGER NOT NULL, authority INTEGER NOT NULL
);
INSERT OR IGNORE INTO chat_context_revision VALUES(1,0,0);
CREATE TRIGGER IF NOT EXISTS chat_input_changed AFTER UPDATE OF user_input ON bb_chat_turn_inputs
WHEN old.dispatched_at IS NOT NULL AND new.user_input IS NOT old.user_input BEGIN
    UPDATE chat_context_revision SET authority=authority+1;
END;
CREATE TRIGGER IF NOT EXISTS chat_access_stamp
AFTER UPDATE OF stamp,source_revision ON material_access
WHEN old.stamp IS NOT new.stamp OR old.source_revision IS NOT new.source_revision BEGIN
    UPDATE chat_materials_versions SET version=hex(randomblob(16)) WHERE id=new.id;
END;
CREATE TRIGGER IF NOT EXISTS chat_folder_title AFTER UPDATE OF name ON folders BEGIN
    UPDATE chat_materials_versions SET version=hex(randomblob(16))
    WHERE id IN (SELECT id FROM materials WHERE folder_id=new.id);
END;
"""
    + _sources("materials", {"fragments": "material_id", "corrections": "material_id",
                             "material_publications": "material_id",
                             "freshness_link_observations": "material_id"})
    + _sources("pages", {"blocks": "page_id", "page_folders": "page_id", "citations": "page_id",
                         "page_sources": "page_id"})
    + _invalidate("catalog", "external_tools")
    + _invalidate("authority", "bb_chat_bindings", "bb_chat_continuations", "chat_search_rules",
                  "bb_source_snapshots", "explore_findings", "explore_topics", "chat_archive")
    + _invalidate("authority", "material_access", events=("insert", "delete"))
    + "COMMIT;"
)
