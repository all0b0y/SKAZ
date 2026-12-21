"""Bind a local chat to one BB thread and record activation attempts without credentials."""
import sqlite3

NAME = "bb_chat_bindings"
VERSION = 6

_TOOL_GRANTS = """
CREATE TABLE IF NOT EXISTS bb_chat_tool_grants (
    chat_id TEXT NOT NULL REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE,
    tool_key TEXT NOT NULL,
    connection_id TEXT REFERENCES external_tools(id) ON DELETE CASCADE,
    revision TEXT,
    PRIMARY KEY(chat_id, tool_key)
) WITHOUT ROWID;
"""

_MESSAGE_READS = """
CREATE TABLE IF NOT EXISTS bb_chat_read_counts (
    chat_id TEXT NOT NULL REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    reads INTEGER NOT NULL CHECK (reads >= 0),
    PRIMARY KEY(chat_id, message_id)
) WITHOUT ROWID;
"""

_TURNS = """
CREATE TABLE IF NOT EXISTS bb_chat_turn_inputs (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL COLLATE NOCASE,
    user_input TEXT NOT NULL,
    open_context TEXT NOT NULL,
    profile_hash TEXT NOT NULL,
    scope_revision TEXT NOT NULL,
    composed_at TEXT NOT NULL,
    dispatched_at TEXT,
    pending_study TEXT,
    confirmed_study TEXT,
    used_test_consent TEXT,
    me_epoch TEXT,
    learning_epoch TEXT,
    answer_id TEXT,
    completed_at TEXT,
    UNIQUE(chat_id, request_id),
    UNIQUE(chat_id, answer_id)
);
CREATE INDEX IF NOT EXISTS bb_chat_turn_history ON bb_chat_turn_inputs(chat_id, completed_at);
CREATE TABLE IF NOT EXISTS bb_chat_continuations (
    chat_id TEXT PRIMARY KEY REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE,
    parent_chat_id TEXT NOT NULL REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE,
    expected_parent_scope_revision TEXT NOT NULL,
    continuation_version TEXT,
    include_history INTEGER NOT NULL CHECK(include_history IN (0, 1))
);
CREATE UNIQUE INDEX IF NOT EXISTS bb_continuation_child ON bb_chat_continuations(parent_chat_id);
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
""" + _MESSAGE_READS + _TURNS + _TOOL_GRANTS


def _add_library_reads(connection: sqlite3.Connection) -> None:
    columns = {row[1] for row in connection.execute("PRAGMA table_info(bb_chat_activations)")}
    if "read_message_id" not in columns:
        connection.execute("ALTER TABLE bb_chat_activations ADD COLUMN read_message_id TEXT")
    connection.execute(_MESSAGE_READS)


def _add_study_choice(connection: sqlite3.Connection) -> None:
    """Early v3 previews already had receipts. Do not infer consent for those queued messages."""
    columns = {row[1] for row in connection.execute("PRAGMA table_info(bb_chat_turn_inputs)")}
    if "composed_at" not in columns:
        connection.execute("ALTER TABLE bb_chat_turn_inputs ADD COLUMN composed_at TEXT NOT NULL DEFAULT ''")
    if "pending_study" not in columns:
        connection.execute("ALTER TABLE bb_chat_turn_inputs ADD COLUMN pending_study TEXT")
    if "confirmed_study" not in columns:
        connection.execute("ALTER TABLE bb_chat_turn_inputs ADD COLUMN confirmed_study TEXT")
    connection.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS bb_continuation_child ON bb_chat_continuations(parent_chat_id)"
    )


def _add_test_consent(connection: sqlite3.Connection) -> None:
    columns = {row[1] for row in connection.execute("PRAGMA table_info(bb_chat_turn_inputs)")}
    if "used_test_consent" not in columns:
        connection.execute("ALTER TABLE bb_chat_turn_inputs ADD COLUMN used_test_consent TEXT")


UPGRADES = {2: _add_library_reads, 3: _TURNS, 4: _add_study_choice, 5: _add_test_consent, 6: _TOOL_GRANTS}
