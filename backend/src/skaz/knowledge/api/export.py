"""``/kb/export``: the wiki as plain Markdown plus the materials' .md into a chosen folder (B20);
``/kb/export/items``: only the chosen chats, pages and materials (0.3.1 F5)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query

from ..errors import KnowledgeError
from ..service import KnowledgeService
from ..wiki.export import ChatFile, export_items
from .chats import ChatsDep
from .deps import kb_call
from .ingest import job_view
from .schemas_ingest import KbJob
from .schemas_wiki2 import (
    KbExportItemsRequest,
    KbExportItemsResult,
    KbExportRequest,
    KbExportSkipped,
    KbExportTarget,
    KbExportWritten,
)
from .wiki import WikiDep

router = APIRouter(prefix="/kb/export", tags=["kb"])


@router.get("/target")
async def export_target(
    wiki: WikiDep, path: Annotated[str, Query(min_length=1, max_length=4096)]
) -> KbExportTarget:
    """Whether the folder (picked in the native chooser) may receive the export; changes nothing."""
    target = await kb_call(wiki.export_target, path)
    return KbExportTarget(
        path=target.path, reason=target.reason, non_empty=target.non_empty, entries=target.entries
    )


@router.post("", status_code=202)
async def start_export(body: KbExportRequest, wiki: WikiDep) -> KbJob:
    """An ``export`` job; 409 for a folder inside the library or a non-empty one without ``overwrite``."""
    try:
        return job_view(await wiki.export(body.path, overwrite=body.overwrite))
    except KnowledgeError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error


BB_PROJECTION_REQUIRED = "The BB conversation couldn't be read for export."


def bound_chat_ids(kb: KnowledgeService, body: KbExportItemsRequest) -> set[str]:
    ids = {item.id for item in body.items if item.type == "chat"}
    if not ids:
        return set()
    placeholders = ",".join("?" for _ in ids)
    with kb.db.read() as connection:
        rows = connection.execute(
            f"SELECT chat_id FROM bb_chat_bindings WHERE chat_id IN ({placeholders})", tuple(ids),
        )
        return {str(row["chat_id"]) for row in rows}


async def render_legacy_chats(body: KbExportItemsRequest, chats: ChatsDep) -> dict[str, ChatFile | str]:
    bound = await kb_call(bound_chat_ids, chats.kb, body)
    rendered: dict[str, ChatFile | str] = {}
    for item in body.items:
        if item.type != "chat" or item.id in rendered:
            continue
        if item.id in bound:
            rendered[item.id] = BB_PROJECTION_REQUIRED
            continue
        try:
            exported = await chats.export(item.id)
        except KnowledgeError as error:
            rendered[item.id] = error.message
        else:
            rendered[item.id] = ChatFile(exported.file_name, exported.markdown)
    return rendered


def write_chosen(kb: KnowledgeService, body: KbExportItemsRequest,
                 rendered: Mapping[str, ChatFile | str], *,
                 verified: frozenset[str] = frozenset()) -> KbExportItemsResult:
    current = dict(rendered)
    for chat_id in bound_chat_ids(kb, body) - verified:
        current[chat_id] = BB_PROJECTION_REQUIRED
    result = export_items(
        kb, body.path, [(item.type, item.id) for item in body.items], overwrite=body.overwrite, chats=current,
    )
    return KbExportItemsResult(
        written=[KbExportWritten(type=kind, id=item_id, file=file)
                 for kind, item_id, file in result.written],
        skipped=[KbExportSkipped(type=kind, id=item_id, reason=reason)
                 for kind, item_id, reason in result.skipped],
    )


@router.post("/items")
async def export_chosen(body: KbExportItemsRequest, chats: ChatsDep) -> KbExportItemsResult:
    """Write the selected legacy chats, pages and materials with the existing folder rules."""
    rendered = await render_legacy_chats(body, chats)
    return await kb_call(write_chosen, chats.kb, body, rendered)
