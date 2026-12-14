"""A branch has independent messages. Deleting either thread only removes the link."""

NAME = "chat_branches"
VERSION = 1
SQL = """
CREATE TABLE IF NOT EXISTS chat_branches (
    chat_id TEXT PRIMARY KEY REFERENCES chat_threads(id) ON DELETE CASCADE,
    source_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    source_seq INTEGER NOT NULL CHECK (source_seq > 0)
);
CREATE INDEX IF NOT EXISTS chat_branches_by_source ON chat_branches(source_id);
"""
