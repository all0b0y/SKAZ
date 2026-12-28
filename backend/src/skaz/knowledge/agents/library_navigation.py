"""Scoped passage scans and wiki traversal. No paths or executables in the tool interface."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from collections import Counter
from collections.abc import Callable, Iterator
from typing import Any

import re2
from cryptography.fernet import Fernet, InvalidToken

from ..index.search import WIKI_PAGES_ONLY
from ..index.source_queries import id_clause, material_scope
from ..library.layout import STUDY_KINDS
from ..markdown.text import format_timestamp
from ..service import KnowledgeService
from ..wiki.graph import GraphIndex
from .tools import (
    DEFAULT_MAX_OUTPUT_BYTES,
    SOURCE_FILTER,
    GrepArgs,
    NeighborsArgs,
    ReadPageArgs,
    ToolInputError,
    _allowed,
    _folder,
    _Hidden,
    _marker,
    _page,
    _page_key,
    _position,
    render,
    size,
)

# Resume by indexed, stable passage keys. Reindexing a source can move all its SQLite rowids.
# Never expose the keys of skipped sources (including hidden ones).
_CURSORS = Fernet(Fernet.generate_key())
_SCAN_SECONDS = 7.0
_BATCH = 512
#: Once one source has filled its share of a page, look this long for others before returning to it.
_OTHERS_SECONDS = 2.0
#: Sources a cursor can come back to. More would make it needlessly long for the agent.
_MAX_WAITING = 3
_FOLD = str.maketrans({"ё": "е", "Ё": "Е", "\u0301": None, "\u0341": None})


def _fold(text: str) -> str:
    if text.isascii():
        return text
    return text.replace("ё", "е").replace("Ё", "Е").replace("\u0301", "").replace("\u0341", "")


def _matcher(args: GrepArgs) -> Callable[[str], tuple[int, int] | None]:
    pattern = _fold(args.pattern) if args.normalize else args.pattern
    if not pattern:
        raise ToolInputError("The normalized pattern is empty.")
    if args.regex:
        options = re2.Options()
        options.log_errors = False
        options.case_sensitive = args.case_sensitive
        options.max_mem = 4 * 1024 * 1024
        try:
            compiled = re2.compile(pattern, options=options)
        except re2.error as error:
            raise ToolInputError("Invalid or unsupported RE2 pattern. Try a simpler expression.") from error
    elif not args.case_sensitive:
        pattern = pattern.casefold()

    def find(text: str) -> tuple[int, int] | None:
        subject = _fold(text) if args.normalize else text
        if args.regex:
            match = compiled.search(subject)
            if match is None:
                return None
            start, end = match.span()
        else:
            if not args.case_sensitive:
                subject = subject.casefold()
            start = subject.find(pattern)
            if start == -1:
                return None
            end = start + len(pattern)
        if len(subject) == len(text):
            return start, end
        # Stress removal and case folding can change character offsets. Only map a matching row.
        pos = 0
        left = len(text)
        for i, char in enumerate(text):
            if pos >= end:
                return min(left, i), i
            value = char.translate(_FOLD) if args.normalize else char
            pos += len(value.casefold() if not args.regex and not args.case_sensitive else value)
            if pos > start and left == len(text):
                left = i
        return left, len(text)

    return find


def _hit(row: sqlite3.Row, wiki: bool, span: tuple[int, int]) -> dict[str, Any]:
    start, end = span
    text = row["text"]
    left = max(0, start - 90)
    right = min(len(text), max(start + 130, min(end + 90, start + 320)))
    hit: dict[str, Any] = {"snippet": text[left:right], "snippet_start": left,
                           "match_start": start, "match_end": end}
    if wiki:
        hit.update(page_id=row["page_id"], block_id=row["block_id"], page_title=row["title"][:300])
    else:
        hit.update(material_id=row["material_id"], material_title=row["title"][:300], seg=row["seg"],
                   ref=f"{row['material_id']}:seg-{row['seg']}")
        if row["page"] is not None:
            hit["page"] = row["page"]
        if row["start_ms"] is not None:
            hit["time"] = format_timestamp(row["start_ms"])
    return hit


def _queries(args: GrepArgs, folder: str | None, hidden: _Hidden) -> list[tuple[str, list[str]]]:
    scope = SOURCE_FILTER.get()
    only = scope.only if scope else None
    excluded = scope.excluded if scope else frozenset()
    where, values = material_scope(only, excluded.union(args.exclude_material_ids),
                                   folder, args.kinds, args.material_id)
    if not args.cursor:
        hidden.check_lists(where, values)
    queries = [(
        "SELECT f.material_id,f.seg,f.text,f.page,f.start_ms,m.title "
        "FROM fragments f JOIN materials m ON m.id=f.material_id "
        f"WHERE (f.material_id,f.seg)>(?,?){where} ORDER BY f.material_id,f.seg LIMIT ?", values,
    )]
    if args.material_id is None:
        where, values = id_clause("p.id", only, excluded)
        if folder is not None:
            where += " AND EXISTS(SELECT 1 FROM page_folders pf WHERE pf.page_id=p.id AND pf.folder_id=?)"
            values.append(folder)
        if args.kinds is not None:
            sql, kinds = id_clause("p.kind", args.kinds, ())
            where += sql
            values.extend(kinds)
        queries.append((
            "SELECT b.page_id,b.block_id,b.text,p.title FROM blocks b JOIN pages p ON p.id=b.page_id "
            f"WHERE (b.page_id,b.block_id)>(?,?) AND {WIKI_PAGES_ONLY}{where} "
            "ORDER BY b.page_id,b.block_id LIMIT ?", values,
        ))
    return queries


def grep(kb: KnowledgeService, args: GrepArgs) -> dict[str, Any]:
    """Scan in library order, but let no single source fill the page while others match too.

    A source that has had its share waits until the scan is over and then continues from the
    same place. Nothing is lost: the cursor carries both the scan and the waiting sources."""
    started = time.monotonic()
    find = _matcher(args)
    key = hashlib.sha256(_page_key(kb, args).encode()).hexdigest()[:24]
    hidden = _Hidden(kb)
    section = 0
    last: list[Any] = ['', 0]
    waiting: list[list[Any]] = []  # [section, owner id, last row returned]
    if args.cursor:
        try:
            state = json.loads(_CURSORS.decrypt(args.cursor.encode()))
            previous, section, last, waiting, hidden.unreadable = state
        except (InvalidToken, ValueError) as error:
            raise ToolInputError("Invalid or expired grep cursor. Restart without cursor.") from error
        if previous != key:
            raise ToolInputError("Grep query or source selection changed. Restart without cursor.")
    payload: dict[str, Any] = {"fragments": [], "blocks": [], "materials": [], "pages": [],
                               "has_more": False, "timed_out": False, "next_cursor": None}
    folder = _folder(kb, args.folder)
    queries = _queries(args, folder.id if folder else None, hidden)
    share = args.limit if args.material_id is not None else max(2, args.limit * 2 // 5)
    taken: Counter[str] = Counter()

    def partial(*, timeout: bool) -> dict[str, Any]:
        state = json.dumps([key, section, last, waiting, hidden.unreadable], separators=(",", ":"))
        payload["incomplete"] = hidden.unreadable
        cursor = _CURSORS.encrypt(state.encode()).decode()
        payload.update(has_more=True, timed_out=timeout, next_cursor=cursor)
        return payload

    def scan(
        index: int, after: list[Any], owner: str | None,
    ) -> Iterator[tuple[sqlite3.Row, tuple[int, int] | None]]:
        """Rows of one section in order, with the match if there is one the agent may see."""
        sql, column = queries[index][0], "b.page_id" if index else "f.material_id"
        skipped = [] if owner else [item[1] for item in waiting if item[0] == index]
        narrow, values = id_clause(column, [owner] if owner else None, skipped)
        sql = sql.replace(" ORDER BY ", narrow + " ORDER BY ")
        while True:
            # Release the shared DB lock before matching, visibility checks and response formatting.
            with kb.db.read() as db:
                batch = db.execute(sql, (*after, *queries[index][1], *values, _BATCH)).fetchall()
            for row in batch:
                visible = index or not hidden(row["material_id"], row["seg"])
                yield row, find(row["text"]) if visible else None
                after = [row[0], row[1]]
            if len(batch) < _BATCH:
                return

    def add(row: sqlite3.Row, index: int, match: tuple[int, int]) -> bool:
        items = payload["blocks" if index else "fragments"]
        if len(payload["fragments"]) + len(payload["blocks"]) >= args.limit:
            return False
        items.append(_hit(row, bool(index), match))
        if size(render("skaz_grep", payload)) > DEFAULT_MAX_OUTPUT_BYTES - 1280:
            items.pop()
            return False
        return True

    while section < len(queries):
        restart = False
        for row, match in scan(section, last, None):
            spent = time.monotonic() - started
            if spent >= _SCAN_SECONDS:
                return partial(timeout=True)
            if match:
                if not add(row, section, match):
                    return partial(timeout=False)
                owner = row["page_id" if section else "material_id"]
                taken[owner] += 1
                if taken[owner] >= share < args.limit and len(waiting) < _MAX_WAITING:
                    # Continue past this source. The query itself then skips the rest of its rows.
                    waiting.append([section, owner, row[1]])
                    restart = True
            last = [row[0], row[1]]
            if restart or (any(w[2] is not None for w in waiting) and spent >= _OTHERS_SECONDS):
                break
        if restart:
            continue
        if any(w[2] is not None for w in waiting) and time.monotonic() - started >= _OTHERS_SECONDS:
            break
        section += 1
        last = ["", 0]
        waiting = [w for w in waiting if w[2] is not None]
    for entry in waiting:
        index, owner, after = entry
        if after is None:
            continue
        for row, match in scan(index, [owner, after], owner):
            if time.monotonic() - started >= _SCAN_SECONDS:
                return partial(timeout=True)
            if match and not add(row, index, match):
                return partial(timeout=False)
            entry[2] = row[1]
        # The main scan may still be behind this owner. Keep excluding it until the
        # whole section has been visited, including across further timeouts.
        entry[2] = None
    payload["incomplete"] = hidden.unreadable
    return partial(timeout=False) if section < len(queries) else payload


def neighbors(kb: KnowledgeService, args: NeighborsArgs) -> dict[str, Any]:
    if not _allowed(args.page_id):
        raise ToolInputError("Page unavailable.")
    page = kb.page_repo.get(args.page_id)
    if page is None and isinstance(args.offset, str):
        raise ToolInputError("Page removed. Restart without the marker.")
    page = _page(kb, ReadPageArgs(page_id=args.page_id))
    graph = GraphIndex(kb.db)
    edges = (e for e in graph.read_incident(page.id)
             if _allowed(e.source) and _allowed(e.target) and (not e.page_id or _allowed(e.page_id)))
    related, incoming = graph.classify(edges, page.id)
    items: list[dict[str, str]] = []
    payload: dict[str, Any] = {"page_id": page.id, "pages": items, "has_more": False, "next_offset": None}
    key = _page_key(kb, args, (related, incoming))
    offset, _ = _position(key, args.offset)
    skip = offset
    for relation, peers in (("related", related), ("mentioned_in", incoming)):
        for peer in peers:
            record = kb.page_repo.get(peer)
            if record is None or record.kind in STUDY_KINDS or peer == page.id:
                continue
            if skip:
                skip -= 1
                continue
            items.append({"id": peer, "title": record.title[:300], "kind": record.kind, "relation": relation})
            if (len(items) > args.limit
                    or size(render("skaz_neighbors", payload)) > DEFAULT_MAX_OUTPUT_BYTES - 256):
                items.pop()
                payload.update(has_more=True, next_offset=_marker(key, offset + len(items)))
                return payload
    return payload
