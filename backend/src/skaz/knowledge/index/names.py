"""Literal substring matches on normalized labels. The longest term selects trigram candidates."""
from __future__ import annotations

import re
import sqlite3
from collections.abc import Sequence

from .keys import search_key
from .source_queries import title_terms, topical_words

# Keep C++, C# and GLOB characters inside identifiers literal, even within a question.
_PAGE_WORD = re.compile(r"\w+(?:[?*]\w+|\[\w+\]\w*)*(?:\+\+|#)?")


def _label_filter(terms: Sequence[str], *, indexed: bool, page: bool) -> tuple[str, str, list[str]]:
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
    else:
        clauses.append("instr(l.folded,?)>0")
        args.append(longest)
    keys.remove(longest)
    for key in keys:
        if page:
            # Other words can occur in another spelling of the same page.
            clauses.append("EXISTS (SELECT 1 FROM search_labels s "
                           "WHERE s.page_id=l.page_id AND instr(s.folded,?)>0)")
        else:
            clauses.append("instr(l.folded,?)>0")
        args.append(key)
    return tables, " AND ".join(clauses), args


def _execute(conn: sqlite3.Connection, terms: Sequence[str], sql: str,
             params: Sequence[object], before: Sequence[object], *, page: bool) -> sqlite3.Cursor:
    """Preserve title results if the optional trigram index is missing."""
    tables, predicate, args = _label_filter(terms, indexed=True, page=page)
    try:
        return conn.execute(sql.format(tables, predicate), (*before, *args, *params))
    except sqlite3.OperationalError as exc:
        if "label_fts" not in str(exc) or "label_fts" not in predicate:
            raise
        tables, predicate, args = _label_filter(terms, indexed=False, page=page)
        return conn.execute(sql.format(tables, predicate), (*before, *args, *params))


def label_rows(conn: sqlite3.Connection, key: str, sql: str, params: Sequence[object], *,
               ranked: bool = False, words: list[str] | None = None
               ) -> tuple[list[sqlite3.Row], list[str]]:
    """Material queries supply their own words. Page hits and counts share the same terms."""
    page = words is None
    terms = words if words is not None else topical_words(key, evidence=True, pattern=_PAGE_WORD)
    terms = terms or [key]
    before = (key, key) if ranked else ()
    rows = _execute(conn, terms, sql, params, before, page=page).fetchall()
    if not rows and (expanded := title_terms(" ".join(terms) if page else key)):
        before = (key, " ".join(expanded)) if ranked else ()
        return _execute(conn, expanded, sql, params, before, page=page).fetchall(), expanded
    return rows, terms
