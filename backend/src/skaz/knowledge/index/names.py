"""Literal substring matches on normalized labels. The longest term selects trigram candidates."""
from __future__ import annotations

import sqlite3
from collections.abc import Sequence

from .keys import search_key
from .source_queries import title_terms


def _label_filter(terms: Sequence[str], *, indexed: bool) -> tuple[str, str, list[str]]:
    """SQL for search_labels AS l. Never interpret user punctuation as GLOB syntax.

    FTS5 cannot index substrings shorter than three characters. Keep the short-string
    contract (including middle-of-word matches) in SQLite rather than loading all labels.
    """
    keys = list(dict.fromkeys(search_key(t) for t in terms if t))
    tables = "search_labels l"
    if not keys or any("\x00" in key for key in keys):
        return tables, "0", []
    clauses, args = [], []
    longest = max(keys, key=len)
    if indexed and len(longest) >= 3:
        literal = longest.replace("[", "[[]").replace("*", "[*]").replace("?", "[?]")
        # Stream matching rowids so capped counts can stop after the first 1000 owners.
        tables = "label_fts JOIN search_labels l ON l.id=label_fts.rowid"
        clauses.append("label_fts.folded GLOB ?")
        args.append("*" + literal + "*")
        keys.remove(longest)
    for key in keys:
        clauses.append("instr(l.folded,?)>0")
        args.append(key)
    return tables, " AND ".join(clauses), args


def _execute(conn: sqlite3.Connection, terms: Sequence[str], sql: str,
             params: Sequence[object], before: Sequence[object]) -> sqlite3.Cursor:
    """Preserve title results if the optional trigram index is missing."""
    tables, predicate, args = _label_filter(terms, indexed=True)
    try:
        return conn.execute(sql.format(tables, predicate), (*before, *args, *params))
    except sqlite3.OperationalError as exc:
        if "label_fts" not in str(exc) or "label_fts" not in predicate:
            raise
        tables, predicate, args = _label_filter(terms, indexed=False)
        return conn.execute(sql.format(tables, predicate), (*before, *args, *params))


def label_rows(conn: sqlite3.Connection, key: str, sql: str, params: Sequence[object], *,
               ranked: bool = False, words: list[str] | None = None
               ) -> tuple[list[sqlite3.Row], list[str]]:
    """Ranked queries start with two parameters for exact and prefix matches."""
    terms = words or [key]
    before = (key, key) if ranked else ()
    rows = _execute(conn, terms, sql, params, before).fetchall()
    if not rows and (expanded := title_terms(key)):
        before = (key, " ".join(expanded)) if ranked else ()
        return _execute(conn, expanded, sql, params, before).fetchall(), expanded
    return rows, terms
