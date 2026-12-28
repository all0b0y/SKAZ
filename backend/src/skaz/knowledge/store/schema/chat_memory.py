"""What SKAZ remembers from the user's chats: episodes, facts with their versions, and the nightly journal.

A row of ``memory_facts`` is one version of a fact and never gets another text. A newer version closes it,
a duplicate points to the one that stays, an erased one waits a month for Undo. Everything hangs on the
messages it came from: a deleted chat takes its episodes and sources along, and a fact without a source is
gone. What a deleted chat had replaced stays closed, since SKAZ still knows it is out of date.
"""

from .chat_history import folded

NAME = "chat_memory"
VERSION = 3


def _folded(row: str, *columns: str) -> str:
    return ", ".join([f"{row}.id", *(folded(f"{row}.{column}") for column in columns)])


def _index(table: str, search: str, *columns: str, changed: bool = False) -> str:
    """Search over the texts of a table, kept in step with it by triggers."""
    names = ", ".join(columns)
    add = f"INSERT INTO {search}(rowid, {names}) VALUES ({_folded('new', *columns)});"
    remove = f"INSERT INTO {search}({search}, rowid, {names}) VALUES ('delete', {_folded('old', *columns)});"
    return f"""
CREATE VIRTUAL TABLE IF NOT EXISTS {search} USING fts5(
    {names}, content='{table}', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS {table}_added AFTER INSERT ON {table} BEGIN {add} END;
CREATE TRIGGER IF NOT EXISTS {table}_removed AFTER DELETE ON {table} BEGIN {remove} END;
""" + (f"CREATE TRIGGER IF NOT EXISTS {table}_changed AFTER UPDATE ON {table} BEGIN {remove} {add} END;\n"
       if changed else "")


_EPISODE = ("about", "outcome", "manner", "words")
_SEARCH = (_index("memory_episodes", "memory_episode_fts", *_EPISODE, changed=True)
           + _index("memory_facts", "memory_fact_fts", "text", "words"))

_LOST = """(SELECT count(DISTINCT chat_id) FROM memory_sources WHERE fact_id = old.fact_id AND NOT against)
        < (SELECT CASE kind WHEN 'habit' THEN 3 ELSE 1 END FROM memory_facts WHERE id = old.fact_id)"""
#: A fact goes with its last source. One from the middle of a chain hands its former versions to the one
#: after it: forgetting the present value has to find all of them.
_SOURCES = f"""
CREATE TRIGGER IF NOT EXISTS memory_sources_removed AFTER DELETE ON memory_sources BEGIN
    UPDATE memory_facts SET merged_into = NULL, replaced_by = coalesce(replaced_by, (
        SELECT replaced_by FROM memory_facts WHERE id = old.fact_id))
     WHERE merged_into = old.fact_id AND {_LOST};
    UPDATE memory_facts SET replaced_by = (
        SELECT coalesce(replaced_by, merged_into) FROM memory_facts WHERE id = old.fact_id)
     WHERE replaced_by = old.fact_id AND {_LOST};
    DELETE FROM memory_facts WHERE id = old.fact_id AND {_LOST};
END;
"""

SQL = """
-- Messages that were read already. A chat that goes on later is read from where it stopped.
CREATE TABLE IF NOT EXISTS memory_read (
    exchange_id INTEGER PRIMARY KEY REFERENCES chat_exchanges(id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS memory_episodes (
    id          INTEGER PRIMARY KEY,
    chat_id     TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    -- The last message of the episode: habits take it as their source.
    exchange_id INTEGER NOT NULL REFERENCES chat_exchanges(id) ON DELETE CASCADE,
    happened_at TEXT NOT NULL,
    about       TEXT NOT NULL,
    outcome     TEXT NOT NULL DEFAULT '',
    manner      TEXT NOT NULL DEFAULT '',
    words       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS memory_episodes_chat ON memory_episodes(chat_id);
CREATE INDEX IF NOT EXISTS memory_episodes_exchange ON memory_episodes(exchange_id);

CREATE TABLE IF NOT EXISTS memory_facts (
    id          INTEGER PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('fact', 'rule', 'plan', 'habit')),
    text        TEXT NOT NULL,
    words       TEXT NOT NULL DEFAULT '',
    -- Health and safety: always shown, never erased by a night.
    always      INTEGER NOT NULL DEFAULT 0,
    since       TEXT NOT NULL,
    -- The last day of a plan, local.
    ends_on     TEXT,
    closed_at   TEXT,
    replaced_by INTEGER REFERENCES memory_facts(id) ON DELETE SET NULL,
    merged_into INTEGER REFERENCES memory_facts(id) ON DELETE SET NULL,
    erased_at   TEXT
);
CREATE INDEX IF NOT EXISTS memory_facts_replaced ON memory_facts(replaced_by);
CREATE INDEX IF NOT EXISTS memory_facts_merged ON memory_facts(merged_into);

CREATE TABLE IF NOT EXISTS memory_sources (
    fact_id     INTEGER NOT NULL REFERENCES memory_facts(id) ON DELETE CASCADE,
    exchange_id INTEGER NOT NULL REFERENCES chat_exchanges(id) ON DELETE CASCADE,
    chat_id     TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    said_at     TEXT NOT NULL,
    quote       TEXT NOT NULL DEFAULT '',
    -- For habits: a time when the user did otherwise.
    against     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (fact_id, exchange_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_sources_exchange ON memory_sources(exchange_id);
CREATE INDEX IF NOT EXISTS memory_sources_chat ON memory_sources(chat_id);
-- Nights hold no text: what they changed is read from the facts, so it goes when they go.
CREATE TABLE IF NOT EXISTS memory_nights (
    id           INTEGER PRIMARY KEY,
    at           TEXT NOT NULL,
    last_fact    INTEGER NOT NULL,
    last_episode INTEGER NOT NULL,
    undone_at    TEXT
);
CREATE TABLE IF NOT EXISTS memory_changes (
    night_id INTEGER NOT NULL REFERENCES memory_nights(id) ON DELETE CASCADE,
    fact_id  INTEGER NOT NULL REFERENCES memory_facts(id) ON DELETE CASCADE,
    change   TEXT NOT NULL CHECK (change IN ('merged', 'replaced', 'erased', 'habit')),
    PRIMARY KEY (night_id, fact_id, change)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_changes_fact ON memory_changes(fact_id);
""" + _SOURCES + _SEARCH

#: Version 1 had ё in the search as it was written, and lost sight of former versions when the
#: chat of one between them was deleted.
UPGRADES = {2: f"""BEGIN;
DROP TRIGGER IF EXISTS memory_sources_removed;
DROP TRIGGER IF EXISTS memory_episodes_added;
DROP TRIGGER IF EXISTS memory_episodes_removed;
DROP TRIGGER IF EXISTS memory_episodes_changed;
DROP TRIGGER IF EXISTS memory_facts_added;
DROP TRIGGER IF EXISTS memory_facts_removed;
DROP TABLE IF EXISTS memory_episode_fts;
DROP TABLE IF EXISTS memory_fact_fts;
{_SOURCES}{_SEARCH}
INSERT INTO memory_episode_fts(rowid, {", ".join(_EPISODE)})
    SELECT {_folded("e", *_EPISODE)} FROM memory_episodes e;
INSERT INTO memory_fact_fts(rowid, text, words) SELECT {_folded("f", "text", "words")} FROM memory_facts f;
COMMIT;"""}

# One monotonic stamp for everything that can change automatic recall, including cascades
# from deleting a chat. Advancing in the writer transaction also handles restarts and rollback.
def _bump(table: str, event: str) -> str:
    condition = ""
    if table == "settings":
        key = "old" if event == "DELETE" else "new"
        condition = f"WHEN {key}.key = 'chat_memory'"
        if event == "UPDATE":
            condition += " AND old.value <> new.value"
    return f"""
CREATE TRIGGER IF NOT EXISTS {table}_recall_{event.lower()} AFTER {event} ON {table} {condition}
BEGIN
    INSERT INTO settings(key, value) VALUES ('memory.revision', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END;
"""


_STAMP = "".join(_bump(table, event)
                 for table in ("memory_facts", "memory_episodes", "memory_sources", "settings")
                 for event in ("INSERT", "UPDATE", "DELETE"))
SQL += _STAMP
UPGRADES[3] = _STAMP
