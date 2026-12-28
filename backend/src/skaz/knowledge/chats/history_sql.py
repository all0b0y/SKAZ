"""One read-only SELECT over the user's earlier chats and what SKAZ remembers from them.

The agent gets four tables and writes plain SQL. SKAZ decides what they contain: chats of the open
library that are not archived, never the chat that asks. Facts outlive the archive, since a finished
chat does not make them untrue. The query runs on its own connection that
cannot write, and SQLite's own compiler reports every table it touches before anything is run.
"""
from __future__ import annotations

import re
import secrets
import sqlite3
import time
from collections.abc import Callable, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

from ..memory.words import folded
from ..store.schema.chats import WIKI_STUDY_CHAT_ID
from .history import inherited_chats

MAX_ROWS = 50
#: Characters of text in one result. Long answers are cut and say how to read on.
MAX_CHARACTERS = 16_000
MAX_SECONDS = 3.0
#: Longer than any message. SQLite can't be interrupted within one function, so its input is bounded.
_MAX_VALUE_BYTES = 1_000_000
_MAX_PATTERN_BYTES = 1_000
_BASE = frozenset({"chat_exchanges", "chat_exchange_fts", "chat_threads", "chat_archive", "bb_chat_bindings",
                   "memory_episodes", "memory_episode_fts", "memory_facts", "memory_fact_fts",
                   "memory_sources"})
#: The names the agent writes.
_NAMES = ("exchanges", "chats", "episodes", "facts")

TABLES = ("episodes(chat_id, day, about, outcome, wanted, rank, search)",
          "facts(fact, kind, said, until, was, chat_id, rank, search)",
          "exchanges(chat_id, chat, asked, question, answer, snippet, rank, search, same_talk)",
          "chats(chat_id, title, exchanges, first_asked, last_asked, same_talk)")
_TEXT_COLUMNS = ("question", "answer")

#: Ready queries: what each is for, and the text to copy. A test runs every one of them.
EXAMPLES: tuple[tuple[str, str], ...] = (
    ("Everything on a topic, one line for each chat: when, what about, how it ended. Beginnings of words "
     "with *, synonyms and other languages joined with OR",
     "SELECT day, about, outcome, chat_id FROM episodes "
     "WHERE search MATCH 'велосипед* OR колес* OR bike*' ORDER BY day LIMIT 50"),
    ("What is known about the user, their people, things and plans, now and before",
     "SELECT fact, said, until, was, chat_id FROM facts "
     "WHERE search MATCH 'сосед* OR квартир*' ORDER BY said DESC LIMIT 20"),
    ("Find the exact words. Beginnings of words with *, synonyms and other languages joined with OR",
     "SELECT chat_id, chat, asked, question, snippet FROM exchanges "
     "WHERE search MATCH 'энтроп* OR беспоряд* OR entrop*' ORDER BY rank LIMIT 8"),
    ("Both subjects must be there",
     "SELECT chat_id, chat, asked, question, snippet FROM exchanges "
     "WHERE search MATCH '(экзамен* OR зачет*) AND физик*' ORDER BY rank LIMIT 8"),
    ("Read the chat you found",
     "SELECT asked, question, answer FROM exchanges WHERE chat_id = 'CHAT_ID' ORDER BY asked LIMIT 10"),
    ("By days. This is last week, Monday to Sunday. For the last 7 days: "
     "WHERE asked >= date('now', 'localtime', '-7 days'). For one day: WHERE asked LIKE '2026-03-31%'",
     "SELECT chat_id, chat, asked, question, substr(answer, 1, 300) AS answer FROM exchanges "
     "WHERE asked >= date('now', 'localtime', 'weekday 0', '-13 days') "
     "AND asked < date('now', 'localtime', 'weekday 0', '-6 days') ORDER BY asked LIMIT 30"),
    ("Latest chats",
     "SELECT chat_id, title, last_asked, exchanges FROM chats ORDER BY last_asked DESC LIMIT 10"),
)

#: Comes with an empty result: an agent that guessed the wrong words sees at once what there is.
_LATEST = "SELECT chat_id, substr(title, 1, 120), last_asked FROM chats ORDER BY last_asked DESC LIMIT 20"

_SHAPE = "Tables: " + "; ".join(TABLES) + ". Example: " + EXAMPLES[2][1]


class HistoryQueryError(Exception):
    """What was wrong with the query, and what to write instead."""


def _text(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _views(names: Sequence[str], library_id: str, current: str, inherited: set[str], memory: bool) -> str:
    """Two layers: the agent's names on top, the only names allowed to read real tables below.

    SQLite reports a CTE by its own name, so a CTE called ``exchanges`` must not pass for the view.
    The lower names are random for every query.
    """
    exchanges, chats, episodes, facts = names
    remembered = int(memory)
    excluded = ", ".join(map(_text, inherited | {current}))
    same = "t.id IN (" + ", ".join(map(_text, inherited)) + ")" if inherited else "0"
    visible = f"""
        t.id NOT IN ({_text(WIKI_STUDY_CHAT_ID)}, {_text(current)})
        AND NOT EXISTS (SELECT 1 FROM chat_archive a WHERE a.chat_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM bb_chat_bindings b WHERE b.chat_id = t.id
                        AND (b.archived_at_ms IS NOT NULL OR b.library_id <> {_text(library_id)}))"""

    def local(expression: str) -> str:
        return f"strftime('%Y-%m-%d %H:%M', {expression}, 'localtime')"

    return f"""
    CREATE TEMP VIEW {exchanges} AS
      SELECT e.chat_id AS chat_id, t.title AS chat, {local('e.asked_at')} AS asked, e.question AS question,
             coalesce(e.answer, '') AS answer, snippet(chat_exchange_fts, -1, '«', '»', '…', 30) AS snippet,
             f.rank AS rank, f.chat_exchange_fts AS search, {same} AS same_talk
        FROM chat_exchange_fts f JOIN chat_exchanges e ON e.id = f.rowid
             JOIN chat_threads t ON t.id = e.chat_id WHERE {visible};
    CREATE TEMP VIEW {chats} AS
      SELECT t.id AS chat_id, t.title AS title, count(e.id) AS exchanges,
             {local('min(e.asked_at)')} AS first_asked, {local('max(e.asked_at)')} AS last_asked,
             {same} AS same_talk
        FROM chat_threads t JOIN chat_exchanges e ON e.chat_id = t.id WHERE {visible} GROUP BY t.id;
    CREATE TEMP VIEW {episodes} AS
      SELECT e.chat_id AS chat_id, date(e.happened_at, 'localtime') AS day, e.about AS about,
             e.outcome AS outcome, e.manner AS wanted, f.rank AS rank, f.memory_episode_fts AS search
        FROM memory_episode_fts f JOIN memory_episodes e ON e.id = f.rowid
             JOIN chat_threads t ON t.id = e.chat_id
       WHERE {remembered} AND {visible} AND t.id NOT IN ({excluded});
    CREATE TEMP VIEW {facts} AS
      SELECT m.text AS fact, m.kind AS kind,
             (SELECT date(max(s.said_at), 'localtime') FROM memory_sources s WHERE s.fact_id = m.id
                 AND s.chat_id NOT IN ({excluded})) AS said,
             coalesce(date(m.closed_at, 'localtime'), m.ends_on, '') AS until,
             coalesce((SELECT p.text FROM memory_facts p JOIN memory_facts n ON n.id = p.replaced_by
                        WHERE (n.id = m.id OR n.merged_into = m.id) AND p.erased_at IS NULL
                          AND EXISTS (SELECT 1 FROM memory_sources s WHERE s.fact_id = p.id
                                      AND NOT s.against AND s.chat_id NOT IN ({excluded}))
                        ORDER BY p.since DESC LIMIT 1), '') AS was,
             (SELECT s.chat_id FROM memory_sources s WHERE s.fact_id = m.id AND NOT s.against
                AND s.chat_id NOT IN ({excluded})
              ORDER BY s.said_at DESC LIMIT 1) AS chat_id,
             f.rank AS rank, f.memory_fact_fts AS search
        FROM memory_fact_fts f JOIN memory_facts m ON m.id = f.rowid
       WHERE {remembered} AND m.merged_into IS NULL AND m.erased_at IS NULL
         AND EXISTS (SELECT 1 FROM memory_sources s WHERE s.fact_id = m.id AND NOT s.against
                 AND s.chat_id NOT IN ({excluded}) AND NOT EXISTS (
               SELECT 1 FROM bb_chat_bindings b
                WHERE b.chat_id = s.chat_id AND b.library_id <> {_text(library_id)}));
    """ + "".join(f"CREATE TEMP VIEW {name} AS SELECT * FROM {inner};\n"
                  for name, inner in zip(_NAMES, names, strict=True))


def _only_views(names: Sequence[str]) -> Callable[..., int]:
    def check(action: int, first: str | None, second: str | None, _database: str | None,
              source: str | None) -> int:
        if action in (sqlite3.SQLITE_SELECT, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_RECURSIVE):
            return sqlite3.SQLITE_OK
        if action == sqlite3.SQLITE_READ and (
                source in names or first in {*_NAMES, *names}
                # A view of which no column is used, as in count(*). It reveals no text.
                or (not second and first in _BASE)):
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY

    return check


#: As SQLite reads them: a word inside a text, a quoted name or a comment is none of the query's own words.
_QUOTED = re.compile(r"'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|`(?:[^`]|``)*`|\[[^\]]*\]"
                     r"|--[^\n]*|/\*.*?(?:\*/|\Z)", re.S)
#: SQLite does not report columns that a join names this way, so they could be of any table.
_UNSEEN_JOIN = re.compile(r"\b(?:using|natural)\b", re.I)
_MATCHED = re.compile(r"(\bmatch\s*\(?\s*)('(?:[^']|'')*')", re.I)
_CYRILLIC_LIKE = re.compile(r"\blike\s*'[^']*[а-яё]", re.I)


def _searchable(query: str) -> str:
    """ё as in the index. Only in what is searched for: everything else compares with the text itself."""
    return _MATCHED.sub(lambda found: found[1] + folded(found[2]), query)


def _explain(error: Exception, *, running: bool, matched: bool = False) -> HistoryQueryError:
    """The compiler checks names. What is refused only while running is the text after MATCH."""
    text = str(error)
    low = text.lower()
    if "interrupted" in low:
        return HistoryQueryError("The query took too long. Add a condition or a LIMIT.")
    if "not authorized" in low or "prohibited" in low:
        return HistoryQueryError("Only one SELECT over these tables is possible. " + _SHAPE)
    if "function snippet" in low:
        return HistoryQueryError("snippet can't be grouped. Select the rows without GROUP BY, or select "
                                 "question instead of snippet.")
    if "function match" in low and matched:
        return HistoryQueryError("Write one MATCH and put every word into its text: search MATCH "
                                 "'энтроп* OR беспоряд*'. OR between a MATCH and another condition is not "
                                 "possible: use AND, or two queries. " + _SHAPE)
    if "function match" in low or any(f"no such column: {name}" in low for name in _NAMES):
        return HistoryQueryError("Full-text search has its own column. Write WHERE search MATCH '…'. "
                                 + _SHAPE)
    if running and ("fts5" in low or "no such column" in low or "unterminated string" in low
                    or "unknown special query" in low):
        return HistoryQueryError(
            f"MATCH could not be read ({text}). Write beginnings of words with *, joined with OR or AND. "
            "Put anything with other characters in double quotes: "
            "search MATCH '\"c++\" OR \"кто-то\" OR энтроп*'.")
    return HistoryQueryError(f"SQLite: {text[:200]}. " + _SHAPE)


def _fit(columns: Sequence[str], rows: Sequence[Sequence[Any]]) -> list[list[Any]]:
    """Short cells stay whole. Long ones share what is left."""
    cells = [["" if isinstance(value, bytes) else value for value in row] for row in rows]
    lengths = sorted(((len(value), y, x) for y, row in enumerate(cells) for x, value in enumerate(row)
                      if isinstance(value, str)))
    room = MAX_CHARACTERS
    for index, (length, y, x) in enumerate(lengths):
        take = min(length, room // (len(lengths) - index))
        room -= take
        if take < length:
            more = (f"Read on with substr({columns[x]}, {take + 1}, 4000)" if columns[x] in _TEXT_COLUMNS
                    else "Select fewer rows to see more")
            cells[y][x] = f"{cells[y][x][:take]}…[cut, {length} characters. {more}]"
    return cells


def query_history(database: Path, sql: str, *, library_id: str, current_chat_id: str,
                  memory: bool = True, seconds: float = MAX_SECONDS) -> dict[str, Any]:
    """``memory``: whether episodes and facts have rows. Turned off, they are empty tables."""
    query = sql.strip()
    if not query.lower().startswith(("select", "with")):
        raise HistoryQueryError("Write one SELECT. " + _SHAPE)
    if _UNSEEN_JOIN.search(_QUOTED.sub(" ", query)):
        raise HistoryQueryError("Write a join with ON: JOIN chats c ON c.chat_id = e.chat_id. USING and "
                                "NATURAL are not possible.")
    query = _searchable(query)
    names = [f"v{secrets.token_hex(12)}" for _ in _NAMES]
    connection = sqlite3.connect(f"{database.resolve().as_uri()}?mode=ro", uri=True, timeout=seconds)
    try:
        inherited = inherited_chats(connection, current_chat_id)
        connection.executescript(_views(names, library_id, current_chat_id, inherited, memory))
        # FTS5 prepares statements over its own tables on first use. Do it before access is limited.
        for table in ("chat_exchange_fts", "memory_episode_fts", "memory_fact_fts"):
            connection.execute(f"SELECT rowid FROM {table} LIMIT 1").fetchall()
        connection.execute("PRAGMA query_only = ON")
        connection.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, _MAX_VALUE_BYTES)
        connection.setlimit(sqlite3.SQLITE_LIMIT_LIKE_PATTERN_LENGTH, _MAX_PATTERN_BYTES)
        connection.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
        until = time.monotonic() + seconds
        running = False
        connection.set_progress_handler(lambda: int(time.monotonic() > until), 10_000)
        try:
            # Compile only, with every table reported. FTS5 reads its own tables while running, which
            # the same check would refuse, so the statement that passed runs without it.
            connection.set_authorizer(_only_views(names))
            connection.execute("EXPLAIN " + query).close()
            connection.set_authorizer(None)
            running = True
            cursor = connection.execute(query)
            columns = [item[0] for item in cursor.description or ()]
            rows = cursor.fetchmany(MAX_ROWS + 1)
            latest = [] if rows else connection.execute(_LATEST).fetchall()
        except (sqlite3.Error, sqlite3.Warning, UnicodeError) as error:
            raise _explain(error, running=running,
                           matched=_MATCHED.search(query) is not None) from None
    finally:
        connection.close()
    result: dict[str, Any] = {"now": datetime.now().strftime("%Y-%m-%d %H:%M, %A"), "columns": columns,
                              "rows": _fit(columns, rows[:MAX_ROWS])}
    if len(rows) > MAX_ROWS:
        result["more"] = ("There are more rows. Narrow the query or continue with "
                          f"LIMIT {MAX_ROWS} OFFSET {MAX_ROWS}.")
    if not rows:
        result["note"] = ("Nothing found. The user may have said it in other words. If a chat in "
                          "latest_chats fits, read it by its chat_id. Otherwise search once more, in "
                          "exchanges if you have not, with shorter beginnings, synonyms or the other "
                          "language. Then say there is none.")
        if _CYRILLIC_LIKE.search(query):
            result["note"] += (" LIKE takes a capital and a small Russian letter for different ones: search "
                               "with MATCH.")
        result["latest_chats"] = [list(row) for row in latest]
    return result
