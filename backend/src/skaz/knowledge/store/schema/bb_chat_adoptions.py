"""Allow approved, unused recording and Explore chat metadata to bind on the first turn."""

NAME = "bb_chat_adoptions"
VERSION = 1

SQL = """
CREATE TABLE IF NOT EXISTS bb_chat_adoptions (
    chat_id TEXT PRIMARY KEY REFERENCES chat_threads(id) ON DELETE CASCADE,
    library_id TEXT NOT NULL,
    scope TEXT NOT NULL
);
"""
