"""Archive membership leaves the conversation and its search index intact."""

NAME = "chat_archive"
VERSION = 1
SQL = """
CREATE TABLE IF NOT EXISTS chat_archive (
    chat_id TEXT PRIMARY KEY REFERENCES chat_threads(id) ON DELETE CASCADE
);
"""
