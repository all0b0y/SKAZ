"""Literal substring matches on normalized labels. The longest term selects trigram candidates."""
from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Sequence

from .keys import identifiers, search_key
from .source_queries import name_forms, title_terms, topical_words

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
             params: Sequence[object], before: Sequence[object], *, page: bool, code: str,
             forms: Sequence[Sequence[str]] = ()) -> sqlite3.Cursor:
    """Preserve title results if the optional trigram index is missing."""
    def run(indexed: bool) -> sqlite3.Cursor:
        tables, predicate, args = _label_filter(terms, indexed=indexed, page=page)
        if code:
            predicate += " AND skaz_identifiers(l.folded,?)"
            args.append(code)
        for endings in forms:
            predicate += " AND EXISTS(SELECT 1 FROM json_each(?) WHERE instr(l.folded,value)>0)"
            args.append(json.dumps(endings))
        return conn.execute(sql.format(tables, predicate), (*before, *args, *params))

    try:
        return run(True)
    except sqlite3.OperationalError as exc:
        if "label_fts" not in str(exc):
            raise
        return run(False)


def label_rows(conn: sqlite3.Connection, key: str, sql: str, params: Sequence[object], *,
               ranked: bool = False, words: list[str] | None = None
               ) -> tuple[list[sqlite3.Row], list[str]]:
    """Material queries supply their own words. Page hits and counts share the same terms."""
    page = words is None
    terms = words if words is not None else topical_words(key, evidence=True, pattern=_PAGE_WORD)
    terms = terms or [key]
    code = key if identifiers(key) else ""
    before = (key, key) if ranked else ()
    if not page:
        roots, endings = name_forms(key)
        if roots:
            matches = _execute(conn, roots, sql, params, before, page=page, code=code, forms=endings)
            return matches.fetchall(), terms
    rows = _execute(conn, terms, sql, params, before, page=page, code=code).fetchall()
    if not rows and (expanded := title_terms(" ".join(terms) if page else key)):
        before = (key, " ".join(expanded)) if ranked else ()
        return _execute(conn, expanded, sql, params, before, page=page, code=code).fetchall(), expanded
    return rows, terms
