"""A page revision and the searchable blocks are committed together.

The exact source, compressed, retains annotations, headings and citation metadata.
Keep just the readable differences in the listing to avoid parsing every snapshot.
"""

from __future__ import annotations

import json
import sqlite3
import zlib
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import TYPE_CHECKING, Any

from ..errors import NotFound
from ..ids import utc_now
from ..library.layout import STUDY_KINDS
from ..markdown.page import Block, PageDocument, parse_page, plain_text
from .database import MAX_DB_INT, KnowledgeDatabase

if TYPE_CHECKING:
    from ..index.scanner import ScannedPage

_manual: ContextVar[str | None] = ContextVar("manual_page_change", default=None)


@contextmanager
def manual_change(summary: str = "") -> Iterator[None]:
    """Attribute direct edits and restores to the user, even when an agent block disappears."""
    token = _manual.set(summary)
    try:
        yield
    finally:
        _manual.reset(token)


def _entries(doc: PageDocument) -> dict[str, tuple[str, str, bool]]:
    return {
        item.id: (item.body, item.owner, item.retired)
        if isinstance(item, Block) else (item.text, "user", False)
        for item in (entry.item for entry in doc.entries())
    }


def _materials(page: ScannedPage, before: PageDocument | None) -> list[str]:
    """The materials an agent's change came from: sources of new and rewritten blocks that those blocks
    did not cite before, or, when text only went away, the sources of what was removed."""
    old = {block.id: block for block in before.blocks()} if before else {}
    new = {block.block_id: block for block in page.blocks}
    came: dict[str, None] = {}
    for key, block in new.items():
        was = old.get(key)
        if was is None or was.body != block.text:
            known = {cite.material_id for cite in was.cites} if was else set()
            came.update(dict.fromkeys(cite[0] for cite in block.cites if cite[0] not in known))
    if not came:
        for key, was in old.items():
            now = new.get(key)
            if now is None or now.text != was.body:
                came.update(dict.fromkeys(cite.material_id for cite in was.cites))
    return list(came)


def _read(data: bytes) -> PageDocument:
    return parse_page(zlib.decompress(data).decode("utf-8"))


def record_version(conn: sqlite3.Connection, page: ScannedPage) -> None:
    if not page.source or page.meta.kind in STUDY_KINDS:
        return
    key = page.meta.skaz_id
    last = conn.execute(
        "SELECT version,sha FROM wiki_history WHERE page_id=? ORDER BY version DESC LIMIT 1", (key,)
    ).fetchone()
    if last and last[1] == page.file_sha256:
        return
    previous = {}
    before = None
    if last:
        data = conn.execute(
            "SELECT snapshot FROM wiki_history WHERE page_id=? AND version=?", (key, last[0])
        ).fetchone()
        before = _read(data[0])
        previous = _entries(before)
    current = {b.block_id: (b.text, b.owner, b.retired) for b in page.blocks}
    added = [v[:2] for k, v in current.items() if previous.get(k) != v]
    removed = [v[:2] for k, v in previous.items() if current.get(k) != v]
    if last and not added and not removed:
        return  # Metadata and whitespace changes alone have no text to restore.
    notes_only = bool(added or removed) and all(owner == "user" for _, owner in added + removed)
    user = (_manual.get() is not None or bool(page.edited_blocks) or notes_only
            or any(owner == "user_edited" for _, owner in added))
    if not last:
        label = "Note created" if notes_only else "Page created"
    elif notes_only:
        label = ("Edited your note" if removed else "Wrote your note") if added else "Deleted your note"
    else:
        label = "Edited the page" if user else "Updated the page"
    conn.execute(
        "INSERT INTO wiki_history(page_id,version,at,author,summary,added,removed,sha,snapshot,materials) "
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        (key, last[0] + 1 if last else 1, utc_now(), "user" if user else "agent", _manual.get() or label,
         json.dumps([plain_text(text) for text, _ in added], ensure_ascii=False),
         json.dumps([plain_text(text) for text, _ in removed], ensure_ascii=False),
         page.file_sha256, zlib.compress(page.source),
         json.dumps([] if user else _materials(page, before))),
    )


def versions(db: KnowledgeDatabase, page_id: str) -> list[dict[str, Any]]:
    with db.read() as conn:
        rows = conn.execute(
            "SELECT version,at,author,summary,added,removed,materials FROM wiki_history "
            "WHERE page_id=? ORDER BY version DESC", (page_id,)
        ).fetchall()
        titles = dict(conn.execute(
            "SELECT id,title FROM materials WHERE id IN "
            "(SELECT j.value FROM wiki_history h, json_each(h.materials) j WHERE h.page_id=?)", (page_id,)
        ).fetchall())
        return [
            {"version": v, "at": at, "by": author, "summary": summary,
             "added": json.loads(added), "removed": json.loads(removed),
             # A deleted material has no title any more and is left out.
             "materials": [{"id": item, "title": titles[item]}
                           for item in json.loads(materials) if item in titles]}
            for v, at, author, summary, added, removed, materials in rows
        ]


def snapshots(db: KnowledgeDatabase, page_id: str, version: int) -> tuple[PageDocument, PageDocument]:
    """The requested state, and the revision that changed it."""
    with db.read() as conn:
        rows = conn.execute(
            "SELECT version,snapshot FROM wiki_history WHERE page_id=? AND version>=? "
            "ORDER BY version LIMIT 2", (page_id, min(MAX_DB_INT, version))
        ).fetchall()
    if not rows or rows[0][0] != version:
        raise NotFound("Page version not found.")
    return _read(rows[0][1]), _read(rows[-1][1])
