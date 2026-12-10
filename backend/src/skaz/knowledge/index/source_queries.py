"""Rank source evidence inside the requested scope; a source gets one turn before repeats."""
from __future__ import annotations

import re
import sqlite3
import unicodedata
from collections.abc import Callable, Collection

# Question words and function words contribute no topical evidence. Prefixes cover case/number
# endings in Russian without changing the stored text (all snippets remain verbatim).
_WORD = re.compile(r"[^\W_]+", re.UNICODE)
_FUNCTION = frozenset({
    "и", "или", "а", "в", "во", "к", "по", "из", "на", "от", "с", "со", "чем", "что", "чего",
    "как", "какой", "какая", "какое", "какие", "каких", "для", "это", "этот", "этой", "эти",
    "при", "за", "у", "не", "о", "об", "без", "же", "ли", "бы", "он", "она", "они", "мы",
    "где", "когда", "почему", "зачем", "между", "который", "которые", "можно", "нужно",
    "расскажи", "объясни", "обсуждали", "the", "a", "an", "of", "about", "what", "why", "when",
    "which", "how", "is", "are", "was", "in", "at", "on", "to", "for", "and", "or",
})
_END = re.compile(r"(иями|ями|ами|ого|его|ому|ему|ыми|ими|ией|иям|иях|ов|ев|ей|ам|ям|ах|ях|ом|ем|"
                  r"ые|ие|ый|ий|ой|ая|яя|ое|ее|ую|юю|их|ых|ия|ию|ии|а|я|о|и|ы|е|у|ю|ь)$")


def evidence_expression(query: str) -> str | None:
    words = _WORD.findall(unicodedata.normalize('NFC', query).casefold())
    terms: list[str] = []
    for word in (w for w in words if w not in _FUNCTION):
        stem = _END.sub('', word) if re.fullmatch('[а-яё]+', word) else word
        terms.append(stem if len(stem) >= 3 else word)
    unique = list(dict.fromkeys(terms or words))[:16]
    return ' OR '.join(f'"{word}"*' for word in unique) or None


def id_clause(column: str, only: Collection[str] | None, excluded: Collection[str]) -> tuple[str, list[str]]:
    sql = ''
    params: list[str] = []
    if only is not None:
        sql += f" AND {column} IN ({','.join('?' for _ in only) or 'NULL'})"
        params.extend(only)
    if excluded:
        sql += f" AND {column} NOT IN ({','.join('?' for _ in excluded)})"
        params.extend(excluded)
    return sql, params


def source_rows(conn: sqlite3.Connection, expression: str, limit: int, scope: str, values: list[str], *,
                hidden: Callable[[str, int], bool] | None, diversify: bool) -> list[sqlite3.Row]:
    # Do not cap the candidate cursor: a thousand repetitions or withheld fragments must never
    # push the first eligible source out. Fetch text/snippets only for the winning rowids.
    cursor = conn.execute(
        'SELECT x.rowid AS rid, x.material_id, x.seg FROM fragments_fts '
        'JOIN fragments x ON x.rowid=fragments_fts.rowid JOIN materials m ON m.id=x.material_id '
        f'WHERE fragments_fts MATCH ?{scope} ORDER BY rank', (expression, *values))
    primary: list[int] = []
    repeats: list[int] = []
    seen: set[str] = set()
    try:
        for row in cursor:
            mid = row['material_id']
            if hidden and hidden(mid, row['seg']):
                continue
            if diversify and mid in seen:
                if len(repeats) < limit:
                    repeats.append(row['rid'])
                continue
            seen.add(mid)
            primary.append(row['rid'])
            if len(primary) == limit:
                break
    finally:
        cursor.close()
    ids = (primary + repeats)[:limit]
    if not ids:
        return []
    found = conn.execute(
        'SELECT x.rowid AS rid,x.material_id,x.seg,x.start_ms,x.page,m.title,m.kind, '
        "snippet(fragments_fts,0,char(2),char(3),'…',24) AS marked FROM fragments_fts "
        'JOIN fragments x ON x.rowid=fragments_fts.rowid JOIN materials m ON m.id=x.material_id '
        f"WHERE fragments_fts MATCH ? AND fragments_fts.rowid IN ({','.join('?' for _ in ids)})",
        (expression, *ids))
    by_id = {row['rid']: row for row in found}
    return [by_id[i] for i in ids]
