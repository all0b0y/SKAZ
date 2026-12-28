"""Restore an earlier wiki revision without overwriting unrelated work."""

from __future__ import annotations

from collections.abc import Collection, Iterable
from dataclasses import replace
from typing import Any

from ..errors import NotFound
from ..ingest.pages import spaced
from ..ingest.sources import ExclusionsUnreadable, read_exclusions
from ..library.layout import STUDY_KINDS
from ..markdown.page import Block, Cite, Heading, PageDocument, Part, RawText
from ..service import KnowledgeService
from ..store.wiki_history import manual_change, snapshots, versions
from .graph import NAV_IDS
from .nav import refresh_concept_nav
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


def unavailable_blocks(kb: KnowledgeService, blocks: Iterable[Block]) -> set[str]:
    """Old versions and the pages that used to link here must respect today's exclusions."""
    exclusions: dict[str, frozenset[int] | None] = {}

    def gone(cite: Cite) -> bool:
        mid = cite.material_id
        if mid not in exclusions:
            record = kb.material_repo.get(mid)
            try:
                exclusions[mid] = read_exclusions(kb.require().root / record.rel_dir) if record else None
            except ExclusionsUnreadable as error:
                raise PageChanging("Could not check excluded fragments. Please retry later.") from error
        hidden = exclusions[mid]
        return hidden is None or cite.seg in hidden

    return {block.id for block in blocks if block.owner == "agent"
            and any(gone(cite) for cite in block.cites)}


def _not_restored(kb: KnowledgeService, before: PageDocument) -> set[str]:
    left = unavailable_blocks(kb, before.blocks())
    about = {block.id for block in before.blocks() if block.owner == "agent"
             and any(f"[[#^{key}|" in block.body for key in left)}
    return left | about | NAV_IDS


def _merge(current: PageDocument, before: PageDocument, after: PageDocument,
           skip: Collection[str] = ()) -> PageDocument:
    """Undo the selected change by stable block ID. A later note survives a page restore.

    Unmarked paragraphs have no stable ID, so replace those only if the selected
    revision changed them and they still match the revision being undone.
    """
    old = {b.id: b for b in before.blocks()}
    new = {b.id: b for b in after.blocks()}
    changed = {key for key in old.keys() | new.keys() if old.get(key) != new.get(key)}.difference(skip)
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
        skip = _not_restored(kb, before)
        merged = _merge(current, before, after, skip)
        if merged.parts == current.parts and any(
                block.id in skip - NAV_IDS and block not in after.blocks() for block in before.blocks()):
            raise PageChanging("This change only concerns a deleted material or excluded fragment.")
        return refresh_concept_nav(kb, merged) if merged.meta.kind == "concept" else merged

    with manual_change(f"Restored version {version}"):
        rewrite(library, path, build)
        reindex(kb, library, path)
