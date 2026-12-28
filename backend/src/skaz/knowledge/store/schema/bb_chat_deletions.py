"""Remember an explicitly requested permanent deletion across a desktop restart."""

NAME = "bb_chat_deletions"
VERSION = 1

SQL = """
CREATE TABLE IF NOT EXISTS bb_chat_deletions (
    chat_id TEXT PRIMARY KEY REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE
);
"""
