"""Resolve BB claims about source refs against the current authorized library."""
from __future__ import annotations

from ..api.schemas import KbCitation
from ..sources.guard.visibility import ExclusionsUnreadable, excluded_segs
from .bb_bindings import BbChatBindings
from .bb_models import BbCitations


def resolve_citations(bindings: BbChatBindings, request: BbCitations) -> list[KbCitation]:
    kb = bindings.kb
    with kb.db.read() as connection:
        scope = bindings.resolve(connection, request, allow_archived=True).sources
        keys = dict.fromkeys(
            (ref.material_id, ref.seg)
            for ref in request.refs
            if scope is None or scope.allows(ref.material_id)
        )
        found = kb.material_repo.fragment_map(set(keys))
        hidden: dict[str, frozenset[int] | None] = {}
        result: list[KbCitation] = []
        for material_id, seg in keys:
            record = found.get((material_id, seg))
            if record is None:
                continue
            if material_id not in hidden:
                try:
                    hidden[material_id] = excluded_segs(kb, material_id)
                except ExclusionsUnreadable:
                    hidden[material_id] = None
            excluded = hidden[material_id]
            if excluded is None or seg in excluded:
                continue
            fragment, title = record
            result.append(KbCitation(material_id=material_id, seg=seg, available=True, material_title=title,
                                     start_ms=fragment.start_ms, end_ms=fragment.end_ms, page=fragment.page))
        return result
