"""FTS5 search over fragments and blocks (``unicode61 remove_diacritics 2``), plus titles/aliases.

Decks and tests are no part of it (N4-7): left out inside the query, before the ranking's cut.

User input is never passed to FTS5 as query syntax: it is split into word
tokens, each quoted and prefix-matched, all required. Snippets come back as
parts (``text``, ``match``) so a client never has to render HTML.
"""
from __future__ import annotations

import json
import logging
import re
import sqlite3
import unicodedata
from collections.abc import Callable, Collection
from dataclasses import dataclass, field

from ..logsafe import error_note
from ..store.database import KnowledgeDatabase
from .keys import identifiers, search_key
from .names import label_rows
from .source_queries import (
    RankingVersion,
    id_clause,
    library_terms,
    material_scope,
    ranked_ids,
    ranking_version,
    source_rows,
    topical_words,
)

logger = logging.getLogger(__name__)

_TOKEN = re.compile(r"\w+")
_OPEN, _CLOSE = "\x02", "\x03"
MAX_TOKENS = 12
#: The pages (alias ``p``) a wiki search may find.
WIKI_PAGES_ONLY = "p.kind NOT IN ('deck', 'test')"


@dataclass(frozen=True)
class SnippetPart:
    text: str
    match: bool


@dataclass(frozen=True)
class FragmentHit:
    material_id: str
    material_title: str
    material_kind: str
    seg: int
    start_ms: int | None
    page: int | None
    snippet: tuple[SnippetPart, ...]
    adjacent: FragmentHit | None = None
    matched_title: bool = False


def _fragment_hit(row: sqlite3.Row, adjacent: sqlite3.Row | None = None,
                  matched_title: bool = False) -> FragmentHit:
    return FragmentHit(row["material_id"], row["title"], row["kind"], int(row["seg"]), row["start_ms"],
                       row["page"], snippet_parts(row["marked"]),
                       _fragment_hit(adjacent) if adjacent else None, matched_title)


@dataclass(frozen=True)
class BlockHit:
    page_id: str
    page_title: str
    page_kind: str
    block_id: str
    kind: str
    owner: str
    snippet: tuple[SnippetPart, ...]


@dataclass(frozen=True)
class PageHit:
    id: str
    title: str
    kind: str
    matched_alias: str | None


@dataclass(frozen=True)
class SearchResults:
    query: str
    fragments: tuple[FragmentHit, ...] = ()
    blocks: tuple[BlockHit, ...] = ()
    pages: tuple[PageHit, ...] = ()
    #: The full-text index failed (locked or damaged): the results are not "nothing found".
    degraded: bool = False


def fts_query(query: str) -> str | None:
    tokens = _TOKEN.findall(unicodedata.normalize("NFC", query))[:MAX_TOKENS]
    if not tokens:
        return None
    return " ".join(f'"{token}"*' for token in tokens)


def snippet_parts(marked: str) -> tuple[SnippetPart, ...]:
    parts: list[SnippetPart] = []
    for index, piece in enumerate(re.split(f"[{_OPEN}{_CLOSE}]", marked)):
        if piece:
            parts.append(SnippetPart(piece, match=index % 2 == 1))
    return tuple(parts)


@dataclass
class SearchOrder:
    """Ranked identities up to the end of the requested window. No earlier excerpts needed."""

    fragments: list[tuple[str, int, int | None]] = field(default_factory=list)
    blocks: list[tuple[str, str]] = field(default_factory=list)
    pages: list[str] = field(default_factory=list)


def search(db: KnowledgeDatabase, query: str, *, limit: int = 20, only: Collection[str] | None = None,
           excluded: Collection[str] = (), folder: str | None = None, kinds: Collection[str] | None = None,
           material: str | None = None, hidden: Callable[[str, int], bool] | None = None,
           evidence: bool = False, fragment_offset: int = 0, block_offset: int = 0, page_offset: int = 0,
           titles_only: bool = False, ranking: RankingVersion | None = None,
           order: SearchOrder | None = None) -> SearchResults:
    """``only`` / ``excluded``: material and page ids a chat's sources allow (N7-4), applied before the
    ranking cut so a chosen source outside the library's top hits is still found (Q1 n78 M-1)."""
    terms = library_terms(query, evidence=evidence)
    expression = " AND ".join(terms)
    if not expression or limit <= 0:
        return SearchResults(query=query)
    fragment_sql, fragment_params = material_scope(only, excluded, folder, kinds, material)
    block_sql, block_params = id_clause("p.id", only, excluded)
    if folder is not None:
        block_sql += " AND EXISTS(SELECT 1 FROM page_folders pf WHERE pf.page_id=p.id AND pf.folder_id=?)"
        block_params.append(folder)
    if kinds is not None:
        predicate, vals = id_clause("p.kind", kinds, ())
        block_sql += predicate
        block_params.extend(vals)
    if material is not None:
        block_sql += " AND 0"
    diversify = material is None and (only is None or len(only) != 1)
    ranking = ranking or ranking_version()
    with db.read() as connection:
        try:
            fragment_rows = source_rows(
                connection,
                expression,
                limit,
                fragment_sql,
                fragment_params,
                hidden=hidden,
                diversify=diversify,
                ranking=ranking,
                offset=fragment_offset,
                distinct=titles_only,
                adjacent=terms if evidence and 2 <= len(terms) <= 5 else None,
                identifier=query if identifiers(query) else None,
                words=topical_words(query, evidence=evidence), order=order.fragments if order else None,
            )
            block_rows = _blocks(connection, expression, limit, block_sql, block_params,
                                 offset=block_offset, titles_only=titles_only, query=query, ranking=ranking,
                                 order=order)
            # Resolve the literal/inflected fallback on the entire prefix before slicing.
            page_rows = _pages(connection, query, limit + page_offset, block_sql, block_params)
            if order:
                order.pages.extend(p.id for p in page_rows)
            pages = page_rows[page_offset:]
        except sqlite3.OperationalError as error:
            # L1: a broken or busy index used to look exactly like "no matches", with no trace.
            logger.warning("Full-text search failed: %s", error_note(error))
            return SearchResults(query=query, degraded=True)
    return SearchResults(
        query=query,
        fragments=tuple(_fragment_hit(p.row, p.adjacent, p.matched_title) for p in fragment_rows),
        blocks=tuple(
            BlockHit(row["page_id"], row["title"], row["page_kind"], row["block_id"], row["kind"],
                     row["owner"], snippet_parts(row["marked"]))
            for row in block_rows
        ),
        pages=pages,
    )


def _blocks(connection: sqlite3.Connection, expression: str, limit: int, scope: str,
            params: list[str], *, offset: int, titles_only: bool, query: str,
            ranking: RankingVersion, order: SearchOrder | None) -> list[sqlite3.Row]:
    if identifiers(query):
        scope += " AND skaz_identifiers(blocks_fts.text,?)"
        params = [*params, query]
    cursor = connection.execute(
        "SELECT blocks_fts.rowid, p.id, blocks_fts.block_id FROM blocks_fts "
        "JOIN pages p ON p.id=blocks_fts.page_id "
        f"WHERE blocks_fts MATCH ? AND {WIKI_PAGES_ONLY}{scope} ORDER BY rank,blocks_fts.rowid",
        (expression, *params),
    )
    ids = ranked_ids(cursor, limit + offset, diversify=True, distinct=titles_only, ranking=ranking,
                     order=order.blocks if order else None)[offset:]
    if not ids:
        return []
    if titles_only:
        return connection.execute(
            "SELECT b.page_id,b.block_id,p.title,p.kind AS page_kind,b.kind,b.owner,'' AS marked "
            "FROM json_each(?) j JOIN blocks b ON b.rowid=j.value JOIN pages p ON p.id=b.page_id "
            "ORDER BY j.key", (json.dumps(ids),)
        ).fetchall()
    rows = connection.execute(
        "SELECT b.rowid AS rid,b.page_id,b.block_id,p.title,p.kind AS page_kind,b.kind,b.owner, "
        f"snippet(blocks_fts,0,'{_OPEN}','{_CLOSE}','…',24) AS marked "
        "FROM blocks_fts JOIN blocks b ON b.rowid=blocks_fts.rowid JOIN pages p ON p.id=b.page_id "
        "WHERE blocks_fts MATCH ? AND blocks_fts.rowid IN (SELECT value FROM json_each(?))",
        (expression, json.dumps(ids)),
    )
    by_id = {row["rid"]: row for row in rows}
    return [by_id[rid] for rid in ids]


def _pages(connection: sqlite3.Connection, query: str, limit: int, scope: str,
           params: list[str]) -> tuple[PageHit, ...]:
    key = search_key(query.strip())
    # Match all topical words, but rank spellings against the original query before the cut.
    rows, _ = label_rows(
        connection, key,
        "WITH hits AS (SELECT p.id,p.title,p.kind,l.alias, "
        "CASE WHEN l.folded=? THEN (l.alias IS NOT NULL) "
        "WHEN instr(l.folded,?)=1 THEN 2 ELSE 3 END AS priority "
        "FROM {} JOIN pages p ON p.id=l.page_id "
        f"WHERE {{}} AND {WIKI_PAGES_ONLY}{scope}), "
        "ranked AS (SELECT *,row_number() OVER (PARTITION BY id ORDER BY priority,alias) AS pos FROM hits) "
        "SELECT * FROM ranked WHERE pos=1 ORDER BY priority,title COLLATE NOCASE,id LIMIT ?",
        (*params, limit), ranked=True,
    )
    return tuple(PageHit(row["id"], row["title"], row["kind"], row["alias"]) for row in rows)
