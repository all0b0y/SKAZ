"""Bind a local chat to one BB thread and record activation attempts without credentials."""
import hashlib
import json
import sqlite3
from typing import Any

NAME = "bb_chat_bindings"
VERSION = 11

_PLAN_RECEIPTS = """
CREATE TABLE IF NOT EXISTS bb_plan_receipts (
    chat_id TEXT NOT NULL REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL COLLATE NOCASE,
    account_revision TEXT,
    cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
    PRIMARY KEY (chat_id, request_id)
);
"""

_SNAPSHOTS = """
CREATE TABLE IF NOT EXISTS bb_source_snapshots (
    digest TEXT PRIMARY KEY, data TEXT NOT NULL
) WITHOUT ROWID;
"""


def save_snapshot(connection: sqlite3.Connection, fields: dict[str, Any]) -> str:
    """A stable key across process restarts, regardless of set iteration order."""
    # The generation belongs to the grant. Two chats may share the same restricted set.
    generation = fields.pop("generation")
    data = json.dumps({k: sorted(v) if isinstance(v, list) else v for k, v in fields.items()},
                      sort_keys=True, separators=(",", ":"))
    key = hashlib.sha256(data.encode()).hexdigest()
    connection.execute("INSERT OR IGNORE INTO bb_source_snapshots VALUES (?, ?)", (key, data))
    return f"{generation}:{key}"


def _share_snapshots(connection: sqlite3.Connection) -> None:
    _add_source_snapshots(connection)
    connection.execute(_SNAPSHOTS)
    columns = {row[1] for row in connection.execute("PRAGMA table_info(bb_chat_turn_inputs)")}
    if "source_stamps" not in columns:
        connection.execute("ALTER TABLE bb_chat_turn_inputs ADD COLUMN source_stamps TEXT")
    for table in ("bb_chat_turn_inputs", "bb_chat_activations"):
        for row_id, raw in connection.execute(
            f"SELECT rowid, source_snapshot FROM {table} WHERE source_snapshot IS NOT NULL"
        ):
            # v7 embedded the full JSON. Leave damaged grants inaccessible, keep their questions.
            if not raw.startswith("{"):
                continue
            try:
                fields = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(fields.get("generation"), str) or type(fields.get("full")) is not bool:
                continue
            key = None if fields.pop("full") else save_snapshot(connection, fields)
            connection.execute(f"UPDATE {table} SET source_snapshot=? WHERE rowid=?", (key, row_id))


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
    source_snapshot TEXT,
    source_stamps TEXT,
    open_stamps TEXT,
    release_bytes INTEGER,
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
    include_history INTEGER NOT NULL CHECK(include_history IN (0, 1)),
    shared_files TEXT NOT NULL DEFAULT '[]'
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
    source_snapshot TEXT,
    expires_at_ms INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
    read_message_id TEXT,
    UNIQUE (chat_id, request_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS bb_chat_activations_live
    ON bb_chat_activations(chat_id) WHERE revoked = 0;
""" + _MESSAGE_READS + _TURNS + _TOOL_GRANTS + _SNAPSHOTS + _PLAN_RECEIPTS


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


def _add_source_snapshots(connection: sqlite3.Connection) -> None:
    for table in ("bb_chat_turn_inputs", "bb_chat_activations"):
        columns = {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}
        if not columns:
            # Some older profiles contain only bindings and permission grants.
            connection.executescript(SQL)
        elif "source_snapshot" not in columns:
            connection.execute(f"ALTER TABLE {table} ADD COLUMN source_snapshot TEXT")


def _add_open_context(connection: sqlite3.Connection) -> None:
    columns = {row[1] for row in connection.execute("PRAGMA table_info(bb_chat_turn_inputs)")}
    for name, kind in (("open_stamps", "TEXT"), ("release_bytes", "INTEGER")):
        if name not in columns:
            connection.execute(f"ALTER TABLE bb_chat_turn_inputs ADD COLUMN {name} {kind}")


def _add_shared_files(connection: sqlite3.Connection) -> None:
    # Old approvals described text only. Never infer file access from include_history.
    columns = {row[1] for row in connection.execute("PRAGMA table_info(bb_chat_continuations)")}
    if "shared_files" not in columns:
        connection.execute(
            "ALTER TABLE bb_chat_continuations ADD COLUMN shared_files TEXT NOT NULL DEFAULT '[]'"
        )


UPGRADES = {2: _add_library_reads, 3: _TURNS, 4: _add_study_choice, 5: _add_test_consent, 6: _TOOL_GRANTS,
            7: _add_source_snapshots, 8: _share_snapshots, 9: _add_open_context, 10: _add_shared_files,
            11: _PLAN_RECEIPTS}
