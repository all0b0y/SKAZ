"""Private reading marks on a material."""

from typing import Annotated

from fastapi import APIRouter, Path, Query, Request
from pydantic.json_schema import SkipJsonSchema

from ..sources import figures, pages, reader, regions
from .deps import KbDep, kb_call
from .sources import get_sources

router = APIRouter(prefix="/kb/materials/{material_id}", tags=["kb"])


@router.get("/figures")
async def list_figures(request: Request, material_id: str) -> figures.KbFigures:
    return await kb_call(figures.list_figures, get_sources(request), material_id)


@router.post("/figures/{figure_id}/read")
async def read_figure(request: Request, material_id: str, figure_id: str) -> figures.KbFigure:
    return await kb_call(figures.read_figure, get_sources(request), material_id, figure_id)


@router.get("/text-regions")
async def text_regions(
    request: Request, material_id: str, page: Annotated[int | SkipJsonSchema[None], Query(ge=1)] = None,
) -> regions.KbTextRegions:
    return await kb_call(regions.text_regions, get_sources(request), material_id, page)


@router.get("/pages/{page}")
async def get_page(request: Request, material_id: str, page: Annotated[int, Path(ge=1)],
                   width: Annotated[int, Query(ge=1, le=3200)] = 1200) -> pages.KbPageImage:
    return await kb_call(pages.page_image, get_sources(request), material_id, page, width)


@router.post("/pages/{page}/read")
async def read_page(
    request: Request, material_id: str, page: Annotated[int, Path(ge=1)],
) -> pages.KbPageReading:
    return await kb_call(pages.read_page, get_sources(request), material_id, page)


@router.get("/slides")
async def get_slides(request: Request, material_id: str) -> pages.KbSlides:
    return await kb_call(pages.slides, get_sources(request), material_id)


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
