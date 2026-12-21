"""Resolve BB claims about source refs against the current authorized library."""
from __future__ import annotations

import json

from ..api.citation_details import Details, citation_details
from ..api.schemas import KbCitation
from ..chats.resolve import quote_status
from ..sources.guard.visibility import ExclusionsUnreadable, excluded_segs, read_excluded
from .bb_bindings import BbChatBindings
from .bb_models import BbCitations, BbMaterialActivity


def visible_activity(bindings: BbChatBindings, request: BbMaterialActivity) -> list[int]:
    """Recheck historical BB tool hits, including title-only hits. Return only visible indices."""
    kb = bindings.kb
    with kb.db.read() as connection:
        scope = bindings.resolve(connection, request, allow_archived=True).sources
        refs = {i: (ref.material_id, ref.seg) for i, ref in enumerate(request.refs)
                if scope is None or scope.allows(ref.material_id)}
        root = kb.require().root
        existing = connection.execute(
            "SELECT r.key, m.rel_dir FROM json_each(?) r "
            "JOIN materials m ON m.id=json_extract(r.value, '$[0]') "
            "WHERE json_extract(r.value, '$[1]') IS NULL OR EXISTS (SELECT 1 FROM fragments f "
            "WHERE f.material_id=m.id AND f.seg=json_extract(r.value, '$[1]'))", (json.dumps(refs),),
        )
        visible: list[int] = []
        hidden: dict[str, frozenset[int] | None] = {}
        for row in existing:
            index = int(row[0])
            material_id, seg = refs[index]
            if material_id not in hidden:
                try:
                    hidden[material_id] = read_excluded(root / row[1])
                except ExclusionsUnreadable:
                    hidden[material_id] = None
            excluded = hidden[material_id]
            if excluded is not None and (seg is None or seg not in excluded):
                visible.append(index)
        return visible


def resolve_citations(bindings: BbChatBindings, request: BbCitations) -> list[KbCitation]:
    kb = bindings.kb
    with kb.db.read() as connection:
        resolved = bindings.resolve(connection, request, allow_archived=True)
        scope = resolved.sources
        keys = dict.fromkeys(
            (ref.material_id, ref.seg)
            for ref in request.refs
            if scope is None or scope.allows(ref.material_id)
        )
        found = kb.material_repo.fragment_map(set(keys))
        details = citation_details(connection, resolved.binding.library_id, {item for item, _ in keys})
        hidden: dict[str, frozenset[int] | None] = {}
        result: list[KbCitation] = []
        seen: set[tuple[str, int, str | None]] = set()
        for index, ref in enumerate(request.refs):
            material_id, seg = ref.material_id, ref.seg
            if (material_id, seg) not in keys or (material_id, seg, ref.quote) in seen:
                continue
            seen.add((material_id, seg, ref.quote))
            lookup = index if "quote" in ref.model_fields_set else None
            record = found.get((material_id, seg))
            meta = details.get(material_id, Details())
            if record is None:
                if "deleted_at" in meta:
                    result.append(KbCitation(material_id=material_id, seg=seg, available=False,
                                             material_title=None, start_ms=None, end_ms=None, page=None,
                                             deleted_at=meta["deleted_at"], lookup_index=lookup,
                                             quote_status="unavailable", claim_status="unverified"))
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
            status = quote_status(ref.quote, fragment.text)
            result.append(KbCitation(material_id=material_id, seg=seg, available=True, material_title=title,
                                     quote_status=status, claim_status="unverified", lookup_index=lookup,
                                     quote=ref.quote if status == "matched" else None,
                                     start_ms=fragment.start_ms, end_ms=fragment.end_ms,
                                     page=fragment.page, **meta))
        return result
