"""Episodes and versioned facts in SQLite. Nothing here rewrites a text."""
from __future__ import annotations

import re
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from .words import tells

Kind = Literal["fact", "rule", "plan", "habit"]
Change = Literal["merged", "replaced", "erased", "habit"]

#: An erased fact can be brought back for this long.
UNDO_DAYS = 30
#: True now. ``:today`` is a local date.
CURRENT = ("f.closed_at IS NULL AND f.merged_into IS NULL AND f.erased_at IS NULL "
           "AND (f.ends_on IS NULL OR f.ends_on >= :today)")
#: From a chat of the open library, as with the search in earlier chats.
IN_LIBRARY = ("EXISTS (SELECT 1 FROM memory_sources s WHERE s.fact_id = f.id AND NOT EXISTS ("
              "SELECT 1 FROM bb_chat_bindings b WHERE b.chat_id = s.chat_id AND b.library_id <> :library))")


@dataclass(frozen=True)
class Source:
    exchange_id: int
    chat_id: str
    said_at: str
    quote: str = ""
    against: bool = False


@dataclass(frozen=True)
class Fact:
    id: int
    kind: Kind
    text: str
    always: bool
    since: str
    #: When the user last said it.
    said_at: str
    #: In how many chats.
    chats: int
    ends_on: str | None = None
    closed_at: str | None = None
    #: The version before this one.
    was: str = ""


@dataclass(frozen=True)
class Episode:
    id: int
    chat_id: str
    exchange_id: int
    happened_at: str
    about: str
    outcome: str
    manner: str


def bare(text: str) -> str:
    """Only the words: for comparing what was said, whatever the quotes, spaces and dots."""
    return " ".join(re.findall(r"\w+", text.casefold().replace("ё", "е")))


_FACT = f"""
SELECT f.id, f.kind, f.text, f.always, f.since, f.ends_on, f.closed_at,
       coalesce(max(s.said_at), f.since) AS said_at, count(DISTINCT s.chat_id) AS chats,
       coalesce((SELECT p.text FROM memory_facts p JOIN memory_facts n ON n.id = p.replaced_by
                  WHERE (n.id = f.id OR n.merged_into = f.id) AND p.erased_at IS NULL
                  ORDER BY p.since DESC, p.id DESC LIMIT 1), '') AS was
  FROM memory_facts f
  LEFT JOIN memory_facts same ON same.id = f.id OR same.merged_into = f.id
  LEFT JOIN memory_sources s ON s.fact_id = same.id AND NOT s.against
 WHERE {IN_LIBRARY} AND {{where}}
 GROUP BY f.id ORDER BY said_at DESC, f.id DESC"""


def _fact(row: sqlite3.Row) -> Fact:
    return Fact(row["id"], row["kind"], row["text"], bool(row["always"]), row["since"], row["said_at"],
                row["chats"], row["ends_on"], row["closed_at"], row["was"])


def current_facts(connection: sqlite3.Connection, library: str, today: str) -> list[Fact]:
    """Newest first."""
    rows = connection.execute(_FACT.format(where=CURRENT), {"library": library, "today": today})
    return [_fact(row) for row in rows]


def facts_by_id(connection: sqlite3.Connection, library: str, ids: Sequence[int]) -> list[Fact]:
    """Also former versions, in the order asked for. Not what was merged or erased."""
    where = (f"f.id IN ({','.join(str(int(key)) for key in ids)}) "
             "AND f.merged_into IS NULL AND f.erased_at IS NULL")
    found = {row["id"]: _fact(row) for row in connection.execute(_FACT.format(where=where),
                                                                  {"library": library})}
    return [found[key] for key in ids if key in found]


def latest(connection: sqlite3.Connection, library: str, fact_id: int) -> Fact | None:
    """What this fact has become: the version that replaced it, or the one it was merged into."""
    seen = {fact_id}
    while row := connection.execute("SELECT coalesce(merged_into, replaced_by) AS next FROM memory_facts "
                                    "WHERE id = ? AND coalesce(merged_into, replaced_by) IS NOT NULL",
                                    (fact_id,)).fetchone():
        fact_id = row["next"]
        if fact_id in seen:
            return None
        seen.add(fact_id)
    found = facts_by_id(connection, library, [fact_id])
    return found[0] if found and found[0].closed_at is None else None


def add_fact(connection: sqlite3.Connection, kind: Kind, text: str, sources: Sequence[Source], *,
             words: str = "", always: bool = False, ends_on: str | None = None) -> int:
    cursor = connection.execute(
        "INSERT INTO memory_facts(kind, text, words, always, since, ends_on) VALUES (?, ?, ?, ?, ?, ?)",
        (kind, text, words, always, max(source.said_at for source in sources), ends_on))
    assert cursor.lastrowid is not None
    for source in sources:
        add_source(connection, cursor.lastrowid, source)
    return cursor.lastrowid


def add_source(connection: sqlite3.Connection, fact_id: int, source: Source) -> None:
    connection.execute(
        "INSERT OR IGNORE INTO memory_sources(fact_id, exchange_id, chat_id, said_at, quote, against) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (fact_id, source.exchange_id, source.chat_id, source.said_at, source.quote, source.against))


def keep_always(connection: sqlite3.Connection, fact_id: int) -> None:
    connection.execute("UPDATE memory_facts SET always = 1 WHERE id = ?", (fact_id,))


def said(connection: sqlite3.Connection, fact_id: int) -> tuple[str, int]:
    """When the user last said it, and in how many chats, duplicates included."""
    row = connection.execute(
        "SELECT coalesce(max(said_at), ''), count(DISTINCT chat_id) FROM memory_sources WHERE NOT against "
        "AND fact_id IN (SELECT id FROM memory_facts WHERE id = ? OR merged_into = ?)",
        (fact_id, fact_id)).fetchone()
    return row[0], row[1]


def replace(connection: sqlite3.Connection, old: int, new: int) -> None:
    """``new`` is the later version. ``old`` keeps its text and gets the day it stopped being true: when the
    new one was first said, or, for a value that came back, when it was said again.

    Its duplicates close with it, or one of them would come back as true when its chat is deleted."""
    since = {row["id"]: row["since"] for row in connection.execute(
        "SELECT id, since FROM memory_facts WHERE id IN (?, ?)", (old, new))}
    closed = since[new] if since[new] >= since[old] else said(connection, new)[0]
    connection.execute(
        "UPDATE memory_facts SET closed_at = ?, replaced_by = CASE id WHEN ? THEN ? END "
        "WHERE id = ? OR merged_into = ?", (closed, old, new, old, old))


def merge(connection: sqlite3.Connection, copy: int, keep: int) -> None:
    connection.execute("UPDATE memory_facts SET merged_into = ? WHERE id = ? OR merged_into = ?",
                       (keep, copy, copy))


def erase(connection: sqlite3.Connection, fact_id: int, now: str) -> None:
    connection.execute("UPDATE memory_facts SET erased_at = ? WHERE id = ? OR merged_into = ?",
                       (now, fact_id, fact_id))


def forget(connection: sqlite3.Connection, fact_id: int) -> bool:
    """The user's own wish: gone for good with its duplicates and former versions, no Undo.

    The record of the chat it came from goes as well if it tells the same. A habit would come back the next
    night from the same chats, so how they were to be answered goes too."""
    facts = connection.execute(
        "WITH RECURSIVE all_of(id) AS (SELECT ? UNION SELECT f.id FROM memory_facts f JOIN all_of a "
        "ON f.replaced_by = a.id OR f.merged_into = a.id) "
        "SELECT id, kind, text FROM memory_facts WHERE id IN (SELECT id FROM all_of)", (fact_id,)).fetchall()
    for fact in facts:
        if fact["kind"] == "habit":
            connection.execute("UPDATE memory_episodes SET manner = '' WHERE exchange_id IN "
                               "(SELECT exchange_id FROM memory_sources WHERE fact_id = ? AND NOT against)",
                               (fact["id"],))
            continue
        # An episode ends with its message: the first one that ends no earlier holds what was said.
        told = connection.execute(
            "SELECT e.id, e.about || ' ' || e.outcome || ' ' || e.manner AS text FROM memory_sources s "
            "JOIN memory_episodes e ON e.id = (SELECT n.id FROM memory_episodes n "
            "  JOIN chat_exchanges x ON x.id = n.exchange_id "
            "  WHERE n.chat_id = s.chat_id AND datetime(x.asked_at) >= datetime(s.said_at) "
            "  ORDER BY datetime(x.asked_at), n.id LIMIT 1) WHERE s.fact_id = ?", (fact["id"],)).fetchall()
        connection.executemany("DELETE FROM memory_episodes WHERE id = ?",
                               [(one["id"],) for one in told if tells(one["text"], fact["text"])])
    connection.executemany("DELETE FROM memory_facts WHERE id = ?", [(fact["id"],) for fact in facts])
    return bool(facts)


def forget_all(connection: sqlite3.Connection, *, boundary: list[int] | None = None) -> None:
    """The memory starts again from the next question: chats that wait to be read are not read either."""
    for table in ("memory_nights", "memory_facts", "memory_episodes"):
        connection.execute(f"DELETE FROM {table}")
    if boundary is None:
        connection.execute("INSERT OR IGNORE INTO memory_read(exchange_id) SELECT id FROM chat_exchanges")
    else:
        connection.executemany("INSERT OR IGNORE INTO memory_read(exchange_id) VALUES (?)",
                               ((key,) for key in boundary))


def drop_erased(connection: sqlite3.Connection, before: str) -> None:
    connection.execute("DELETE FROM memory_facts WHERE erased_at < ?", (before,))


def undo_night(connection: sqlite3.Connection, night_id: int, now: str) -> bool:
    if not connection.execute("UPDATE memory_nights SET undone_at = ? WHERE id = ? AND undone_at IS NULL",
                              (now, night_id)).rowcount:
        return False

    # Back to front: a duplicate shares the fate of the one it was merged into only while it is merged.
    for change, back in (("erased", "erased_at = NULL"), ("replaced", "replaced_by = NULL, closed_at = NULL"),
                         ("merged", "merged_into = NULL")):
        connection.execute(
            "WITH changed(id) AS (SELECT fact_id FROM memory_changes WHERE night_id = ? AND change = ?) "
            f"UPDATE memory_facts SET {back} WHERE id IN (SELECT id FROM changed)"
            + ("" if change == "merged" else " OR merged_into IN (SELECT id FROM changed)"),
            (night_id, change))
    # Kept out of sight for as long as an erased fact, or the next night would notice the same again.
    connection.execute("UPDATE memory_facts SET erased_at = ? WHERE id IN ("
                       "SELECT fact_id FROM memory_changes WHERE night_id = ? AND change = 'habit')",
                       (now, night_id))
    return True


def undone(connection: sqlite3.Connection) -> set[tuple[int, str]]:
    """What the user took back: no later night does the same to the same fact."""
    return {(row["fact_id"], row["change"]) for row in connection.execute(
        "SELECT c.fact_id, c.change FROM memory_changes c JOIN memory_nights n ON n.id = c.night_id "
        "WHERE n.undone_at IS NOT NULL")}


def refused_habits(connection: sqlite3.Connection) -> list[str]:
    return [row["text"] for row in connection.execute(
        "SELECT DISTINCT f.text FROM memory_changes c JOIN memory_nights n ON n.id = c.night_id "
        "JOIN memory_facts f ON f.id = c.fact_id WHERE n.undone_at IS NOT NULL AND c.change = 'habit'")]


def episodes(connection: sqlite3.Connection, library: str, *, limit: int, where: str = "1",
             order: str = "e.happened_at DESC, e.id DESC") -> list[Episode]:
    """``where`` and ``order`` are written by SKAZ, never by a model."""
    rows = connection.execute(
        f"SELECT e.* FROM memory_episodes e WHERE {where} AND NOT EXISTS (SELECT 1 FROM bb_chat_bindings b "
        "WHERE b.chat_id = e.chat_id AND (b.library_id <> ? OR b.archived_at_ms IS NOT NULL)) "
        "AND NOT EXISTS (SELECT 1 FROM chat_archive a WHERE a.chat_id = e.chat_id) "
        f"ORDER BY {order} LIMIT ?", (library, limit))
    return [Episode(row["id"], row["chat_id"], row["exchange_id"], row["happened_at"], row["about"],
                    row["outcome"], row["manner"]) for row in rows]
