"""Rank source evidence inside the requested scope; a source gets one turn before repeats."""
from __future__ import annotations

import json
import re
import sqlite3
import unicodedata
from collections.abc import Callable, Collection

# Question words and function words contribute no topical evidence. Prefixes cover case/number
# endings in Russian without changing the stored text (all snippets remain verbatim).
_WORD = re.compile(r"\w+", re.UNICODE)
_FUNCTION = frozenset({
    "и", "или", "а", "в", "во", "к", "по", "из", "на", "от", "с", "со", "чем", "что", "чего",
    "такое", "как", "какой", "какая", "какое", "какие", "каких", "для", "это", "этот", "этой", "эти",
    "при", "за", "у", "не", "о", "об", "без", "же", "ли", "бы", "он", "она", "они", "мы",
    "где", "когда", "почему", "зачем", "между", "который", "которые", "можно", "нужно",
    "расскажи", "объясни", "обсуждали", "the", "a", "an", "of", "about", "what", "why", "when",
    "which", "how", "is", "are", "was", "in", "at", "on", "to", "for", "and", "or",
})
_END = re.compile(r"(иями|ями|ами|ого|его|ому|ему|ыми|ими|ией|иям|иях|ов|ев|ей|ам|ям|ах|ях|ом|ем|"
                  r"ые|ие|ый|ий|ой|ая|яя|ое|ее|ую|юю|их|ых|ия|ию|ии|а|я|о|и|ы|е|у|ю|ь)$")
_NOUN_FORMS = ("", "а", "ы", "и", "е", "у", "ой", "ом", "ов", "ам", "ами", "ах")


def _stem(word: str) -> str:
    stem = _END.sub("", word)
    # For short nouns in -ие/-ия, keep the и (сжатие → сжати*, not сжат*).
    if len(stem) == 4 and word.endswith(("ие", "ия", "ии", "ию")):
        return word[:-1]
    return stem


def title_terms(folded: str) -> list[str]:
    """Conservative second pass for Russian names. Leave identifiers and punctuation literal."""
    if not re.fullmatch(r"[а-яё\s]+", folded):
        return []
    words = folded.split()
    if len(words) > 12:
        return []
    terms = []
    for word in words:
        if word in _FUNCTION and word not in ("не", "без"):
            continue
        stem = _stem(word)
        terms.append(stem if len(stem) >= 5 else word)
    return terms if terms != words and any(len(t) >= 3 for t in terms) else []


def topical_words(query: str, *, evidence: bool, pattern: re.Pattern[str] = _WORD) -> list[str]:
    words = [w for w in pattern.findall(unicodedata.normalize("NFC", query))[:12] if w.strip("_")]
    keep = [w for w in words if w.casefold() not in _FUNCTION or w.casefold() in ("не", "без")
            or (not evidence and w.isascii())]
    return list(dict.fromkeys(keep or words))


def library_terms(query: str, *, evidence: bool = False) -> list[str]:
    """Require every topical term. Never expand arbitrary user input as FTS syntax.

    Keep negations, Latin names and identifiers. Retain the literal term in an OR
    for ranking and to avoid losing exact matches when expanding Russian endings.
    """
    clauses = []
    for literal in topical_words(query, evidence=evidence):
        word = literal.casefold()
        # unicode61 folds case itself, but does not turn ß into ss. Keep the original FTS phrase.
        variants = [literal]
        exact: list[str] = []
        if re.fullmatch("[а-яё]+", word):
            variants = [word]
            stem = _stem(word)
            if len(stem) >= 5 and len(word) > len(stem):
                variants.append(stem)
            elif 3 <= len(stem) <= 4 and stem != word and word[len(stem):] in _NOUN_FORMS:
                # A bare short prefix would confuse плата with плато. Try whole forms only.
                exact = [stem + ending for ending in _NOUN_FORMS if stem + ending != word]
            # unicode61 does not fold Cyrillic ё. Only expand single substitutions.
            base = variants[-1].replace("ё", "е")
            variants.append(base)
            if len(base) >= 3:
                variants.extend(base[:i] + "ё" + base[i + 1:] for i in
                                [j for j, char in enumerate(base) if char == "е"][:3])
        suffix = "" if word in ("не", "без") else "*"
        terms = [f'"{term}"{suffix}' for term in dict.fromkeys(variants)]
        terms.extend(f'"{form}"' for form in exact)
        clauses.append(terms[0] if len(terms) == 1 else "(" + " OR ".join(terms) + ")")
    return list(dict.fromkeys(clauses))


def library_expression(query: str) -> str | None:
    return " AND ".join(library_terms(query)) or None


def id_clause(column: str, only: Collection[str] | None, excluded: Collection[str]) -> tuple[str, list[str]]:
    sql = ''
    params: list[str] = []
    # One bound parameter per set, even for a library-wide permission list.
    if only is not None:
        sql += f" AND {column} IN (SELECT value FROM json_each(?))"
        params.append(json.dumps(list(only)))
    if excluded:
        sql += f" AND {column} NOT IN (SELECT value FROM json_each(?))"
        params.append(json.dumps(list(excluded)))
    return sql, params


def material_scope(only: Collection[str] | None, excluded: Collection[str], folder: str | None,
                   kinds: Collection[str] | None, material: str | None) -> tuple[str, list[str]]:
    """Apply exactly the same restrictions to material labels and fragment matches."""
    sql, params = id_clause("m.id", only, excluded)
    if folder is not None:
        sql += " AND m.folder_id=?"
        params.append(folder)
    if kinds is not None:
        predicate, values = id_clause("m.kind", kinds, ())
        sql += predicate
        params.extend(values)
    if material is not None:
        sql += " AND m.id=?"
        params.append(material)
    return sql, params


def source_rows(conn: sqlite3.Connection, expression: str, limit: int, scope: str, values: list[str], *,
                hidden: Callable[[str, int], bool] | None, diversify: bool, offset: int = 0,
                distinct: bool = False, adjacent: list[str] | None = None) -> list[sqlite3.Row]:
    # Do not cap the candidate cursor: a thousand repetitions or withheld fragments must never
    # push the first eligible source out. Fetch text/snippets only for the winning rowids.
    cursor = conn.execute(
        'SELECT x.rowid AS rid, x.material_id, x.seg FROM fragments_fts '
        'JOIN fragments x ON x.rowid=fragments_fts.rowid JOIN materials m ON m.id=x.material_id '
        f'WHERE fragments_fts MATCH ?{scope} ORDER BY rank,x.rowid', (expression, *values))
    ids = ranked_ids(cursor, limit + offset, diversify=diversify, hidden=hidden, distinct=distinct)
    # Only fall back when the entire result is empty, never at the end of a later page.
    if not ids and adjacent is not None:
        ids = adjacent_evidence(conn, adjacent, limit + offset, scope, values, hidden,
                                diversify=diversify, distinct=distinct)
        expression = adjacent[0]
    return _snippets(conn, expression, ids[offset:], titles_only=distinct)


def ranked_ids(cursor: sqlite3.Cursor, limit: int, *, diversify: bool,
               hidden: Callable[[str, int], bool] | None = None, distinct: bool = False) -> list[int]:
    """Order by the best matching passage of each document, then fill unused slots."""
    primary: list[int] = []
    repeats: list[int] = []
    seen: set[str] = set()
    selected: set[int] = set()
    try:
        for row in cursor:
            owner = row[1]
            if row[0] in selected:
                continue
            if distinct and owner in seen:
                continue
            if hidden and (hidden(owner, row[2]) or (len(row) > 3 and hidden(owner, row[3]))):
                continue
            if diversify and owner in seen:
                if len(repeats) < limit:
                    repeats.append(row[0])
                    selected.add(row[0])
                continue
            seen.add(owner)
            primary.append(row[0])
            selected.add(row[0])
            if len(primary) == limit:
                break
    finally:
        cursor.close()
    return (primary + repeats)[:limit]


def adjacent_evidence(conn: sqlite3.Connection, terms: list[str], limit: int,
                      scope: str, values: list[str], hidden: Callable[[str, int], bool] | None,
                      *, diversify: bool, distinct: bool) -> list[int]:
    """Two topical terms, split across consecutive passages of one allowed source.

    Return the passage containing the first term as an anchor. Both must be visible
    to the agent. Avoid the previous one-word OR fallback on an unrelated document.
    """
    # Unary + keeps rowid out of the join key. Probe the two adjacent ordinals first,
    # then check membership. Otherwise SQLite can probe every second-term hit for every x.
    cursor = conn.execute(
        "SELECT x.rowid,x.material_id,x.seg,y.seg FROM fragments_fts "
        "JOIN fragments x ON x.rowid=fragments_fts.rowid JOIN materials m ON m.id=x.material_id "
        "JOIN fragments y ON y.material_id=x.material_id AND y.ordinal IN (x.ordinal-1,x.ordinal+1) "
        "WHERE fragments_fts MATCH ? AND +y.rowid IN "
        f"(SELECT rowid FROM fragments_fts WHERE fragments_fts MATCH ?){scope} ORDER BY rank,x.rowid",
        (*terms, *values),
    )
    return ranked_ids(cursor, limit, diversify=diversify, hidden=hidden, distinct=distinct)


def _snippets(conn: sqlite3.Connection, expression: str, ids: list[int], *,
              titles_only: bool = False) -> list[sqlite3.Row]:
    if not ids:
        return []
    if titles_only:
        return conn.execute(
            "SELECT x.material_id,x.seg,x.start_ms,x.page,m.title,m.kind,'' AS marked "
            "FROM json_each(?) j JOIN fragments x ON x.rowid=j.value JOIN materials m ON m.id=x.material_id "
            "ORDER BY j.key", (json.dumps(ids),)
        ).fetchall()
    found = conn.execute(
        'SELECT x.rowid AS rid,x.material_id,x.seg,x.start_ms,x.page,m.title,m.kind, '
        "snippet(fragments_fts,0,char(2),char(3),'…',24) AS marked FROM fragments_fts "
        'JOIN fragments x ON x.rowid=fragments_fts.rowid JOIN materials m ON m.id=x.material_id '
        "WHERE fragments_fts MATCH ? AND fragments_fts.rowid IN (SELECT value FROM json_each(?))",
        (expression, json.dumps(ids)))
    by_id = {row['rid']: row for row in found}
    return [by_id[i] for i in ids]
