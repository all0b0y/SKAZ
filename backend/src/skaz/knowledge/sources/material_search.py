"""⌘K over materials and the per-section counts (API-B2 §1.2).

Material titles are searched before file, author, URL, publication and type fields.
The returned field tells callers when there is no passage to quote. The counts
are totals per ⌘K section, not the length of the returned lists:

* ``wiki`` — pages whose title/alias or text matches;
* ``materials`` — materials whose title or text matches;
* ``chats`` — chats whose title or messages contain every word (the chat list
  itself is ``GET /kb/chats?q=``, area C1).
"""
from __future__ import annotations

import json
import logging
import re
import sqlite3
import unicodedata
from collections.abc import Callable, Collection
from dataclasses import dataclass

from ..index.keys import identifiers, search_key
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
    matched_field: str = "title"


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


def _metadata_rows(conn: sqlite3.Connection, key: str, scope: str, params: list[str],
                   limit: int, already: list[str]) -> list[sqlite3.Row]:
    # Only query the approved fields. In particular never search local paths or raw origin JSON.
    by_date = re.fullmatch(r"[0-9]{4}(?:-[0-9]{2}(?:-[0-9]{2})?)?", key)
    dates = "LEFT JOIN material_publications pub ON pub.material_id=m.id " if by_date else ""
    cases = ["WHEN m.kind=?1 THEN 'kind'"]
    if by_date:
        cases.append("WHEN pub.publication_date LIKE ?1||'%' THEN 'publication_date'")
        if len(key) == 4:
            cases.append("WHEN CAST(?1 AS INT) BETWEEN pub.year AND coalesce(pub.year_end,pub.year) "
                         "THEN 'year'")
        elif len(key) == 7:
            cases.append("WHEN pub.year=substr(?1,1,4) AND pub.month=substr(?1,6,2) THEN 'month'")
    else:
        scope += " AND (m.origin IS NOT NULL OR m.kind=?1)"
    if len(key) >= 2:
        for field in ("file_name", "author", "authors", "url"):
            column = f"json_extract(m.origin,'$.{field}')"
            bound = f" AND skaz_identifiers({column},?1)" if identifiers(key) else ""
            cases.append(f"WHEN {column} IS NOT NULL AND instr(skaz_fold({column}),?1){bound} THEN '{field}'")
    if already:
        scope += " AND m.id NOT IN (SELECT value FROM json_each(?))"
        params = [*params, json.dumps(already)]
    return conn.execute(
        f"SELECT m.id,m.title,m.kind,m.folder_id,m.created_at,f.name AS folder_name, "
        f"CASE {' '.join(cases)} END AS matched_field "
        f"FROM materials m JOIN folders f ON f.id=m.folder_id {dates}"
        f"WHERE 1{scope} AND matched_field IS NOT NULL ORDER BY m.created_at DESC,m.rowid DESC LIMIT ?",
        (key, *params, limit),
    ).fetchall()


def _title_rows(db: KnowledgeDatabase, query: str, limit: int, scope: str,
                params: list[str]) -> tuple[list[sqlite3.Row], list[str]]:
    words = tokens(query)
    if not words:
        return [], []
    key = search_key(query.strip())
    with db.read() as connection:
        rows, matched = label_rows(
            connection, key,
            "SELECT m.id,m.title,m.kind,m.folder_id,m.created_at,f.name AS folder_name,"
            "'title' AS matched_field, "
            "(l.folded=?) AS exact, (instr(l.folded,?)=1) AS prefix "
            "FROM {} JOIN materials m ON m.id=l.material_id JOIN folders f ON f.id=m.folder_id "
            f"WHERE {{}}{scope} ORDER BY exact DESC,prefix DESC,m.created_at DESC,m.rowid DESC LIMIT ?",
            (*params, limit), ranked=True, words=words
        )
        if len(rows) < limit:
            rows.extend(_metadata_rows(connection, key, scope, params, limit - len(rows),
                                       [r["id"] for r in rows]))
        return rows, matched


def agent_titles(db: KnowledgeDatabase, query: str, *, limit: int, only: Collection[str] | None,
                 excluded: Collection[str], folder: str | None, kinds: Collection[str] | None,
                 material: str | None, visible: Callable[[str], bool]) -> list[dict[str, str]]:
    """Never invent a passage for a match in a title or metadata."""
    scope, params = material_scope(only, excluded, folder, kinds, material)
    take = limit
    while True:
        rows, _ = _title_rows(db, query, take, scope, params)
        hits = [{"id": r["id"], "title": r["title"], "kind": r["kind"],
                 **({"matched_field": r["matched_field"]} if r["matched_field"] != "title" else {})}
                for r in rows if visible(r["id"])]
        if len(hits) >= limit or len(rows) < take:
            return hits[:limit]
        take *= 2


def search_materials(db: KnowledgeDatabase, query: str, *, limit: int) -> tuple[list[MaterialHit], set[str]]:
    """Rank exact and prefix hits first. Only COUNT_CAP IDs are needed by the counters."""
    matched, words = _title_rows(db, query, max(limit, COUNT_CAP), "", [])
    hits = [MaterialHit(row["id"], row["title"], row["kind"], row["folder_id"], row["folder_name"],
                        row["created_at"], title_snippet(row["title"], words),
                        row["matched_field"]) for row in matched[:limit]]
    return hits, {row["id"] for row in matched}


def _distinct(connection: sqlite3.Connection, sql: str, parameters: tuple[object, ...]) -> set[str]:
    try:
        return {row[0] for row in connection.execute(sql, parameters)}
    except sqlite3.OperationalError as error:
        logger.warning("Search count failed: %s", error_note(error))
        return set()


def _page_titles(connection: sqlite3.Connection, query: str) -> set[str]:
    """Use the same title and alias matches as the ranked page search."""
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
        strict = bool(identifiers(query))
        fragment_check = " AND skaz_identifiers(fragments_fts.text,?)" if strict else ""
        block_check = " AND skaz_identifiers(blocks_fts.text,?)" if strict else ""
        params = (expression, query, COUNT_CAP) if strict else (expression, COUNT_CAP)
        fragment_materials = _distinct(
            connection, "SELECT DISTINCT material_id FROM fragments_fts "
            f"WHERE fragments_fts MATCH ?{fragment_check} LIMIT ?", params)
        block_pages = _distinct(
            connection,
            "SELECT DISTINCT blocks_fts.page_id FROM blocks_fts JOIN pages p ON p.id = blocks_fts.page_id "
            f"WHERE blocks_fts MATCH ? AND {WIKI_PAGES_ONLY}{block_check} LIMIT ?", params)
        chats = _distinct(
            connection, "SELECT DISTINCT chat_id FROM chat_fts WHERE chat_fts MATCH ? AND chat_id<>? LIMIT ?",
            (chat_expression, WIKI_STUDY_CHAT_ID, COUNT_CAP),
        )
    return SearchCounts(
        wiki=min(COUNT_CAP, len(page_ids | block_pages)),
        materials=min(COUNT_CAP, len(material_titles | fragment_materials)),
        chats=len(chats),
    )
