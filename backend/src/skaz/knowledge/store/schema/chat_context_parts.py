"""Approximate chat context composition. Only aggregate character counts, never content."""

NAME = "chat_context_parts"
VERSION = 1

SQL = """
CREATE TABLE IF NOT EXISTS chat_context_parts (
    chat_id     TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('materials','wiki','web','skills')),
    characters  INTEGER NOT NULL DEFAULT 0,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (chat_id, kind)
);
"""
