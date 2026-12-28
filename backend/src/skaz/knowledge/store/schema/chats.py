"""General chats (area C1): threads, messages and their full-text index.

Service data, not rebuilt from the library files: a chat is not a library
file (decision 8 — answers reach the wiki only through "Save to wiki").
The live event feed of an answer (deltas, parts) is held in memory
(``chats/events.py``); the durable state of every message (parts, state,
failure) is written here at checkpoints and when the answer ends, so a crash
never loses a question.

The tables of the ``service`` module named ``chats``/``messages`` are earlier
placeholders and are not used by this area.
"""
from __future__ import annotations

import sqlite3

NAME = "chats"
# This SKAZ-owned thread hosts wiki study blocks and never appears in chat lists or counts.
WIKI_STUDY_CHAT_ID = "chat-wiki-study"
#: v2 (0.3.1 P): agents' permission requests, "Allow in this chat" grants and agents' questions.
#: v3: preserve earlier wiki decisions and add chat-scoped permissions for external MCP.
#: v5: measured work for a finished assistant attempt.
VERSION = 7

_WORK_DURATION_COLUMN = "work_duration_ms INTEGER CHECK (work_duration_ms >= 0)"

_TOKENIZE = "tokenize='unicode61 remove_diacritics 2'"

#: Service data of the agent controls (not rebuilt from files). A message part names a row by id;
#: the row is what the card shows now. ``undo`` holds the files as they were before an applied change
#: (base64) and their hashes right after it, so Undo can refuse once a file changed again.
PERMISSIONS_SQL = """
CREATE TABLE IF NOT EXISTS permission_requests (
    id          TEXT PRIMARY KEY,
    chat_id     TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    message_id  TEXT NOT NULL,
    run_id      TEXT NOT NULL,
    engine      TEXT NOT NULL,
    kind        TEXT NOT NULL
         CHECK (kind IN ('create', 'edit', 'rename', 'delete', 'mcp_call', 'mcp_connect', 'skill_install')),
    page_id     TEXT,
    title       TEXT NOT NULL DEFAULT '',
    -- JSON: {"summary": {...}, "changes": [...], "extra": {...}} as shown on the card.
    preview     TEXT NOT NULL DEFAULT '{}',
    status      TEXT NOT NULL CHECK (status IN ('pending', 'allowed', 'denied', 'cancelled', 'undone')),
    reason      TEXT,
    auto        INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0, 1)),
    applied     INTEGER NOT NULL DEFAULT 0 CHECK (applied IN (0, 1)),
    undo        TEXT,
    created_at  TEXT NOT NULL,
    decided_at  TEXT
);
CREATE INDEX IF NOT EXISTS permission_requests_by_chat ON permission_requests(chat_id, status);
CREATE INDEX IF NOT EXISTS permission_requests_by_run ON permission_requests(run_id, status);

-- "Allow in this chat": one row per chat and kind (never 'delete': deleting always asks).
CREATE TABLE IF NOT EXISTS permission_grants (
    chat_id    TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('create', 'edit', 'rename', 'mcp_call')),
    granted_at TEXT NOT NULL,
    PRIMARY KEY (chat_id, kind)
);

CREATE TABLE IF NOT EXISTS agent_questions (
    id          TEXT PRIMARY KEY,
    chat_id     TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    message_id  TEXT NOT NULL,
    run_id      TEXT NOT NULL,
    engine      TEXT NOT NULL,
    question    TEXT NOT NULL,
    -- JSON list of {"label", "description", "recommended"}.
    options     TEXT NOT NULL DEFAULT '[]',
    status      TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'superseded', 'cancelled')),
    answer      TEXT,
    created_at  TEXT NOT NULL,
    answered_at TEXT,
    -- JSON of what the card shows beside the words: the plan of a test.
    detail      TEXT
);
CREATE INDEX IF NOT EXISTS agent_questions_by_chat ON agent_questions(chat_id, status);
CREATE INDEX IF NOT EXISTS agent_questions_by_run ON agent_questions(run_id, status);
"""

def _mcp_permissions(connection: sqlite3.Connection) -> None:
    # Keep requests, decisions, undo records and chat grants through upgrades. All DDL is atomic.
    for table in ("permission_requests", "permission_grants"):
        ddl = connection.execute("SELECT sql FROM sqlite_master WHERE name=?", (table,)).fetchone()[0]
        required = "'skill_install'" if table == "permission_requests" else "'mcp_call'"
        if required in ddl:
            continue
        with connection:
            connection.execute("SAVEPOINT migrate_mcp_permissions")
            connection.execute(f"ALTER TABLE {table} RENAME TO previous_{table}")
            if table == "permission_requests":
                connection.execute("DROP INDEX IF EXISTS permission_requests_by_chat")
                connection.execute("DROP INDEX IF EXISTS permission_requests_by_run")
            # Execute individual complete statements without executescript's implicit COMMIT.
            statement = ""
            for line in PERMISSIONS_SQL.splitlines(keepends=True):
                statement += line
                if sqlite3.complete_statement(statement):
                    connection.execute(statement)
                    statement = ""
            connection.execute(f"INSERT INTO {table} SELECT * FROM previous_{table}")
            connection.execute(f"DROP TABLE previous_{table}")
            connection.execute("RELEASE migrate_mcp_permissions")


def _add_work_duration(connection: sqlite3.Connection) -> None:
    columns = connection.execute("PRAGMA table_info(chat_messages)")
    if not any(column[1] == "work_duration_ms" for column in columns):
        connection.execute(f"ALTER TABLE chat_messages ADD COLUMN {_WORK_DURATION_COLUMN}")


def _add_question_detail(connection: sqlite3.Connection) -> None:
    columns = connection.execute("PRAGMA table_info(agent_questions)")
    if not any(column[1] == "detail" for column in columns):
        connection.execute("ALTER TABLE agent_questions ADD COLUMN detail TEXT")


def _add_source_version(connection: sqlite3.Connection) -> None:
    if not any(row[1] == "source_version" for row in connection.execute("PRAGMA table_info(chat_messages)")):
        connection.execute("ALTER TABLE chat_messages ADD COLUMN source_version TEXT")


UPGRADES = {2: PERMISSIONS_SQL, 3: _mcp_permissions, 4: _mcp_permissions, 5: _add_work_duration,
            6: _add_question_detail, 7: _add_source_version}


def _chat_tables_sql(message_columns: str = "") -> str:
    return f"""
CREATE TABLE IF NOT EXISTS chat_threads (
    id                    TEXT PRIMARY KEY,
    title                 TEXT NOT NULL,
    -- 1 while the title was made by SKAZ from the first question (the user never renamed it).
    title_auto            INTEGER NOT NULL DEFAULT 1 CHECK (title_auto IN (0, 1)),
    pinned                INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    engine                TEXT NOT NULL,
    model                 TEXT,
    effort                TEXT,
    recording_material_id TEXT,
    folder_ids            TEXT NOT NULL DEFAULT '[]',
    unread                INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0, 1)),
    last_preview          TEXT NOT NULL DEFAULT '',
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_threads_by_update ON chat_threads(updated_at);

CREATE TABLE IF NOT EXISTS chat_messages (
    id            TEXT PRIMARY KEY,
    chat_id       TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    seq           INTEGER NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    state         TEXT NOT NULL CHECK (state IN ('streaming', 'done', 'interrupted', 'failed', 'cancelled')),
    engine        TEXT,
    model         TEXT,
    effort        TEXT,
    -- JSON list of parts (text, cite, page, connection, tool) with ids checked against the library.
    parts         TEXT NOT NULL DEFAULT '[]',
    failure       TEXT,
    -- User messages: what was in the composer (text, mentions, quotes, attachments, open context).
    input         TEXT,
    -- Assistant messages: the user message they answer.
    reply_to      TEXT,
    saved_page_id TEXT,
    created_at    TEXT NOT NULL,
{message_columns}    UNIQUE (chat_id, seq)
);
CREATE INDEX IF NOT EXISTS chat_messages_by_chat ON chat_messages(chat_id, seq);

-- One row per message (its plain text) and one per chat title (message_id = '').
CREATE VIRTUAL TABLE IF NOT EXISTS chat_fts USING fts5(
    text, chat_id UNINDEXED, message_id UNINDEXED, {_TOKENIZE}
);
"""

_CHATS_V1 = _chat_tables_sql()

#: Chat tables first: the agent-control tables reference ``chat_threads``.
SQL = _chat_tables_sql(f"    {_WORK_DURATION_COLUMN},\n    source_version TEXT,\n") + PERMISSIONS_SQL
