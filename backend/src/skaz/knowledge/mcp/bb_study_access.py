"""A raw result id or title is never sufficient authority for a Study card."""
from __future__ import annotations

from ..service import KnowledgeService
from ..study.store import StudyBlock
from .bb_bindings import ResolvedBinding


def visible_block(kb: KnowledgeService, resolved: ResolvedBinding,
                  block: StudyBlock | None) -> bool:
    if block is None or block.chat_id != resolved.binding.chat_id:
        return False
    if block.page_id and kb.page_repo.get(block.page_id) is None:
        return False
    scope = resolved.sources
    if block.origin == "show":
        return all(kb.page_repo.get(page) is not None and (scope is None or scope.allows(page))
                   for page in block.payload.get("source_pages", ()))
    if scope is None:
        return True
    for key in ("questions", "cards"):
        for item in block.payload.get(key, ()):
            if any(not scope.allows(cite["material_id"]) for cite in item.get("cites", ())):
                return False
    return True
