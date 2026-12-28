"""``/kb/materials``: sources with their fragments; rename/move, delete with preview, corrections (W2)."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
from typing import Annotated, Literal, cast

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from ..corrections.model import CorrectionEntry, apply_to_text
from ..errors import KnowledgeError, LibraryUnavailable, NotFound
from ..markdown.source import MaterialKind
from ..service import KnowledgeService, MaterialDetail
from ..sources.card_window import is_stored_card
from ..sources.material_info import (
    NOT_IN_WIKI,
    MaterialWiki,
    Translation,
    excluded_count,
    intake_failure,
    read_intake,
    read_translation,
    unreadable_pages,
    wiki_states,
)
from ..sources.pdf_layout import poorly_read
from ..sources.reader import reader_version
from ..speech.carriers import CarrierRepository
from ..store.records import MaterialRecord
from ..wiki.delete import DeletePlan, PageRefView
from ..wiki.overlap import MaterialOverlap, material_overlap
from ..wiki.service import WikiService
from .deps import KbDep, kb_call
from .ingest import job_view
from .schemas import (
    KbCorrectionCounts,
    KbFragment,
    KbMaterial,
    KbMaterialSummary,
    KbMaterialWiki,
    KbOrigin,
    KbPageRef,
    KbPassage,
    KbTranslation,
    KbTranslationFragment,
)
from .schemas_overlap import KbMaterialOverlap, KbOverlapPage
from .schemas_wiki2 import KbCorrection, KbCorrectionChange, KbDeletePreview, KbMaterialUpdate

router = APIRouter(prefix="/kb/materials", tags=["kb"])
#: ``/kb/corrections/{id}/…`` (decisions on one recognition correction).
corrections_router = APIRouter(prefix="/kb/corrections", tags=["kb"])


def get_wiki(request: Request) -> WikiService:
    return cast(WikiService, request.app.state.runtime.kb_wiki)


WikiDep = Annotated[WikiService, Depends(get_wiki)]


def summary_view(record: MaterialRecord, *, folder_name: str, wiki: MaterialWiki) -> KbMaterialSummary:
    return KbMaterialSummary.model_validate({
        "id": record.id, "title": record.title, "kind": record.kind, "status": record.status,
        "folder_id": record.folder_id, "languages": list(record.languages), "created_at": record.created_at,
        "fragment_count": record.fragment_count, "wiki_state": wiki.state, "folder_name": folder_name,
    })


def material_summaries(kb: KnowledgeService, records: Sequence[MaterialRecord]) -> list[KbMaterialSummary]:
    """Summaries with folder names and wiki states, read once for the whole list."""
    folders = kb.folder_repo.names({record.folder_id for record in records})
    states = wiki_states(kb.db, [record.id for record in records])
    return [summary_view(record, folder_name=folders.get(record.folder_id, ""),
                         wiki=states.get(record.id, NOT_IN_WIKI)) for record in records]


def _wiki_view(wiki: MaterialWiki) -> KbMaterialWiki:
    return KbMaterialWiki(state=wiki.state, note_page_id=wiki.note_page_id, concept_count=wiki.concept_count,
                          job_id=wiki.job_id, error=wiki.error, error_code=wiki.error_code)


def overlap_view(overlap: MaterialOverlap | None) -> KbMaterialOverlap | None:
    if overlap is None:
        return None
    return KbMaterialOverlap(
        percent=overlap.percent,
        repeated=overlap.repeated,
        total=overlap.total,
        pages=[KbOverlapPage(id=page.id, title=page.title, repeated=page.repeated) for page in overlap.pages],
        new_sections=[section.title for section in overlap.new_sections],
        repeated_sections=[section.title for section in overlap.repeated_sections],
    )


def _translation_view(translation: Translation | None) -> KbTranslation | None:
    if translation is None:
        return None
    return KbTranslation(language=translation.language, fragments=[
        KbTranslationFragment(seg=item.seg, speaker=item.speaker, text=item.text)
        for item in translation.fragments
    ])


def detail_view(detail: MaterialDetail, corrections: WikiService | None, *, folder_name: str,
                wiki: MaterialWiki, translation: Translation | None, excluded: int,
                unreadable: Sequence[int] = (), failure: str | None = None,
                can_retry: bool = False, overlap: MaterialOverlap | None = None) -> KbMaterial:
    """The material with the applied recognition corrections (W2) and its wiki/translation state (S3)."""
    origin = None
    if detail.origin is not None:
        origin = KbOrigin(
            type=detail.origin["type"],
            url=detail.origin.get("url"),
            file_name=detail.origin.get("file_name"),
            fetched_at=detail.origin.get("fetched_at"),
            mime_type=detail.origin.get("mime_type"),
            format=detail.origin.get("format"),
            size_bytes=detail.origin.get("size_bytes"),
            width=detail.origin.get("width"),
            height=detail.origin.get("height"),
            sha256=detail.origin.get("sha256"),
            display_format=detail.origin.get("display_format"),
            extraction_version=detail.origin.get("extraction_version"),
            ocr_issues=detail.origin.get("ocr_issues"),
            ocr_engines=detail.origin.get("ocr_engines"),
        )
    fragments: list[KbFragment]
    if corrections is None:  # no wiki service (tests of the index alone): the recognised text as is
        fragments = [KbFragment(id=f.id, seg=f.seg, text=f.text, start_ms=f.start_ms, end_ms=f.end_ms,
                                speaker=f.speaker, page=f.page, index=f.index, role=f.role, level=f.level,
                                original_text=None, corrections=[])
                     for f in detail.fragments]
        applied = doubtful = 0
    else:
        fragments = [
            KbFragment(id=v.fragment.id, seg=v.fragment.seg, text=v.text, start_ms=v.fragment.start_ms,
                       end_ms=v.fragment.end_ms, speaker=v.fragment.speaker, page=v.fragment.page,
                       index=v.fragment.index, role=v.fragment.role, level=v.fragment.level,
                       original_text=v.original_text, corrections=list(v.corrections))
            for v in corrections.corrections.fragment_views(detail.id, detail.fragments)
        ]
        applied, doubtful = corrections.corrections.counts(detail.id)
    return KbMaterial.model_validate({
        "id": detail.id, "title": detail.title, "kind": detail.kind, "status": detail.status,
        "folder_id": detail.folder_id, "languages": list(detail.languages), "created_at": detail.created_at,
        "fragment_count": len(detail.fragments), "origin": origin, "wiki_state": wiki.state,
        "folder_name": folder_name,
        "fragments": fragments,
        "correction_counts": KbCorrectionCounts(applied=applied, doubtful=doubtful),
        "translation": _translation_view(translation), "wiki": _wiki_view(wiki), "excluded_count": excluded,
        "unreadable_pages": list(unreadable),
        "failure_reason": failure if detail.status == "failed" else None,
        "can_retry": can_retry and detail.status == "failed",
        "overlap": overlap_view(overlap),
    })


def material_view(kb: KnowledgeService, material_id: str,
                  corrections: WikiService | None = None) -> KbMaterial:
    detail = kb.material(material_id)
    record = kb.material_repo.get(material_id)
    folder = kb.folder_repo.get(detail.folder_id)
    wiki = wiki_states(kb.db, [material_id]).get(material_id, NOT_IN_WIKI)
    translation, excluded, unreadable = None, 0, list[int]()
    failure, can_retry = None, False
    carrier = CarrierRepository(kb.db).get(material_id)
    if carrier is not None:  # speech: the last attempt's problem (QA E10)
        failure, can_retry = carrier.attempt_error, carrier.can_retry
    try:
        library = kb.require()
    except LibraryUnavailable:
        library = None  # the index still shows the text; the service files can't be read now
    if library is not None and record is not None:
        directory = library.root / record.rel_dir
        translation = read_translation(directory)
        excluded = excluded_count(directory)
        intake = read_intake(directory)
        unreadable = unreadable_pages(directory, intake)
        if carrier is None:  # a document: why no text could be read (QA B5)
            failure = intake_failure(intake)
    # N2: computed from the wiki as it is (code only); only once the material is in the wiki.
    overlap = material_overlap(kb, material_id) if wiki.state == "in_wiki" else None
    view = detail_view(detail, corrections, folder_name=folder.name if folder else "", wiki=wiki,
                       translation=translation, excluded=excluded, unreadable=unreadable,
                       failure=failure, can_retry=can_retry, overlap=overlap)
    if record:
        view.version = reader_version(record, kb.material_repo.fragments(material_id))
    return view


def _material(kb: KbDep, wiki: WikiService, material_id: str) -> KbMaterial:
    return material_view(kb, material_id, wiki)


def correction_view(material_id: str, entry: CorrectionEntry) -> KbCorrection:
    return KbCorrection(
        id=entry.id,
        material_id=material_id,
        seg=entry.seg,
        before=entry.before,
        after=entry.after,
        reason=entry.reason,
        confidence=entry.confidence,
        state=entry.state,
        auto=entry.auto,
        created_at=entry.created_at,
        decided_at=entry.decided_at,
    )


def preview_view(plan: DeletePlan) -> KbDeletePreview:
    def refs(items: list[PageRefView]) -> list[KbPageRef]:
        return [
            KbPageRef.model_validate({"id": item.id, "kind": item.kind, "title": item.title})
            for item in items
        ]

    return KbDeletePreview(
        material_id=plan.material_id,
        title=plan.title,
        claims_removed=plan.claims_removed,
        claims_kept=plan.claims_kept,
        pages_changed=refs(plan.pages_changed),
        pages_removed=refs(plan.pages_removed),
        connections_removed=plan.connections_removed,
        user_notes_kept=plan.user_notes_kept,
    )


MaterialGroup = Literal['all', 'recordings', 'documents', 'images', 'links', 'text']
Year = Annotated[int, Query(ge=1, le=9999)]
_GROUPS = {'all': (), 'recordings': ('recording', 'video_link', 'video', 'audio'),
           'documents': ('pdf', 'book', 'docx'), 'images': ('image',), 'links': ('web',), 'text': ('text',)}


@router.get('/publication-counts')
async def publication_counts(kb: KbDep, year_from: Year, year_to: Year, folder_id: str | None = None,
                             group: MaterialGroup = 'all') -> dict[str, int]:
    if year_from > year_to:
        raise HTTPException(422, 'Choose an ordered year range.')
    return await kb_call(kb.material_repo.date_counts, year_from, year_to, folder_id, _GROUPS[group])


@router.get("")
async def list_materials(
    kb: KbDep,
    folder_id: str | None = None,
    kind: MaterialKind | None = None,
    limit: Annotated[int | None, Query(ge=1, le=101)] = None,
    order: Literal["newest", "oldest", "name"] = "newest",
    group: MaterialGroup = "all",
    date_section: Literal["known", "unknown"] | None = None,
    year_from: Annotated[int | None, Query(ge=1, le=9999)] = None,
    year_to: Annotated[int | None, Query(ge=1, le=9999)] = None,
    after_key: str | None = None,
    after_id: str | None = None,
) -> list[KbMaterialSummary]:
    if (after_key is None) != (after_id is None):
        raise HTTPException(422, 'The list cursor needs both its sort key and material ID.')
    if (date_section is not None or year_from is not None or year_to is not None) and (
        date_section is None or year_from is None or year_to is None or year_from > year_to
    ):
        raise HTTPException(422, 'Choose a publication section and an ordered year range.')
    if kind and group != 'all' and kind not in _GROUPS[group]:
        return []
    if (
        limit is not None
        or after_key is not None
        or group != "all"
        or order != "newest"
        or date_section is not None
    ):
        records = await kb_call(kb.material_repo.catalog, limit or 50, folder_id=folder_id,
                                kinds=(kind,) if kind else _GROUPS[group], order=order,
                                after_key=after_key, after_id=after_id, date_section=date_section,
                                year_from=year_from, year_to=year_to)
    else:  # compatibility for explicit callers of the old whole-library list
        records = await kb_call(kb.materials, folder_id=folder_id, kind=kind)
    return await kb_call(material_summaries, kb, records)


@router.get("/{material_id}")
async def read_material(material_id: str, kb: KbDep, wiki: WikiDep) -> KbMaterial:
    """Fragment text with the applied recognition corrections; ``original_text`` when they changed it."""
    return await kb_call(_material, kb, wiki, material_id)


_PAGE_LIMIT = 200


def _passage(kb: KnowledgeService, material_id: str, seg: int) -> KbPassage:
    # The card and its fragment/correction rows all belong to one published index state.
    with kb.db.read() as conn:
        record = kb.material_repo.get(material_id)
        if record is None:
            raise NotFound('Material not found.')
        rows = kb.material_repo.window(material_id, max(1, seg - 2), min(2**63 - 1, seg + 2), limit=5)
        target = next((f for f in rows if f.seg == seg), None)
        if target is None:
            raise NotFound('Fragment not found in this material.')
        poor = False
        filename = str((record.origin or {}).get("file_name", "")).casefold()
        if (target.page is not None and record.kind in ("pdf", "book")
                and not filename.endswith((".pptx", ".key"))):
            rows = kb.material_repo.page_fragments(material_id, target.page)
            poor = poorly_read(f.text for f in rows)
            if len(rows) > _PAGE_LIMIT:
                index = next(i for i, f in enumerate(rows) if f.seg == seg)
                start = max(0, min(index - _PAGE_LIMIT // 2, len(rows) - _PAGE_LIMIT))
                rows = rows[start:start + _PAGE_LIMIT]
        # Keep one correction lookup even for a page with many short paragraphs.
        by_seg: dict[int, list[CorrectionEntry]] = defaultdict(list)
        marks = ",".join("?" for _ in rows)
        for row in conn.execute(
            "SELECT id,seg,start,before,after,reason,confidence,state,auto,created_at,decided_at "
            f"FROM corrections WHERE material_id=? AND seg IN ({marks}) ORDER BY seg,start",
            (material_id, *(f.seg for f in rows)),
        ):
            by_seg[row["seg"]].append(CorrectionEntry.model_validate(dict(row)))
        fragments = []
        for f in rows:
            fixes = by_seg[f.seg]
            text = apply_to_text(f.text, fixes)
            fragments.append(
                KbFragment(
                    id=f.id,
                    seg=f.seg,
                    text=text,
                    original_text=f.text if text != f.text else None,
                    page=f.page,
                    index=f.index,
                    start_ms=f.start_ms,
                    end_ms=f.end_ms,
                    speaker=f.speaker,
                    role=f.role,
                    level=f.level,
                    corrections=[e.id for e in fixes],
                )
            )
        return KbPassage.model_validate({'material_id': record.id, 'title': record.title, 'kind': record.kind,
            'illustrated': is_stored_card(record), 'poorly_read': poor, 'fragments': fragments})


@router.get('/{material_id}/passage')
async def read_passage(
    material_id: str, kb: KbDep, seg: Annotated[int, Query(ge=1, le=2**63 - 1)]
) -> KbPassage:
    return await kb_call(_passage, kb, material_id, seg)


@router.patch("/{material_id}")
async def update_material(material_id: str, body: KbMaterialUpdate, kb: KbDep, wiki: WikiDep) -> KbMaterial:
    """Rename and/or move; a taken name is 409 and nothing changes. Wiki links follow by id."""
    await kb_call(wiki.move_material, material_id, title=body.title, folder_id=body.folder_id)
    return await kb_call(_material, kb, wiki, material_id)


@router.get("/{material_id}/delete-preview")
async def delete_preview(material_id: str, wiki: WikiDep) -> KbDeletePreview:
    return preview_view(await kb_call(wiki.delete_preview, material_id))


@router.delete("/{material_id}")
async def delete_material(material_id: str, wiki: WikiDep, request: Request) -> KbDeletePreview:
    """What actually happened. 409 while the material is recorded or being added to the wiki.

    A speech material lets go of its technical session first: a running import stops and its
    temporary media is removed, and no restart tries to settle it again (QA E13, B41).
    """
    await kb_call(wiki.check_deletable, material_id)
    speech = getattr(request.app.state.runtime, "kb_speech", None)
    if speech is not None:
        await speech.release_deleted(material_id)
    return preview_view(await kb_call(wiki.delete_material, material_id))


@router.get("/{material_id}/corrections")
async def list_corrections(material_id: str, wiki: WikiDep) -> list[KbCorrection]:
    material, entries = await kb_call(wiki.corrections.corrections, material_id)
    return [correction_view(material, entry) for entry in entries]


async def _change(wiki: WikiService, correction_id: str, action: str) -> KbCorrectionChange:
    try:
        change = await wiki.change_correction(correction_id, action)
    except KnowledgeError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error
    return KbCorrectionChange(
        correction=correction_view(change.material_id, change.correction),
        affected_blocks=change.affected_blocks,
        job=job_view(change.job) if change.job is not None else None,
    )


@corrections_router.post("/{correction_id}/revert")
async def revert_correction(correction_id: str, wiki: WikiDep) -> KbCorrectionChange:
    """applied → reverted: the recognised text again; the wiki follows at once."""
    return await _change(wiki, correction_id, "revert")


@corrections_router.post("/{correction_id}/accept")
async def accept_correction(correction_id: str, wiki: WikiDep) -> KbCorrectionChange:
    """doubtful → applied."""
    return await _change(wiki, correction_id, "accept")


@corrections_router.post("/{correction_id}/keep")
async def keep_correction(correction_id: str, wiki: WikiDep) -> KbCorrectionChange:
    """doubtful → kept: the recognised text stays."""
    return await _change(wiki, correction_id, "keep")


@corrections_router.post("/{correction_id}/reapply")
async def reapply_correction(correction_id: str, wiki: WikiDep) -> KbCorrectionChange:
    """reverted → applied."""
    return await _change(wiki, correction_id, "reapply")
