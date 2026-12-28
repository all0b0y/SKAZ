"""Private reading marks on a material."""

import asyncio
from typing import Annotated

from fastapi import APIRouter, HTTPException, Path, Query, Request
from pydantic import BaseModel, ConfigDict, Field
from pydantic.json_schema import SkipJsonSchema

from ..agents import redraw_choice
from ..keyed_locks import KeyedLocks
from ..service import KnowledgeService
from ..sources import figures, pages, reader, regions
from .deps import KbDep, kb_call
from .sources import get_sources

router = APIRouter(prefix="/kb/materials/{material_id}", tags=["kb"])
_DIAGRAM_LOCKS = KeyedLocks()
settings_router = APIRouter(prefix="/kb/settings", tags=["kb"])


@settings_router.get("/redraw")
async def redraw_settings(request: Request) -> redraw_choice.RedrawSettings:
    return await redraw_choice.settings_view(request.app.state.runtime.kb_background_agents)


@settings_router.get("/redraw/models/{engine}")
async def redraw_models(request: Request, engine: redraw_choice.RedrawEngine) -> dict[str, list[str]]:
    try:
        return await redraw_choice.available_models(request.app.state.runtime.kb_background_agents, engine)
    except redraw_choice.DiagramAgentError as error:
        raise HTTPException(status_code=422, detail=error.message) from None


@settings_router.put("/redraw")
async def choose_redraw(request: Request, body: redraw_choice.RedrawChoice) -> redraw_choice.RedrawSettings:
    agents = request.app.state.runtime.kb_background_agents
    try:
        await redraw_choice.resolve(agents, body)
    except redraw_choice.DiagramAgentError as error:
        raise HTTPException(status_code=422, detail=error.message) from None
    await kb_call(body.save, agents.settings)
    return redraw_choice.RedrawSettings(choice=body, reason=None)


@router.get("/figures")
async def list_figures(request: Request, material_id: str) -> figures.KbFigures:
    return await kb_call(figures.list_figures, get_sources(request), material_id)


@router.post("/figures/{figure_id}/read")
async def read_figure(request: Request, material_id: str, figure_id: str) -> figures.KbFigure:
    return await kb_call(figures.read_figure, get_sources(request), material_id, figure_id)


@router.post("/figures/{figure_id}/regions/{region}/read")
async def read_chart_region(
    request: Request, material_id: str, figure_id: str, region: Annotated[int, Path(ge=0)],
) -> figures.KbFigure:
    return await kb_call(figures.read_chart_region, get_sources(request), material_id, figure_id, region)


class DiagramRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    choice: redraw_choice.RedrawChoice
    orientation: str = Field(default="0", pattern=r"^(?:0|90|180|270)x?y?$")
    retry: bool = False
    operation: str = Field(pattern=r"^[a-zA-Z0-9_-]{12,80}$")


_RUNNING: dict[tuple[int, str, str, str], asyncio.Task[figures.KbFigureDiagram]] = {}


@router.delete("/figures/{figure_id}/requests/{operation}")
async def cancel_redraw(request: Request, material_id: str, figure_id: str, operation: str) -> bool:
    task = _RUNNING.get((id(get_sources(request).kb), material_id, figure_id, operation))
    return bool(task and task.cancel())


@router.delete("/figures/{figure_id}/diagrams/{region}/{variant}")
async def discard_redraw(
    request: Request, material_id: str, figure_id: str, region: int, variant: str,
) -> bool:
    from ..sources.figure_diagrams import reject

    await kb_call(reject, get_sources(request), material_id, figure_id, region, variant)
    return True


@router.post("/figures/{figure_id}/diagram")
async def redraw_figure(
    request: Request, material_id: str, figure_id: str, body: DiagramRequest,
) -> figures.KbFigureDiagram:
    return await _start(request, material_id, figure_id, None, body)


@router.post("/figures/{figure_id}/regions/{region}/diagram")
async def redraw_region(
    request: Request, material_id: str, figure_id: str, region: Annotated[int, Path(ge=0)],
    body: DiagramRequest,
) -> figures.KbFigureDiagram:
    return await _start(request, material_id, figure_id, region, body)


def redrawing(kb: KnowledgeService) -> bool:
    return any(key[0] == id(kb) for key in _RUNNING)


async def _start(
    request: Request, material_id: str, figure_id: str, region: int | None, body: DiagramRequest,
) -> figures.KbFigureDiagram:
    key = (id(get_sources(request).kb), material_id, figure_id, body.operation)
    if key in _RUNNING:
        raise HTTPException(409, "This redraw is already running.")
    task = asyncio.create_task(_redraw(request, material_id, figure_id, region, body))
    _RUNNING[key] = task
    try:
        return await task
    except asyncio.CancelledError:
        return figures.KbFigureDiagram.unavailable("Redraw cancelled.", body.choice.name)
    finally:
        _RUNNING.pop(key, None)


async def _redraw(
    request: Request, material_id: str, figure_id: str, region: int | None, body: DiagramRequest,
) -> figures.KbFigureDiagram:
    from ..agents import figure_diagram
    from ..sources import figure_diagrams

    sources = get_sources(request)
    agents = request.app.state.runtime.kb_background_agents
    async with _DIAGRAM_LOCKS.hold(f"{id(sources.kb)}:{material_id}:{figure_id}:{region}"):
        crop = await kb_call(figure_diagrams.prepare, sources, material_id, figure_id, region,
                             body.choice, body.orientation, body.retry)
        if isinstance(crop, figures.KbFigureDiagram):
            return crop
        if body.choice != await kb_call(redraw_choice.saved, agents.settings):
            raise HTTPException(409, "The redraw model changed. Check Settings and retry.")
        try:
            raw = await figure_diagram.redraw_diagram(
                agents, material_id=material_id, figure_id=figure_id, choice=body.choice,
                page=crop.page, digest=crop.digest, png=crop.png, page_text=crop.page_text,
            )
        except redraw_choice.DiagramAgentError as error:
            return figures.KbFigureDiagram.unavailable(error.message, body.choice.name)
        return await kb_call(figure_diagrams.complete, sources, crop, raw)


@router.get("/text-regions")
async def text_regions(
    request: Request, material_id: str, page: Annotated[int | SkipJsonSchema[None], Query(ge=1)] = None,
    words: bool = False,
) -> regions.KbTextRegions:
    return await kb_call(regions.text_regions, get_sources(request), material_id, page, words)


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


@router.post("/annotations/batch", status_code=201)
async def annotate_batch(kb: KbDep, material_id: str, body: reader.KbAnnotationBatch) -> reader.KbAnnotations:
    return await kb_call(reader.annotate_batch, kb, material_id, body)


@router.patch("/annotations/{annotation_id}")
async def edit_annotation(kb: KbDep, material_id: str, annotation_id: str,
                          body: reader.KbAnnotationPatch) -> reader.KbAnnotation:
    return await kb_call(reader.edit_annotation, kb, material_id, annotation_id, body)


@router.delete("/annotations/{annotation_id}")
async def remove_annotation(kb: KbDep, material_id: str, annotation_id: str) -> reader.KbAnnotation:
    return await kb_call(reader.edit_annotation, kb, material_id, annotation_id, None)
