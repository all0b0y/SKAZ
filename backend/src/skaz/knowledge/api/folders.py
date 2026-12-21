"""``/kb/folders``: material folders. Inbox always exists; only empty folders are deleted."""
from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Response

from ..store.records import FolderRecord
from .deps import KbDep, kb_call
from .schemas import KbFolder, KbFolderCreate, KbFolderRename

router = APIRouter(prefix="/kb/folders", tags=["kb"])


def folder_view(record: FolderRecord) -> KbFolder:
    return KbFolder(id=record.id, name=record.name, system=record.system,
                    material_count=record.material_count, created_at=record.created_at)


@router.get("")
async def list_folders(kb: KbDep, limit: Annotated[int | None, Query(ge=1, le=101)] = None,
                       q: Annotated[str, Query(max_length=255)] = '', user_only: bool = False,
                       after_rank: Annotated[int | None, Query(ge=0, le=3)] = None,
                       after_key: str | None = None, after_id: str | None = None,
                       id: str | None = None) -> list[KbFolder]:
    cursor = None
    if after_rank is not None and after_key is not None and after_id is not None:
        cursor = (after_rank, after_key, after_id)
    elif any(part is not None for part in (after_rank, after_key, after_id)):
        raise HTTPException(422, 'The folder cursor needs rank, name and ID.')
    if id is not None:
        record = await kb_call(kb.folder_repo.get, id)
        return [folder_view(record)] if record else []
    if limit is not None or cursor or q or user_only:
        rows = await kb_call(kb.folder_repo.catalog, limit or 50, after=cursor, query=q, user_only=user_only)
    else:
        rows = await kb_call(kb.folders)
    return [folder_view(record) for record in rows]


@router.get('/totals')
async def folder_totals(kb: KbDep) -> dict[str, int]:
    return await kb_call(kb.folder_repo.totals)


@router.post("", status_code=201)
async def create_folder(body: KbFolderCreate, kb: KbDep) -> KbFolder:
    return folder_view(await kb_call(kb.create_folder, body.name))


@router.patch("/{folder_id}")
async def rename_folder(
    folder_id: str, body: KbFolderRename, kb: KbDep,
    expected_name: Annotated[str | None, Query(max_length=255, include_in_schema=False)] = None,
) -> KbFolder:
    return folder_view(await kb_call(kb.rename_folder, folder_id, body.name, expected_name))


@router.delete("/{folder_id}", status_code=204, response_class=Response)
async def delete_folder(
    folder_id: str, kb: KbDep,
    expected_name: Annotated[str | None, Query(max_length=255, include_in_schema=False)] = None,
) -> Response:
    await kb_call(kb.delete_folder, folder_id, expected_name)
    return Response(status_code=204)
