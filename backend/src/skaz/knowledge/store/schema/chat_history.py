"""One row per question and its answer, from every chat, with full-text search.

BB keeps the conversations themselves. This is SKAZ's own readable copy, written when a turn starts
and ends, so that an agent can look something up in the user's earlier chats. It goes with its chat.
"""
import sqlite3

NAME = "chat_history"
VERSION = 2

def folded(column: str) -> str:
    """The tokenizer keeps ё apart from е, and people write «ещё» and «еще» alike."""
    return f"replace(replace({column}, 'ё', 'е'), 'Ё', 'Е')"


_NEW, _OLD = (f"{row}.id, {folded(f'{row}.question')}, {folded(f'{row}.answer')}" for row in ("new", "old"))
#: The text is stored once, in the table above. The triggers also run when a chat is deleted.
_SEARCH = f"""
CREATE VIRTUAL TABLE IF NOT EXISTS chat_exchange_fts USING fts5(
    question, answer, content='chat_exchanges', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS chat_exchanges_added AFTER INSERT ON chat_exchanges BEGIN
    INSERT INTO chat_exchange_fts(rowid, question, answer) VALUES ({_NEW});
END;
CREATE TRIGGER IF NOT EXISTS chat_exchanges_removed AFTER DELETE ON chat_exchanges BEGIN
    INSERT INTO chat_exchange_fts(chat_exchange_fts, rowid, question, answer) VALUES ('delete', {_OLD});
END;
CREATE TRIGGER IF NOT EXISTS chat_exchanges_changed AFTER UPDATE OF question, answer ON chat_exchanges BEGIN
    INSERT INTO chat_exchange_fts(chat_exchange_fts, rowid, question, answer) VALUES ('delete', {_OLD});
    INSERT INTO chat_exchange_fts(rowid, question, answer) VALUES ({_NEW});
END;
"""

SQL = """
CREATE TABLE IF NOT EXISTS chat_exchanges (
    id         INTEGER PRIMARY KEY,
    chat_id    TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL COLLATE NOCASE,
    asked_at   TEXT NOT NULL,
    question   TEXT NOT NULL,
    -- As the reader sees it, without source ids. NULL: not known yet. '': there is none (stopped, failed).
    answer     TEXT,
    UNIQUE (chat_id, request_id)
);
CREATE INDEX IF NOT EXISTS chat_exchanges_open ON chat_exchanges(chat_id) WHERE answer IS NULL;

-- Chats of BB from before this table. The app reads each of them once.
CREATE TABLE IF NOT EXISTS chat_history_unread (
    chat_id TEXT PRIMARY KEY REFERENCES chat_threads(id) ON DELETE CASCADE
) WITHOUT ROWID;
""" + _SEARCH

#: Version 1 had ё in the search as it was written.
UPGRADES = {2: f"""BEGIN;
DROP TRIGGER IF EXISTS chat_exchanges_added;
DROP TRIGGER IF EXISTS chat_exchanges_removed;
DROP TRIGGER IF EXISTS chat_exchanges_changed;
DROP TABLE IF EXISTS chat_exchange_fts;
{_SEARCH}
INSERT INTO chat_exchange_fts(rowid, question, answer)
    SELECT id, {folded('question')}, {folded('answer')} FROM chat_exchanges;
COMMIT;"""}


def backfill(connection: sqlite3.Connection) -> None:
    """Chats from before this table. BB still holds the text of its own: the app reads them later."""
    connection.execute("INSERT OR IGNORE INTO chat_history_unread SELECT chat_id FROM bb_chat_bindings")
    # The search index has the plain text of the older messages, but no index on their ids.
    connection.execute("CREATE TEMP TABLE old_texts (message_id TEXT PRIMARY KEY, text TEXT NOT NULL)")
    connection.execute("INSERT OR REPLACE INTO old_texts "
                       "SELECT message_id, text FROM chat_fts WHERE message_id <> ''")
    connection.execute("""
        INSERT OR IGNORE INTO chat_exchanges(chat_id, request_id, asked_at, question, answer)
        SELECT q.chat_id, q.id, q.created_at, coalesce(asked.text, ''), coalesce((
                   SELECT answered.text
                   FROM chat_messages a JOIN old_texts answered ON answered.message_id = a.id
                   WHERE a.chat_id = q.chat_id AND a.role = 'assistant' AND a.reply_to = q.id
                   ORDER BY a.seq DESC LIMIT 1), '')
          FROM chat_messages q LEFT JOIN old_texts asked ON asked.message_id = q.id
         WHERE q.role = 'user' ORDER BY q.created_at, q.seq""")
    connection.execute("DROP TABLE old_texts")
    connection.execute("""
        INSERT OR IGNORE INTO chat_exchanges(chat_id, request_id, asked_at, question)
        SELECT chat_id, request_id, dispatched_at, trim(coalesce(json_extract(user_input, '$.text'), ''))
          FROM bb_chat_turn_inputs
         WHERE dispatched_at IS NOT NULL AND user_input <> '{}' AND json_valid(user_input) ORDER BY id""")
