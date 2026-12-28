"""A raw result id or title is never sufficient authority for a Study card."""
from __future__ import annotations

from dataclasses import replace

from ..errors import KnowledgeError
from ..markdown.page import parse_page
from ..permissions.source_scope import SourceScope
from ..service import KnowledgeService
from ..study.store import StudyBlock
from ..wiki.pages_io import page_path
from .bb_bindings import ResolvedBinding


def study_scope(kb: KnowledgeService, chat_id: str, message_id: str, scope: SourceScope) -> SourceScope:
    """The chat's own output is available immediately, still subject to the same citation checks."""
    with kb.db.read() as connection:
        own = frozenset(row[0] for row in connection.execute(
            "SELECT page_id FROM study_blocks WHERE chat_id=? AND message_id=? "
            "AND origin='agent' AND page_id IS NOT NULL", (chat_id, message_id),
        ))
    return replace(scope, study_pages=(scope.study_pages or frozenset()) | own)


def visible_page(kb: KnowledgeService, chat_id: str, page_id: str, scope: SourceScope | None) -> bool:
    """Check the actual Study file, including cards added since the original chat block."""
    page = kb.page_repo.get(page_id)
    if page is None or page.kind not in ("deck", "test"):
        return False
    if scope is None:
        return True
    if page_id in scope.excluded or (scope.study_pages is not None and page_id not in scope.study_pages):
        return False
    try:
        _, path = page_path(kb, page_id)
        doc = parse_page(path.read_text(encoding="utf-8"))
    except (KnowledgeError, OSError, ValueError):
        return False
    citations = {cite.material_id for block in doc.blocks() for cite in block.cites}
    if citations:
        return all(scope.allows(key) for key in citations)
    if scope.allows(page_id):
        return True
    # A citation-free page outside the selection needs a positive link to this chat.
    with kb.db.read() as connection:
        return connection.execute(
            "SELECT 1 FROM study_blocks WHERE chat_id=? AND page_id=? AND origin='agent' LIMIT 1",
            (chat_id, page_id),
        ).fetchone() is not None


def visible_block(kb: KnowledgeService, resolved: ResolvedBinding,
                  block: StudyBlock | None) -> bool:
    if block is None or block.chat_id != resolved.binding.chat_id:
        return False
    scope = resolved.sources
    if block.page_id and not visible_page(kb, block.chat_id, block.page_id, scope):
        return False
    if block.origin == "show":
        return all(visible_page(kb, block.chat_id, page, scope)
                   for page in block.payload.get("source_pages", ()))
    if scope is None:
        return True
    for key in ("questions", "cards"):
        for item in block.payload.get(key, ()):
            if any(not scope.allows(cite["material_id"]) for cite in item.get("cites", ())):
                return False
    return True
