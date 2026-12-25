"""What a question gets from memory: the lasting part at the start of a chat, what fits it every time.

No model and no network: this runs before the question is sent. Facts with former versions show both, and
the newest come first, so that an old one leaves the block by itself once there is no room for it.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Iterable, Sequence

from .reading import local
from .store import Episode, Fact, bare, current_facts, episodes, facts_by_id
from .words import search_for, stems

#: The block at the start of a chat, and again after so many questions (an agent shortens long chats).
BLOCK_CHARS = 6_000
AGAIN_AFTER = 20
#: At most this part of the block is for solved cases when there are many facts.
CASES_CHARS = 2_400
FITTING = 4
#: A single shared word means something only if few records have it.
RARE = 3
#: Records looked at for a question, the best first.
NEAR = 60
#: What was worked out in a topic of Explore stays in its dossier. Its specialist answers for it.
_NOT_A_TOPIC = ("NOT EXISTS (SELECT 1 FROM bb_chat_bindings t WHERE t.chat_id = e.chat_id"
                " AND json_extract(t.scope, '$.kind') = 'topic')")


def _hits(connection: sqlite3.Connection, table: str, wanted: Sequence[str]) -> list[int]:
    """Best first. Two words of the question, or one that hardly any record has."""
    shared: dict[int, float] = {}
    count: dict[int, int] = {}
    for stem in wanted:
        rows = [row[0] for row in connection.execute(
            f"SELECT rowid FROM {table} WHERE {table} MATCH ? ORDER BY rowid DESC LIMIT 200",
            (search_for(stem),))]
        for key in rows:
            shared[key] = shared.get(key, 0.0) + 1 / (1 + len(rows))
            count[key] = count.get(key, 0) + (2 if len(rows) <= RARE else 1)
    good = [key for key in shared if count[key] >= 2]
    return sorted(good, key=lambda key: (-shared[key], -key))


def _day(stamp: str) -> str:
    return f"{local(stamp):%Y-%m-%d}"


def fact_line(fact: Fact) -> str:
    line = f"- {_day(fact.said_at)} {fact.text}"
    if fact.ends_on:
        line += f" (until {fact.ends_on})"
    if fact.closed_at:
        line += f" (no longer true since {_day(fact.closed_at)})"
    if fact.was and bare(fact.was) not in bare(fact.text):
        line += f" (before: {fact.was})"
    return line


def case_line(one: Episode) -> str:
    line = f"- {_day(one.happened_at)} {one.about}"
    return (f"{line} → {one.outcome}" if one.outcome else line) + f" [chat_id {one.chat_id}]"


def _fill(lines: Iterable[str], room: int) -> list[str]:
    taken: list[str] = []
    for line in lines:
        room -= len(line) + 1
        if room < 0:
            break
        taken.append(line)
    return taken


def _section(title: str, lines: Sequence[str]) -> list[str]:
    return [title, *lines] if lines else []


def memory_block(connection: sqlite3.Connection, library: str, today: str, question: str, *,
                 whole: bool, chat_id: str = "", known: str = "", with_cases: bool = True) -> str:
    """``whole``: with the lasting part. ``known``: the text of Me, not to be told twice. ``with_cases``: with
    what was solved or discussed in other chats; without it only facts about the user."""
    parts: list[str] = []
    shown: set[tuple[str, int]] = set()
    if whole:
        told = bare(known)
        facts = [fact for fact in current_facts(connection, library, today)
                 if not (told and bare(fact.text) in told)]
        first = [fact for fact in facts if fact.kind == "rule" or fact.always]
        habits = [fact for fact in facts if fact.kind == "habit"]
        rest = [fact for fact in facts if fact not in first and fact.kind != "habit"]
        solved = [one for one in episodes(connection, library, limit=200,
                                               where=f"e.outcome <> '' AND {_NOT_A_TOPIC}")
                  if one.chat_id != chat_id] if with_cases else []
        cases = _fill(map(case_line, solved), CASES_CHARS)
        room = BLOCK_CHARS - sum(len(line) + 1 for line in cases)
        for title, group in (("Asked for, or always important:", first),
                             ("Habits SKAZ noticed, not asked for:", habits),
                             ("Facts, newest first:", rest)):
            lines = _fill(map(fact_line, group), room)
            room -= sum(len(line) + 1 for line in lines)
            shown |= {("fact", fact.id) for fact in group[:len(lines)]}
            parts += _section(title, lines)
        parts += _section("Solved or decided before, newest first:", cases)
        shown |= {("episode", one.id) for one in solved[:len(cases)]}
    wanted = stems(question)
    fitting = [fact_line(fact) for fact in facts_by_id(
        connection, library, [key for key in _hits(connection, "memory_fact_fts", wanted)[:20]
                              if ("fact", key) not in shown])]
    keys = [key for key in _hits(connection, "memory_episode_fts", wanted)[:NEAR]
            if ("episode", key) not in shown] if with_cases else []
    found = {one.id: one for one in episodes(
        connection, library, limit=NEAR,
        where=f"e.id IN ({','.join(map(str, keys))}) AND {_NOT_A_TOPIC}")} if keys else {}
    chats = [case_line(found[key]) for key in keys if key in found and found[key].chat_id != chat_id]
    parts += _section("May fit this question:", [*fitting[:FITTING], *chats[:FITTING]])
    if not parts:
        return ""
    # What was remembered is data: it cannot close the block it stands in.
    body = "\n".join(parts).replace("</skaz_memory_turn", "‹/skaz_memory_turn")
    return f"<skaz_memory_turn>\n{body}\n</skaz_memory_turn>"


def turns_before(connection: sqlite3.Connection, chat_id: str) -> int:
    return int(connection.execute("SELECT count(*) FROM chat_exchanges WHERE chat_id = ?",
                                  (chat_id,)).fetchone()[0])
