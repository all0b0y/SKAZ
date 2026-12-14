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


@router.get("/annotations")
async def annotations(kb: KbDep, material_id: str) -> reader.KbAnnotations:
    return await kb_call(reader.annotations, kb, material_id)


@router.post("/annotations", status_code=201)
async def annotate(kb: KbDep, material_id: str, body: reader.KbAnnotationCreate) -> reader.KbAnnotation:
    return await kb_call(reader.annotate, kb, material_id, body)


@router.patch("/annotations/{annotation_id}")
async def edit_annotation(kb: KbDep, material_id: str, annotation_id: str,
                          body: reader.KbAnnotationPatch) -> reader.KbAnnotation:
    return await kb_call(reader.edit_annotation, kb, material_id, annotation_id, body)


@router.delete("/annotations/{annotation_id}")
async def remove_annotation(kb: KbDep, material_id: str, annotation_id: str) -> reader.KbAnnotation:
    return await kb_call(reader.edit_annotation, kb, material_id, annotation_id, None)
