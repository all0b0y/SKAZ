"""Locate and append a checked answer without overwriting the user's wiki page."""
from __future__ import annotations

import hashlib
from collections.abc import Sequence
from dataclasses import replace

from ..errors import NotFound
from ..markdown.page import Block, PageDocument, Part
from ..service import KnowledgeService
from ..store.records import PageRecord
from ..store.wiki_history import manual_change
from ..wiki.connections import after_user_edit, linked_pages
from ..wiki.nav import folders_of
from ..wiki.pages_io import page_path, reindex, rewrite


def _marker(save_id: str) -> str:
    return "c-saved-" + hashlib.sha256(save_id.encode()).hexdigest()[:32]


def appended_page(kb: KnowledgeService, save_id: str) -> PageRecord | None:
    with kb.db.read() as db:
        row = db.execute(
            "SELECT page_id FROM blocks WHERE block_id GLOB 'c-saved-*' AND block_id=? LIMIT 1",
            (_marker(save_id),),
        ).fetchone()
        return kb.page_repo.get(row[0]) if row else None


def append_answer(kb: KnowledgeService, destination: str, save_id: str,
                  parts: Sequence[Part], sources: tuple[str, ...]) -> PageRecord:
    """Called under kb.writing() after normal answer verification and citation shaping."""
    library, path = page_path(kb, destination)
    marker = _marker(save_id)

    def build(document: PageDocument) -> PageDocument | None:
        if document.meta.skaz_id != destination or document.meta.kind not in ("note", "concept", "analysis"):
            raise NotFound("Choose an existing wiki page.")
        # Recover a retry after the file was written but the index was not updated.
        if document.block(marker) is not None:
            return None
        extra = list(parts)
        for i, part in enumerate(extra):
            if isinstance(part, Block):
                extra[i] = replace(part, id=marker, raw=None)
                break
        combined = tuple(dict.fromkeys((*document.meta.sources, *sources)))
        meta = replace(document.meta, sources=combined, folders=folders_of(kb, combined))
        return replace(document, meta=meta, parts=[*document.parts, *extra])

    with manual_change("Save to wiki"):
        before = linked_pages(kb.db, destination)
        rewrite(library, path, build)
        reindex(kb, library, path)
        after_user_edit(kb.db, destination, before)
    saved = kb.page_repo.get(destination)
    if saved is None:
        raise NotFound("Page not found.")
    return saved
