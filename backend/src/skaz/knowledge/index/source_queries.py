"""Rank source evidence inside the requested scope; a source gets one turn before repeats."""
from __future__ import annotations

import json
import os
import re
import sqlite3
import unicodedata
from collections.abc import Callable, Collection, Generator, Iterable
from dataclasses import dataclass
from typing import Literal

RankingVersion = Literal["legacy", "rounds-v2"]


def ranking_version() -> RankingVersion:
    """Internal rollback of repeat ordering only. Unknown values keep the current policy."""
    return "legacy" if os.environ.get("SKAZ_MATERIAL_RANKING") == "legacy" else "rounds-v2"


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
_NOUN_FORMS = ("", "а", "я", "ы", "и", "е", "у", "ю", "ь", "ой", "ом", "ов", "ам", "ами", "ах")
_ADJECTIVE_FORMS = ("ый", "ая", "ое", "ые", "ого", "ому", "ым", "ых", "ыми", "ой", "ую", "ом")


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


def word_key(word: str) -> str:
    """One key for the endings of a word, to compare vocabulary. Codes and numbers stay exact."""
    word = word.casefold().replace("ё", "е")
    if re.fullmatch("[а-я]+", word):
        # «студии» keeps an и in the search stem and «студий» does not. One word needs one key.
        stem = _stem(word)
        stem = stem.removesuffix("и") if len(stem) > 4 else stem
        return stem if len(stem) >= 3 else word
    if len(word) > 3 and re.fullmatch("[a-z]+", word) and word.endswith("s") and not word.endswith("ss"):
        return word[:-3] + "y" if word.endswith("ies") else word[:-1]
    return word


def name_forms(folded: str) -> tuple[list[str], list[list[str]]]:
    """In a multiword name keep alternate inflections alongside the literal title.

    The short stem alone is not evidence. Anchor on a second substantial term and
    require the short adjective with one of its complete endings before applying LIMIT.
    """
    words = folded.split()
    if (not 2 <= len(words) <= 5 or not re.fullmatch(r"[а-яё\s]+", folded)
            or any(word in _FUNCTION for word in words)):
        return [], []
    terms, forms = [], []
    for word in words:
        root = _stem(word)
        if 3 <= len(root) <= 4 and word[len(root):] in _ADJECTIVE_FORMS:
            terms.append(root)
            forms.append([root + end for end in _ADJECTIVE_FORMS])
        else:
            terms.append(root if len(root) >= 5 else word)
    return (terms, forms) if forms and any(len(t) >= 5 for t in terms) else ([], [])


def is_function_word(word: str) -> bool:
    """Prepositions and question words. A negation changes what is looked for, so it is not one."""
    return word.casefold() in _FUNCTION and word.casefold() not in ("не", "без")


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
        literal = literal.replace("Ё", "Е").replace("ё", "е")
        word = literal.casefold()
        # unicode61 folds case itself, but does not turn ß into ss. Keep the original FTS phrase.
        variants = [literal]
        exact: list[str] = []
        if re.fullmatch("[а-яё]+", word):
            variants = [word]
            stem = _stem(word)
            if len(stem) >= 5 and len(word) > len(stem):
                variants.append(stem)
            elif 3 <= len(stem) <= 4 and stem != word:
                # A bare short prefix would confuse плата with плато. Try whole forms only.
                ending = word[len(stem):]
                if ending in _NOUN_FORMS:
                    exact.extend(stem + form for form in _NOUN_FORMS if form != ending)
                if ending in _ADJECTIVE_FORMS:
                    exact.extend(stem + form for form in _ADJECTIVE_FORMS if form != ending)
        suffix = "" if word in ("не", "без") or word.isdecimal() else "*"
        terms = [f'"{term}"{suffix}' for term in dict.fromkeys(variants)]
        terms.extend(f'"{form}"' for form in dict.fromkeys(exact))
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


@dataclass(frozen=True)
class Passage:
    row: sqlite3.Row
    adjacent: sqlite3.Row | None = None
    matched_title: bool = False


def _rounds(candidates: Iterable[sqlite3.Row], limit: int, diversify: bool,
            distinct: bool, ranking: RankingVersion) -> list[sqlite3.Row]:
    """First hit per owner, then repeat in rounds or in original rank order (legacy)."""
    by_owner: dict[str, list[sqlite3.Row]] = {}
    repeats: list[sqlite3.Row] = []
    selected: set[int] = set()
    for row in candidates:
        owner = row[1]
        if row[0] in selected or (distinct and owner in by_owner):
            continue
        bucket = by_owner.setdefault(owner if diversify or distinct else "", [])
        if bucket and diversify and ranking == "legacy":
            if len(repeats) < limit:
                repeats.append(row)
                selected.add(row[0])
            continue
        if len(bucket) >= limit:
            continue
        bucket.append(row)
        selected.add(row[0])
        if len(by_owner) == limit or (not diversify and len(selected) == limit):
            break
    if repeats:
        return ([group[0] for group in by_owner.values()] + repeats)[:limit]
    result: list[sqlite3.Row] = []
    pending = list(by_owner.values())
    round_index = 0
    while pending:
        following = []
        for group in pending:
            result.append(group[round_index])
            if len(result) == limit:
                return result
            if len(group) > round_index + 1:
                following.append(group)
        pending = following
        round_index += 1
    return result


def ranked_ids(cursor: sqlite3.Cursor, limit: int, *, diversify: bool,
               ranking: RankingVersion, distinct: bool = False,
               order: list[tuple[str, str]] | None = None) -> list[int]:
    try:
        ranked = _rounds(cursor, limit, diversify, distinct, ranking)
        if order is not None:
            order.extend((r[1], r[2]) for r in ranked)
        return [r[0] for r in ranked]
    finally:
        cursor.close()


def _evidence(conn: sqlite3.Connection, expression: str, scope: str, values: list[str],
              hidden: Callable[[str, int], bool] | None, terms: list[str],
              words: list[str], identifier: str | None) -> Generator[sqlite3.Row, None, None]:
    # Do not cap candidates before exclusions or title grouping. Load excerpts for the winners only.
    direct_check = " AND skaz_identifiers(x.text,?)" if identifier else ""
    arguments = [*values, identifier] if identifier else values
    sql = ("SELECT x.rowid,x.material_id,x.seg FROM fragments_fts "
           "JOIN fragments x ON x.rowid=fragments_fts.rowid JOIN materials m ON m.id=x.material_id "
           f"WHERE fragments_fts MATCH ?{scope}{direct_check} ORDER BY rank,x.rowid")
    direct: set[int] = set()
    for row in conn.execute(sql, (expression, *arguments)):
        if hidden is None or not hidden(row[1], row[2]):
            if not terms:
                yield row
                continue
            direct.add(row[0])
            yield row
    if not terms:
        return
    # Match both sides of each split, including when another source has a single-passage hit.
    # Unary + keeps rowid out of the join key. Probe the two adjacent ordinals first.
    # Every partition with the first term anchored on x. The other terms may have been
    # asked in a different order. The caller limits this to five terms (fifteen partitions).
    pair_check = " AND skaz_identifiers(x.text || ' ' || y.text,?)" if identifier else ""
    pairs_seen: set[tuple[int, int]] = set()
    for mask in range(1, (1 << len(terms)) - 1, 2):
        left = " AND ".join(term for i, term in enumerate(terms) if mask & (1 << i))
        right = " AND ".join(term for i, term in enumerate(terms) if not mask & (1 << i))
        pairs = conn.execute(
            "SELECT x.rowid,x.material_id,x.seg,y.rowid,y.seg,? AS lhs,? AS rhs FROM fragments_fts "
            "JOIN fragments x ON x.rowid=fragments_fts.rowid JOIN materials m ON m.id=x.material_id "
            "JOIN fragments y ON y.material_id=x.material_id AND y.ordinal IN (x.ordinal-1,x.ordinal+1) "
            "WHERE fragments_fts MATCH ? AND +y.rowid IN "
            f"(SELECT rowid FROM fragments_fts WHERE fragments_fts MATCH ?){scope}{pair_check} "
            "ORDER BY rank,x.rowid,y.ordinal",
            (left, right, left, right, *arguments),
        )
        for row in pairs:
            if row[0] in direct or row[3] in direct:
                continue
            if hidden and (hidden(row[1], row[2]) or hidden(row[1], row[4])):
                continue
            pair = (min(row[0], row[3]), max(row[0], row[3]))
            if pair in pairs_seen:
                continue
            pairs_seen.add(pair)
            yield row
    if identifier or direct or len(words) != len(terms):
        return
    # The missing word may be in the title. Label the match rather than inventing a quote.
    for i, word in enumerate(words):
        if len(word) < 3:
            continue
        other = " AND ".join(terms[:i] + terms[i+1:])
        for row in conn.execute(
            "SELECT x.rowid,x.material_id,x.seg,NULL,NULL,? AS lhs,NULL AS rhs,skaz_fold(m.title) AS label "
            "FROM fragments_fts "
            "JOIN fragments x ON x.rowid=fragments_fts.rowid JOIN materials m ON m.id=x.material_id "
            f"WHERE fragments_fts MATCH ?{scope} AND instr(skaz_fold(m.title),?) "
            "ORDER BY rank,x.rowid",
            (other, other, *values, word.casefold().replace("ё", "е")),
        ):
            if all(token.casefold().replace("ё", "е") in row["label"] for token in words):
                continue
            if not hidden or not hidden(row[1], row[2]):
                yield row


def source_rows(conn: sqlite3.Connection, expression: str, limit: int, scope: str, values: list[str], *,
                hidden: Callable[[str, int], bool] | None, diversify: bool, ranking: RankingVersion,
                offset: int = 0, distinct: bool = False, adjacent: list[str] | None = None,
                words: list[str] | None = None, identifier: str | None = None,
                order: list[tuple[str, int, int | None]] | None = None) -> list[Passage]:
    candidates = _evidence(conn, expression, scope, values, hidden, adjacent or [], words or [], identifier)
    try:
        ranked = _rounds(candidates, limit + offset, diversify, distinct, ranking)
        if order is not None:
            # Reuse the ranked prefix for cursor verification without loading older snippets.
            order.extend((r[1], r[2], r[4] if len(r) > 3 else None) for r in ranked)
        rows = ranked[offset:]
    finally:
        candidates.close()
    # Batch by actual matching expression. A split hit has two independently addressable snippets.
    excerpts: dict[str, set[int]] = {}
    keys = []
    for row in rows:
        phrase = expression if len(row) == 3 else row[5]
        excerpts.setdefault(phrase, set()).add(row[0])
        pair = None
        if not distinct and len(row) > 3 and row[3] is not None:
            excerpts.setdefault(row[6], set()).add(row[3])
            pair = (row[6], row[3])
        keys.append(((phrase, row[0]), pair, len(row) > 3 and row[3] is None))
    lookup = {}
    for term, rowids in excerpts.items():
        ids = list(rowids)
        snippets = _snippets(conn, term, ids, titles_only=distinct)
        lookup.update({(term, rid): item for rid, item in zip(ids, snippets, strict=True)})
    return [Passage(lookup[key], lookup[second] if second else None, title) for key, second, title in keys]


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
