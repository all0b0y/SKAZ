"""Short-lived undo for annotations and saved moments in the Paper reader."""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from typing import Literal

from fastapi import APIRouter, HTTPException, Request

from ..errors import NotFound
from ..service import KnowledgeService
from ..sources.clips import KbClip
from ..sources.reader import KbAnnotation, records
from .deps import KbDep, kb_call

router = APIRouter(prefix="/kb/paper/materials", tags=["paper"], include_in_schema=False)

# Reader undo restores the exact record, including its id and any retained frame.
# The desktop never supplies record data or file names for restoration.
Collection = Literal["annotations", "clips"]
Mark = KbAnnotation | KbClip
_UNDO_SECONDS = 12


@dataclass(frozen=True)
class _Removed:
    library_id: str
    collection: Collection
    index: int
    mark: Mark
    expires: float


def _edit_mark(kb: KnowledgeService, material_id: str, collection: Collection, mark_id: str,
               undo: _Removed | None = None) -> _Removed:
    model: type[Mark] = KbAnnotation if collection == "annotations" else KbClip
    with records(kb, material_id, f"{collection}.json", model) as items:
        library_id = kb.require().library_id
        if undo is None:
            for index, mark in enumerate(items):
                if mark.id == mark_id:
                    items.pop(index)
                    return _Removed(library_id, collection, index, mark, time.monotonic() + _UNDO_SECONDS)
            raise NotFound("This mark no longer exists.")
        if (
            undo.library_id != library_id or undo.collection != collection
            or undo.mark.material_id != material_id or undo.mark.id != mark_id
            or time.monotonic() >= undo.expires or any(item.id == mark_id for item in items)
        ):
            raise NotFound("This deletion can no longer be undone.")
        items.insert(undo.index, undo.mark)
        return undo


@router.delete("/{material_id}/{collection}/{mark_id}")
async def remove_mark(kb: KbDep, request: Request, material_id: str,
                      collection: Collection, mark_id: str) -> Mark:
    removed = await kb_call(_edit_mark, kb, material_id, collection, mark_id)
    state = request.app.state
    state.removed_mark = removed

    def expire() -> None:
        if state.removed_mark is removed:
            state.removed_mark = None

    asyncio.get_running_loop().call_later(_UNDO_SECONDS, expire)
    return removed.mark


@router.post("/{material_id}/{collection}/{mark_id}/restore")
async def restore_mark(kb: KbDep, request: Request, material_id: str,
                       collection: Collection, mark_id: str) -> Mark:
    state = request.app.state
    removed = getattr(state, "removed_mark", None)
    if not isinstance(removed, _Removed):
        raise HTTPException(404, "This deletion can no longer be undone.")
    await kb_call(_edit_mark, kb, material_id, collection, mark_id, removed)
    if state.removed_mark is removed:
        state.removed_mark = None
    return removed.mark
