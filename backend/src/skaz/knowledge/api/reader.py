"""Private reading marks on a material."""

from fastapi import APIRouter

from ..sources import reader
from .deps import KbDep, kb_call

router = APIRouter(prefix="/kb/materials/{material_id}", tags=["kb"])


@router.get("/bookmarks")
async def bookmarks(kb: KbDep, material_id: str) -> reader.KbBookmarks:
    return await kb_call(reader.bookmarks, kb, material_id)


@router.post("/bookmarks", status_code=201)
async def bookmark(kb: KbDep, material_id: str, payload: reader.KbBookmarkCreate) -> reader.KbBookmark:
    return await kb_call(reader.add_bookmark, kb, material_id, payload)


@router.delete("/bookmarks/{bookmark_id}")
async def unbookmark(kb: KbDep, material_id: str, bookmark_id: str) -> reader.KbBookmark:
    return await kb_call(reader.delete_bookmark, kb, material_id, bookmark_id)
