"""FTS5 search over fragments and blocks (``unicode61 remove_diacritics 2``), plus titles/aliases.

Decks and tests are no part of it (N4-7): left out inside the query, before the ranking's cut.

User input is never passed to FTS5 as query syntax: it is split into word
tokens, each quoted and prefix-matched, all required. Snippets come back as
parts (``text``, ``match``) so a client never has to render HTML.
"""
from __future__ import annotations

import logging
import re
import sqlite3
import unicodedata
from collections.abc import Callable, Collection
from dataclasses import dataclass

from ..logsafe import error_note
from ..markdown.text import name_key
from ..store.database import KnowledgeDatabase
from .source_queries import evidence_expression, id_clause, source_rows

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


def search(db: KnowledgeDatabase, query: str, *, limit: int = 20, only: Collection[str] | None = None,
           excluded: Collection[str] = (), folder: str | None = None, kinds: Collection[str] | None = None,
           material: str | None = None, hidden: Callable[[str, int], bool] | None = None,
           evidence: bool = False) -> SearchResults:
    """``only`` / ``excluded``: material and page ids a chat's sources allow (N7-4), applied before the
    ranking cut so a chosen source outside the library's top hits is still found (Q1 n78 M-1)."""
    expression = fts_query(query)
    if expression is None:
        return SearchResults(query=query)
    fragment_sql, fragment_params = id_clause("m.id", only, excluded)
    block_sql, block_params = id_clause("p.id", only, excluded)
    if folder is not None:
        fragment_sql += " AND m.folder_id=?"
        fragment_params.append(folder)
        block_sql += " AND EXISTS(SELECT 1 FROM page_folders pf WHERE pf.page_id=p.id AND pf.folder_id=?)"
        block_params.append(folder)
    if kinds is not None:
        for col, params in (("m.kind", fragment_params), ("p.kind", block_params)):
            predicate, vals = id_clause(col, kinds, ())
            if col == "m.kind":
                fragment_sql += predicate
            else:
                block_sql += predicate
            params.extend(vals)
    if material is not None:
        fragment_sql += " AND m.id=?"
        fragment_params.append(material)
        block_sql += " AND 0"
    with db.read() as connection:
        try:
            fragment_rows = source_rows(
                connection,
                (evidence_expression(query) if evidence else None) or expression,
                limit,
                fragment_sql,
                fragment_params,
                hidden=hidden,
                diversify=evidence and material is None and (only is None or len(only) != 1),
            )
            block_rows = connection.execute(
                "SELECT blocks_fts.page_id AS page_id, blocks_fts.block_id AS block_id, "
                f"snippet(blocks_fts, 0, '{_OPEN}', '{_CLOSE}', '…', 24) AS marked, "
                "p.title AS title, p.kind AS page_kind, b.kind AS kind, b.owner AS owner "
                "FROM blocks_fts JOIN pages p ON p.id = blocks_fts.page_id "
                "JOIN blocks b ON b.page_id = blocks_fts.page_id AND b.block_id = blocks_fts.block_id "
                f"WHERE blocks_fts MATCH ? AND {WIKI_PAGES_ONLY}{block_sql} ORDER BY rank LIMIT ?",
                (expression, *block_params, limit),
            ).fetchall()
        except sqlite3.OperationalError as error:
            # L1: a broken or busy index used to look exactly like "no matches", with no trace.
            logger.warning("Full-text search failed: %s", error_note(error))
            return SearchResults(query=query, degraded=True)
        pages = _pages(connection, query, limit, block_sql, block_params)
    return SearchResults(
        query=query,
        fragments=tuple(
            FragmentHit(row["material_id"], row["title"], row["kind"], int(row["seg"]), row["start_ms"],
                        row["page"], snippet_parts(row["marked"]))
            for row in fragment_rows
        ),
        blocks=tuple(
            BlockHit(row["page_id"], row["title"], row["page_kind"], row["block_id"], row["kind"],
                     row["owner"], snippet_parts(row["marked"]))
            for row in block_rows
        ),
        pages=pages,
    )


def _pages(connection: sqlite3.Connection, query: str, limit: int, scope: str,
           params: list[str]) -> tuple[PageHit, ...]:
    key = name_key(query.strip())
    if not key:
        return ()
    hits: dict[str, PageHit] = {}
    for row in connection.execute(
        "SELECT p.id, p.title, p.kind FROM pages p "
        f"WHERE {WIKI_PAGES_ONLY}{scope} ORDER BY p.title COLLATE NOCASE",
        params,
    ):
        if key in name_key(row["title"]):
            hits[row["id"]] = PageHit(row["id"], row["title"], row["kind"], None)
    for row in connection.execute(
        "SELECT p.id, p.title, p.kind, a.alias, a.alias_key FROM aliases a JOIN pages p ON p.id = a.page_id "
        f"WHERE {WIKI_PAGES_ONLY}{scope}", params
    ):
        if key in row["alias_key"] and row["id"] not in hits:
            hits[row["id"]] = PageHit(row["id"], row["title"], row["kind"], row["alias"])
    return tuple(list(hits.values())[:limit])
