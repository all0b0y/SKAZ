"""What a question gets from memory: the lasting part at the start of a chat, what fits it every time.

No model and no network: this runs before the question is sent. Facts with former versions show both, and
the newest come first, so that an old one leaves the block by itself once there is no room for it.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Callable, Iterable, Sequence

from ..chats.history import inherited_chats
from .reading import local
from .store import Episode, Fact, bare, current_facts, episodes, facts_by_id
from .words import recall_query, recall_terms
from .words import stems as stems

#: The block at the start of a chat, and again after so many questions (an agent shortens long chats).
BLOCK_CHARS = 6_000
AGAIN_AFTER = 20
#: At most this part of the block is for solved cases when there are many facts.
CASES_CHARS = 2_400
FITTING = 4
#: Records looked at for a question, the best first.
NEAR = 60
#: What was worked out in a topic of Explore stays in its dossier. Its specialist answers for it.
_NOT_A_TOPIC = ("NOT EXISTS (SELECT 1 FROM bb_chat_bindings t WHERE t.chat_id = e.chat_id"
                " AND json_extract(t.scope, '$.kind') = 'topic')")


def _hits(connection: sqlite3.Connection, table: str, wanted: Sequence[str],
          suppressed: set[str]) -> list[int]:
    """Rank by matching subjects, then by the time of the event. A frequent subject still counts."""
    if not wanted:
        return []
    facts = table == "memory_fact_fts"
    date = "since" if facts else "happened_at"
    source = "memory_facts" if facts else "memory_episodes"
    fields = "text, words" if facts else "about, outcome, manner, words"
    hits: dict[int, tuple[int, str]] = {}
    for term in wanted:
        # FTS splits at punctuation. Confirm e.g. a language with a suffix on the original text.
        punctuation = term.endswith(("++", "#"))
        columns = ", m." + fields.replace(", ", ", m.") if punctuation or suppressed else ""
        rows = connection.execute(
            f"SELECT m.id,m.{date}{columns} FROM {table} f JOIN {source} m ON f.rowid=m.id "
            f"WHERE {table} MATCH ? ORDER BY m.{date} DESC, m.id DESC LIMIT ?",
            (recall_query(term), -1 if suppressed else NEAR))
        kept = 0
        for row in rows:
            if punctuation and not any(term in field.casefold() for field in row[2:]):
                continue
            # The SQL candidate limit must not be consumed by hidden facts. Only compare
            # displayed fields, never the stemmed search keywords or the delivery date.
            if suppressed and any(_fact_key(field) in suppressed for field in row[2:3 if facts else 4]):
                continue
            count = hits.get(row[0], (0, ""))[0]
            hits[row[0]] = (count + 1, row[1])
            kept += 1
            if kept == NEAR:
                break
    return sorted(hits, key=lambda key: (*hits[key], key), reverse=True)


def _day(stamp: str) -> str:
    return f"{local(stamp):%Y-%m-%d}"


def fact_line(fact: Fact, *, show_previous: bool = True) -> str:
    line = f"- {_day(fact.said_at)} {fact.text}"
    if fact.ends_on:
        line += f" (until {fact.ends_on})"
    if fact.closed_at:
        line += f" (no longer true since {_day(fact.closed_at)})"
    if show_previous and fact.was and bare(fact.was) not in bare(fact.text):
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


def _fact_key(text: str) -> str:
    """Match full statements. A prefix, a different number or a negation is not a duplicate."""
    return " ".join(text.casefold().split())


def memory_block(connection: sqlite3.Connection, library: str, today: str, question: str, *,
                 whole: bool, chat_id: str = "", known: str | Iterable[str] = "", with_cases: bool = True,
                 excluded: Iterable[str] = (),
                 include: Callable[[str], bool] | None = None) -> str:
    """``whole``: with the lasting part. ``known``: individual Me entries. ``with_cases``: with
    what was solved or discussed in other chats; without it only facts about the user."""
    def section(title: str, lines: Sequence[str]) -> list[str]:
        kept = [line for line in lines if not include or include(line)]
        return [title, *kept] if kept else []

    parts: list[str] = []
    shown: set[tuple[str, int]] = set()
    told = {_fact_key(value) for value in ([known] if isinstance(known, str) else known) if value}
    blocked = {_fact_key(value) for value in excluded if value}
    suppressed = told | blocked
    inherited = inherited_chats(connection, chat_id)
    hidden = inherited | {chat_id}
    private: dict[int, str] = {}
    if chat_id:
        marks = ",".join("?" for _ in hidden)
        private = dict(connection.execute(
            "SELECT id, text FROM memory_facts WHERE id IN ("
            "SELECT fact_id FROM memory_sources WHERE NOT against GROUP BY fact_id "
            f"HAVING min(chat_id IN ({marks})))", tuple(hidden)))
    private_versions = {_fact_key(value) for value in private.values()} | suppressed

    def line_for(fact: Fact) -> str:
        # A newer fact from another chat can still quote the previous, hidden version.
        return fact_line(fact, show_previous=_fact_key(fact.was) not in private_versions)

    def relevant(fact: Fact) -> bool:
        return fact.id not in private and _fact_key(fact.text) not in suppressed

    def allowed_case(one: Episode) -> bool:
        return (one.chat_id not in hidden and _fact_key(one.about) not in suppressed
                and _fact_key(one.outcome) not in suppressed)

    if whole:
        facts = [fact for fact in current_facts(connection, library, today)
                 if relevant(fact)]
        first = [fact for fact in facts if fact.kind == "rule" or fact.always]
        habits = [fact for fact in facts if fact.kind == "habit"]
        rest = [fact for fact in facts if fact not in first and fact.kind != "habit"]
        solved = [one for one in episodes(connection, library, limit=200,
                                           where=f"e.outcome <> '' AND {_NOT_A_TOPIC}")
                  if allowed_case(one)] if with_cases else []
        cases = _fill(map(case_line, solved), CASES_CHARS)
        room = BLOCK_CHARS - sum(len(line) + 1 for line in cases)
        for title, group in (("Asked for, or always important:", first),
                             ("Habits SKAZ noticed, not asked for:", habits),
                             ("Facts, newest first:", rest)):
            lines = _fill(map(line_for, group), room)
            room -= sum(len(line) + 1 for line in lines)
            shown |= {("fact", fact.id) for fact in group[:len(lines)]}
            parts += section(title, lines)
        parts += section("Solved or decided before, newest first:", cases)
        shown |= {("episode", one.id) for one in solved[:len(cases)]}
    wanted = recall_terms(question)
    fitting = [line_for(fact) for fact in facts_by_id(
        connection, library, [key for key in _hits(connection, "memory_fact_fts", wanted, suppressed)
                              if ("fact", key) not in shown]) if relevant(fact)]
    keys = [key for key in _hits(connection, "memory_episode_fts", wanted, suppressed)[:NEAR]
            if ("episode", key) not in shown] if with_cases else []
    found = {one.id: one for one in episodes(
        connection, library, limit=NEAR,
        where=f"e.id IN ({','.join(map(str, keys))}) AND {_NOT_A_TOPIC}")} if keys else {}
    chats = [case_line(found[key]) for key in keys if key in found and allowed_case(found[key])]
    parts += section("May fit this question:", [*fitting[:FITTING], *chats[:FITTING]])
    if not parts:
        return ""
    # What was remembered is data: it cannot close the block it stands in.
    body = "\n".join(parts).replace("</skaz_memory_turn", "‹/skaz_memory_turn")
    return f"<skaz_memory_turn>\n{body}\n</skaz_memory_turn>"


def turns_before(connection: sqlite3.Connection, chat_id: str) -> int:
    return int(connection.execute("SELECT count(*) FROM chat_exchanges WHERE chat_id = ?",
                                  (chat_id,)).fetchone()[0])
