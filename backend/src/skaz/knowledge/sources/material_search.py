"""⌘K over materials and the per-section counts (API-B2 §1.2).

Materials are found by title: every word of the query must occur in the
title (case- and NFC-insensitive), shown with the matches marked. The counts
are totals per ⌘K section, not the length of the returned lists:

* ``wiki`` — pages whose title/alias or text matches;
* ``materials`` — materials whose title or text matches;
* ``chats`` — chats whose title or messages contain every word (the chat list
  itself is ``GET /kb/chats?q=``, area C1).
"""
from __future__ import annotations

import logging
import re
import sqlite3
import unicodedata
from collections.abc import Callable, Collection
from dataclasses import dataclass

from ..index.keys import search_key
from ..index.names import label_rows
from ..index.search import WIKI_PAGES_ONLY, SnippetPart, fts_query
from ..index.source_queries import library_expression, material_scope
from ..logsafe import error_note
from ..store.database import KnowledgeDatabase
from ..store.schema.chats import WIKI_STUDY_CHAT_ID

logger = logging.getLogger(__name__)

_TOKEN = re.compile(r"\w+")
MAX_TOKENS = 12
#: Counting stops here (the UI shows a lower bound for capped totals).
COUNT_CAP = 1000


@dataclass(frozen=True)
class MaterialHit:
    id: str
    title: str
    kind: str
    folder_id: str
    folder_name: str
    created_at: str
    snippet: tuple[SnippetPart, ...]


@dataclass(frozen=True)
class SearchCounts:
    wiki: int
    materials: int
    chats: int


def tokens(query: str) -> list[str]:
    return [search_key(token) for token in _TOKEN.findall(unicodedata.normalize("NFC", query))[:MAX_TOKENS]]


def title_snippet(title: str, words: list[str]) -> tuple[SnippetPart, ...]:
    """The title split into parts, with every occurrence of a query word marked."""
    folded = search_key(title)
    if len(folded) != len(title):  # casefold changed the length (e.g. "ß"): no safe offsets
        return (SnippetPart(title, False),)
    marked = [False] * len(title)
    for word in words:
        for match in re.finditer(re.escape(word), folded):
            for index in range(match.start(), match.end()):
                marked[index] = True
    parts: list[SnippetPart] = []
    start = 0
    for index in range(1, len(title) + 1):
        if index == len(title) or marked[index] != marked[start]:
            parts.append(SnippetPart(title[start:index], marked[start]))
            start = index
    return tuple(parts)


def _title_rows(db: KnowledgeDatabase, query: str, limit: int, scope: str,
                params: list[str]) -> tuple[list[sqlite3.Row], list[str]]:
    words = tokens(query)
    if not words:
        return [], []
    key = search_key(query.strip())
    with db.read() as connection:
        return label_rows(
            connection, key,
            "SELECT m.id,m.title,m.kind,m.folder_id,m.created_at,f.name AS folder_name, "
            "(l.folded=?) AS exact, (instr(l.folded,?)=1) AS prefix "
            "FROM {} JOIN materials m ON m.id=l.material_id JOIN folders f ON f.id=m.folder_id "
            f"WHERE {{}}{scope} ORDER BY exact DESC,prefix DESC,m.created_at DESC,m.rowid DESC LIMIT ?",
            (*params, limit), ranked=True, words=words
        )


def agent_titles(db: KnowledgeDatabase, query: str, *, limit: int, only: Collection[str] | None,
                 excluded: Collection[str], folder: str | None, kinds: Collection[str] | None,
                 material: str | None, visible: Callable[[str], bool]) -> list[dict[str, str]]:
    """Material names only. Never invent a passage for a match in a title."""
    scope, params = material_scope(only, excluded, folder, kinds, material)
    take = limit
    while True:
        rows, _ = _title_rows(db, query, take, scope, params)
        hits = [{"id": r["id"], "title": r["title"], "kind": r["kind"]} for r in rows if visible(r["id"])]
        if len(hits) >= limit or len(rows) < take:
            return hits[:limit]
        take *= 2


def search_materials(db: KnowledgeDatabase, query: str, *, limit: int) -> tuple[list[MaterialHit], set[str]]:
    """Rank exact and prefix hits first. Only COUNT_CAP IDs are needed by the counters."""
    matched, words = _title_rows(db, query, max(limit, COUNT_CAP), "", [])
    hits = [MaterialHit(row["id"], row["title"], row["kind"], row["folder_id"], row["folder_name"],
                        row["created_at"], title_snippet(row["title"], words)) for row in matched[:limit]]
    return hits, {row["id"] for row in matched}


def _distinct(connection: sqlite3.Connection, sql: str, parameters: tuple[object, ...]) -> set[str]:
    try:
        return {row[0] for row in connection.execute(sql, parameters)}
    except sqlite3.OperationalError as error:
        logger.warning("Search count failed: %s", error_note(error))
        return set()


def _page_titles(connection: sqlite3.Connection, query: str) -> set[str]:
    """Pages whose title or alias contains the query (the rule of the index search's page hits)."""
    rows, _ = label_rows(
        connection, search_key(query.strip()),
        "SELECT DISTINCT p.id FROM {} JOIN pages p ON p.id=l.page_id "
        f"WHERE {{}} AND {WIKI_PAGES_ONLY} LIMIT ?", (COUNT_CAP,)
    )
    return {row[0] for row in rows}


def counts(db: KnowledgeDatabase, query: str, *, material_titles: set[str]) -> SearchCounts:
    """Totals per ⌘K section. ``material_titles``: materials already found by title."""
    chat_expression = fts_query(query)
    expression = library_expression(query)
    if chat_expression is None or expression is None:
        return SearchCounts(0, 0, 0)
    with db.read() as connection:
        page_ids = _page_titles(connection, query)
        fragment_materials = _distinct(
            connection, "SELECT DISTINCT material_id FROM fragments_fts WHERE fragments_fts MATCH ? LIMIT ?",
            (expression, COUNT_CAP))
        block_pages = _distinct(
            connection,
            "SELECT DISTINCT blocks_fts.page_id FROM blocks_fts JOIN pages p ON p.id = blocks_fts.page_id "
            f"WHERE blocks_fts MATCH ? AND {WIKI_PAGES_ONLY} LIMIT ?",
            (expression, COUNT_CAP))
        chats = _distinct(
            connection, "SELECT DISTINCT chat_id FROM chat_fts WHERE chat_fts MATCH ? AND chat_id<>? LIMIT ?",
            (chat_expression, WIKI_STUDY_CHAT_ID, COUNT_CAP),
        )
    return SearchCounts(
        wiki=min(COUNT_CAP, len(page_ids | block_pages)),
        materials=min(COUNT_CAP, len(material_titles | fragment_materials)),
        chats=len(chats),
    )
