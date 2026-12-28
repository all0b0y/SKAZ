"""``/kb/wiki``: pages with their blocks, editing, recheck, "Find connections"; ``/kb/graph``; rescan."""

from __future__ import annotations

from typing import Annotated, Literal, cast

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response

from ..corrections.settings import RecognitionSettings
from ..errors import KnowledgeError
from ..library.layout import STUDY_KINDS
from ..markdown.page import PageKind
from ..sources.card_window import is_stored_card
from ..sources.recognition import read_scans
from ..store.records import PageRecord
from ..wiki.history import history
from ..wiki.links import LinkView
from ..wiki.note_drafts import KbDiscarded, KbDraftJob, KbSaveNote
from ..wiki.page_ops import PageDeletePlan
from ..wiki.service import PageDetail, WikiService
from .deps import KbDep, kb_call
from .graph import graph_response
from .ingest import job_view
from .schemas import KbBlock, KbBlockLink, KbCitation, KbPage, KbPageRef, KbPageSummary
from .schemas_ingest import KbJob
from .schemas_wiki2 import (
    KbBlockCreate,
    KbBlockUpdate,
    KbCompactGraph,
    KbDeletedPage,
    KbDeletedPages,
    KbGraph,
    KbMergedPage,
    KbPageChoice,
    KbPageDecision,
    KbPageDeletePreview,
    KbPageFile,
    KbPageHistory,
    KbPageLinking,
    KbPageMerge,
    KbPageRecovery,
    KbPageRename,
    KbRecognitionSettings,
    KbRecognitionSettingsUpdate,
    KbRescanResult,
    KbReviewPage,
    KbReviewPages,
    KbSourceKept,
    KbWikiFile,
)
from .sources import get_sources

router = APIRouter(prefix="/kb/wiki", tags=["kb"])
#: ``/kb/graph`` and ``/kb/library/rescan`` (W2) live outside the ``/kb/wiki`` prefix.
graph_router = APIRouter(tags=["kb"])


def get_wiki(request: Request) -> WikiService:
    return cast(WikiService, request.app.state.runtime.kb_wiki)


WikiDep = Annotated[WikiService, Depends(get_wiki)]


def summary_view(record: PageRecord) -> KbPageSummary:
    return KbPageSummary.model_validate(
        {
            "id": record.id,
            "kind": record.kind,
            "title": record.title,
            "original": record.original,
            "aliases": list(record.aliases),
            "folders": list(record.folders),
            "sources": list(record.sources),
            "language": record.language,
        }
    )


def _link_view(link: LinkView) -> KbBlockLink:
    return KbBlockLink(
        target=link.target,
        page=KbPageRef(id=link.page_id, kind=cast(PageKind, link.page_kind), title=link.page_title or "")
        if link.page_id else None,
        material_id=link.material_id,
    )


def page_view(detail: PageDetail) -> KbPage:
    view = detail.view
    return KbPage.model_validate(
        {
            "id": view.id,
            "kind": view.kind,
            "title": view.title,
            "original": view.original,
            "aliases": list(view.aliases),
            "folders": list(view.folders),
            "sources": list(view.sources),
            "language": view.language,
            "blocks": [
                KbBlock.model_validate(
                    {
                        "id": entry.id,
                        "kind": entry.kind,
                        "owner": entry.owner,
                        "marked": entry.marked,
                        "section": entry.section,
                        "text": entry.text,
                        "hash": entry.hash,
                        "citations": [
                            KbCitation(
                                material_id=c.material_id,
                                seg=c.seg,
                                available=c.available,
                                material_title=c.material_title,
                                start_ms=c.start_ms,
                                end_ms=c.end_ms,
                                page=c.page,
                                quote=c.quote,
                                index=c.index,
                            )
                            for c in entry.citations
                        ],
                        "links": [_link_view(link) for link in detail.links.get(entry.id, [])],
                    }
                )
                for entry in view.entries
            ],
            "related": [KbPageRef.model_validate(ref.__dict__) for ref in detail.related],
            "mentioned_in": [KbPageRef.model_validate(ref.__dict__) for ref in detail.mentioned_in],
            "folder_names": detail.folder_names,
            "updated_at": detail.updated_at,
            "is_analysis_source_forbidden": view.kind == "analysis",
        }
    )


@router.get('/catalog/counts')
async def section_counts(kb: KbDep) -> dict[str, int]:
    return await kb_call(kb.page_repo.section_counts)


@router.get('/catalog')
async def catalog(kb: KbDep, kind: Literal['concept', 'note', 'analysis', 'folder'] | None = None,
                  ids: Annotated[str | None, Query(max_length=2048)] = None,
                  limit: Annotated[int, Query(ge=1, le=101)] = 50,
                  after_key: str | None = None, after_id: str | None = None) -> list[KbPageRef]:
    recent = list(dict.fromkeys(ids.split(','))) if ids else []
    if (
        (kind is None) == (ids is None)
        or len(recent) > 16
        or (after_key is None) != (after_id is None)
        or (ids and after_id)
    ):
        raise HTTPException(422, 'Choose one section with a complete cursor, or up to 16 recent page IDs.')
    rows = await kb_call(kb.page_repo.catalog, kind, recent, after_key, after_id, limit)
    return [KbPageRef.model_validate(row) for row in rows]


@router.get("/pages")
async def list_pages(
    kb: KbDep, kind: PageKind | None = None, folder_id: str | None = None
) -> list[KbPageSummary]:
    """Wiki pages. Decks and tests live in ``/kb/study-library`` (N4-7): only asked by their kind here."""
    pages = await kb_call(kb.pages, kind=kind, folder_id=folder_id)
    return [summary_view(record) for record in pages if kind is not None or record.kind not in STUDY_KINDS]


@graph_router.post("/kb/materials/{material_id}/note-drafts", status_code=202)
async def start_draft(material_id: str, wiki: WikiDep) -> KbDraftJob:
    try:
        return await wiki.note_drafts.start(material_id)
    except KnowledgeError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error


@graph_router.get("/kb/materials/{material_id}/note-drafts/{draft_id}")
async def get_draft(material_id: str, draft_id: str, wiki: WikiDep) -> KbDraftJob:
    try:
        return wiki.note_drafts.read(material_id, draft_id)
    except KnowledgeError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error


@graph_router.delete("/kb/materials/{material_id}/note-drafts/{draft_id}")
async def discard_draft(material_id: str, draft_id: str, wiki: WikiDep) -> KbDiscarded:
    try:
        return await wiki.note_drafts.discard(material_id, draft_id)
    except KnowledgeError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error


@router.post("/notes", status_code=201)
async def save_note(body: KbSaveNote, wiki: WikiDep) -> KbPage:
    return page_view(await kb_call(wiki.save_note, body))


@router.get("/pages/{page_id}")
async def read_page(page_id: str, wiki: WikiDep) -> KbPage:
    """Re-reads the page file first: an external edit is detected when the page is opened."""
    return page_view(await kb_call(wiki.page, page_id))


@router.get("/pages/{page_id}/history")
async def page_history(page_id: str, kb: KbDep) -> KbPageHistory:
    return KbPageHistory.model_validate({"versions": await kb_call(history, kb, page_id)})


@router.post("/pages/{page_id}/history/{version}/restore")
async def restore_page(page_id: str, version: int, wiki: WikiDep) -> KbPage:
    return page_view(await kb_call(wiki.restore_page, page_id, version))


@router.get("/files/{name}")
async def read_wiki_file(name: Literal["index", "log"], wiki: WikiDep) -> KbWikiFile:
    """``Wiki/index.md`` or ``Wiki/log.md``, read-only, with its links resolved (B20)."""
    text, links = await kb_call(wiki.wiki_file, name)
    return KbWikiFile(name=name, text=text, links=[_link_view(link) for link in links])


@router.get("/pages/{page_id}/file")
async def page_file(page_id: str, wiki: WikiDep) -> KbPageFile:
    """The page's file on disk, for the main process only (Show in Finder, Open in Obsidian, B20).

    The renderer never calls it (the IPC policy refuses it): main checks the path lies inside the
    library root before it hands it to Finder or Obsidian.
    """
    return KbPageFile(path=await kb_call(wiki.page_file, page_id))


@router.patch("/pages/{page_id}")
async def rename_page(page_id: str, body: KbPageRename, wiki: WikiDep) -> KbPage:
    """Rename a page; every [[link]] to it is rewritten (B20). 409 for a taken name."""
    return page_view(await kb_call(wiki.rename_page, page_id, body.title))


def _delete_view(plan: PageDeletePlan) -> KbPageDeletePreview:
    return KbPageDeletePreview(
        page=KbPageRef(id=plan.page.id, kind=cast(PageKind, plan.page.kind), title=plan.page.title),
        undo_id=plan.undo_id,
        linking_pages=[
            KbPageLinking(
                page=KbPageRef(id=item.ref.id, kind=cast(PageKind, item.ref.kind), title=item.ref.title),
                links=item.links,
                in_your_notes=item.in_user_text,
            )
            for item in plan.linking
        ],
        links_unlinked=plan.links_unlinked,
        user_notes=plan.user_notes,
        sources=[KbSourceKept(id=material_id, title=title) for material_id, title in plan.sources],
    )


@router.post("/pages/{page_id}/merge")
async def merge_page(page_id: str, body: KbPageMerge, wiki: WikiDep) -> KbMergedPage:
    return KbMergedPage(undo_id=await kb_call(wiki.merge_page, page_id, body.into_id))


@router.post("/merges/{undo_id}/undo")
async def undo_merge(undo_id: str, wiki: WikiDep) -> KbPageRecovery:
    await kb_call(wiki.undo_merge, undo_id)
    return KbPageRecovery(warnings=[])


@router.get("/check")
async def pages_to_check(wiki: WikiDep) -> KbReviewPages:
    rows = await kb_call(wiki.pages_to_check)
    return KbReviewPages(pages=[KbReviewPage.model_validate(row, from_attributes=True) for row in rows])


@router.post("/check/{page_id}")
async def choose_page(page_id: str, body: KbPageChoice, wiki: WikiDep) -> KbPageDecision:
    key = await kb_call(wiki.check_page, page_id, body.choice, body.revision)
    return KbPageDecision(undo_id=key)


@router.get("/recently-deleted")
async def recently_deleted(wiki: WikiDep) -> KbDeletedPages:
    pages = await kb_call(wiki.deleted_pages)
    return KbDeletedPages(pages=[KbDeletedPage(undo_id=p.undo_id, title=p.title) for p in pages])


@router.post("/recently-deleted/{undo_id}/restore")
async def bring_back(undo_id: str, wiki: WikiDep) -> KbPageRecovery:
    return KbPageRecovery(warnings=await kb_call(wiki.bring_back, undo_id))


@router.get("/pages/{page_id}/delete-preview")
async def page_delete_preview(page_id: str, wiki: WikiDep) -> KbPageDeletePreview:
    """What deleting the page would do; changes nothing."""
    return _delete_view(await kb_call(wiki.page_delete_preview, page_id))


@router.delete("/pages/{page_id}")
async def delete_page(page_id: str, wiki: WikiDep) -> KbPageDeletePreview:
    """Delete the page: links to it are unlinked, its sources stay."""
    return _delete_view(await kb_call(wiki.delete_page, page_id))


@router.put("/pages/{page_id}/blocks/{block_id}")
async def update_block(page_id: str, block_id: str, body: KbBlockUpdate, wiki: WikiDep) -> KbPage:
    """An agent block becomes ``user_edited`` (ingest never rewrites it); a note stays the user's."""
    return page_view(await kb_call(wiki.update_block, page_id, block_id, body.text))


@router.post("/pages/{page_id}/blocks", status_code=201)
async def add_block(page_id: str, body: KbBlockCreate, wiki: WikiDep) -> KbPage:
    """A new ``user_note`` (after a block, at the end of a section, or under "My notes")."""
    return page_view(
        await kb_call(
            wiki.add_note, page_id, body.text, after_block_id=body.after_block_id, section=body.section
        )
    )


@router.delete("/pages/{page_id}/blocks/{block_id}")
async def delete_block(page_id: str, block_id: str, wiki: WikiDep) -> KbPage:
    """Only the user's own notes; 409 for agent statements."""
    return page_view(await kb_call(wiki.delete_note, page_id, block_id))


@router.post("/pages/{page_id}/blocks/{block_id}/recheck", status_code=202)
async def recheck_block(page_id: str, block_id: str, wiki: WikiDep) -> KbJob:
    """The agent rewrites the block from its sources; it stays (or becomes again) the agent's."""
    try:
        return job_view(await wiki.recheck(page_id, block_id))
    except KnowledgeError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error


@router.post("/connections/find", status_code=202)
async def find_connections(wiki: WikiDep) -> KbJob:
    """ "Find connections" across the whole wiki (and disagreements between sources). 409 while one runs."""
    try:
        return job_view(await wiki.find_connections_now())
    except KnowledgeError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error


def recognition_view(settings: RecognitionSettings) -> KbRecognitionSettings:
    return KbRecognitionSettings(engine=settings.engine, model=settings.model, effort=settings.effort)


@graph_router.get("/kb/settings/recognition")
async def read_recognition_settings(wiki: WikiDep) -> KbRecognitionSettings:
    return recognition_view(await kb_call(wiki.recognition_settings))


@graph_router.put("/kb/settings/recognition")
async def update_recognition_settings(
    body: KbRecognitionSettingsUpdate, wiki: WikiDep
) -> KbRecognitionSettings:
    return recognition_view(
        await kb_call(wiki.update_recognition, engine=body.engine, model=body.model, effort=body.effort)
    )


@graph_router.post("/kb/materials/{material_id}/recognition-check", status_code=202)
async def check_recognition_again(
    material_id: str, request: Request, wiki: WikiDep, page: int | None = Query(None, ge=1),
) -> KbJob:
    """Read still-unrecognised scans locally or check a recording for transcription errors."""
    try:
        record = await kb_call(wiki.kb.material_repo.get, material_id)
        if record is not None and is_stored_card(record):
            return job_view(await read_scans(wiki, get_sources(request), record, page=page))
        if page is not None:
            raise HTTPException(status_code=422, detail="Only stored documents have scanned pages.")
        return job_view(await wiki.check_recognition_again(material_id))
    except KnowledgeError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error


@graph_router.post("/kb/materials/{material_id}/recognition-check/{job_id}/cancel")
async def stop_scan(material_id: str, job_id: str, wiki: WikiDep) -> KbJob:
    """Stop a local OCR pass before it starts appending fragments."""
    try:
        await wiki.jobs.stop_scan(material_id, job_id)
        return job_view(await kb_call(wiki.ingest.job, job_id))
    except KnowledgeError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error


@graph_router.get("/kb/graph", response_model=KbGraph | KbCompactGraph,
                  responses={304: {"description": "Graph unchanged"}})
async def read_graph(
    request: Request, wiki: WikiDep, folder_id: str | None = None,
    page_id: str | None = None, view: Literal["full", "compact"] = "full",
) -> Response:
    """The library graph, or a page and its incident edges. Use compact for canvas layout."""
    return await kb_call(graph_response, wiki, folder_id, page_id, view, request.headers.get("If-None-Match"))


@graph_router.post("/kb/library/rescan")
async def rescan_library(wiki: WikiDep) -> KbRescanResult:
    """Read the whole library again now (outside edits); how many pages changed."""
    return KbRescanResult(pages_changed=await kb_call(wiki.rescan))
