"""Bind a local chat to one BB thread and record activation attempts without credentials."""
import sqlite3

NAME = "bb_chat_bindings"
VERSION = 2

_MESSAGE_READS = """
CREATE TABLE IF NOT EXISTS bb_chat_read_counts (
    chat_id TEXT NOT NULL REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    reads INTEGER NOT NULL CHECK (reads >= 0),
    PRIMARY KEY(chat_id, message_id)
) WITHOUT ROWID;
"""

SQL = """
CREATE TABLE IF NOT EXISTS bb_chat_bindings (
    chat_id TEXT PRIMARY KEY REFERENCES chat_threads(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    library_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    scope_generation TEXT NOT NULL,
    archived_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS bb_chat_activations (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    scope_revision TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
    read_message_id TEXT,
    UNIQUE (chat_id, request_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS bb_chat_activations_live
    ON bb_chat_activations(chat_id) WHERE revoked = 0;
""" + _MESSAGE_READS


def _add_library_reads(connection: sqlite3.Connection) -> None:
    columns = {row[1] for row in connection.execute("PRAGMA table_info(bb_chat_activations)")}
    if "read_message_id" not in columns:
        connection.execute("ALTER TABLE bb_chat_activations ADD COLUMN read_message_id TEXT")
    connection.execute(_MESSAGE_READS)


UPGRADES = {2: _add_library_reads}
