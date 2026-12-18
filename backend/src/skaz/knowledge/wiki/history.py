"""Restore an earlier wiki revision without overwriting unrelated work."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from ..errors import NotFound
from ..ingest.pages import spaced
from ..library.layout import STUDY_KINDS
from ..markdown.page import Block, Heading, PageDocument, Part, RawText
from ..service import KnowledgeService
from ..store.wiki_history import manual_change, snapshots, versions
from .pages_io import PageChanging, page_path, reindex, rewrite


def history(kb: KnowledgeService, page_id: str) -> list[dict[str, Any]]:
    with kb.writing():
        page = kb.page(page_id)  # detect external edits before showing the list
        if page.kind in STUDY_KINDS:
            raise NotFound("Wiki page not found.")
        items = versions(kb.db, page_id)
        if not items:  # upgrade from a version without snapshots
            library, path = page_path(kb, page_id)
            reindex(kb, library, path)
            items = versions(kb.db, page_id)
        return items


def _merge(current: PageDocument, before: PageDocument, after: PageDocument) -> PageDocument:
    """Undo the selected change by stable block ID. A later note survives a page restore.

    Unmarked paragraphs have no stable ID, so replace those only if the selected
    revision changed them and they still match the revision being undone.
    """
    old = {b.id: b for b in before.blocks()}
    new = {b.id: b for b in after.blocks()}
    changed = {key for key in old.keys() | new.keys() if old.get(key) != new.get(key)}
    raw = before.user_paragraphs() != after.user_paragraphs()
    if raw and current.user_paragraphs() != after.user_paragraphs():
        raise PageChanging("Unmarked text changed since this revision. Review the newer edits first.")
    parts: list[Part] = []
    present = set()
    for part in current.parts:
        if isinstance(part, Block) and part.id in changed:
            expected = new.get(part.id)
            if expected is None or (part.kind, part.body, part.owner) != (
                expected.kind, expected.body, expected.owner
            ):
                raise PageChanging("A block changed since this revision. Review the newer edits first.")
            if part.id in old:
                parts.append(old[part.id])
                present.add(part.id)
        elif not (raw and isinstance(part, RawText)):
            parts.append(part)

    # Put deleted blocks back in their original section, creating it if it also disappeared.
    heading = None
    cursor = 0
    for part in before.parts:
        if isinstance(part, Heading):
            heading = part
            cursor = next((i + 1 for i, p in enumerate(parts)
                           if isinstance(p, Heading) and p.title == part.title), -1)
            continue
        if isinstance(part, Block) and (part.id not in changed or part.id in present):
            cursor = next((i + 1 for i, p in enumerate(parts)
                           if isinstance(p, Block) and p.id == part.id), cursor)
            continue
        if isinstance(part, RawText) and (not raw or not part.text.strip()):
            continue
        if cursor < 0 and heading:
            parts.append(heading)
            cursor = len(parts)
        parts.insert(cursor, part)
        cursor += 1
    return replace(current, parts=spaced(parts))


def restore(kb: KnowledgeService, page_id: str, version: int) -> None:
    library, path = page_path(kb, page_id)
    before, after = snapshots(kb.db, page_id, version)

    def build(current: PageDocument) -> PageDocument:
        if (current.meta.skaz_id != page_id or current.meta.kind != before.meta.kind
                or current.meta.kind in STUDY_KINDS):
            raise PageChanging("The page changed. Open it again before restoring.")
        return _merge(current, before, after)

    with manual_change(f"Restored version {version}"):
        rewrite(library, path, build)
        reindex(kb, library, path)
