"""A selection shares a single wiki forecast and revision, including the last shared source."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from ..errors import KnowledgeError, LibraryConflict
from ..library.fsio import read_json
from ..library.library import file_stamp, material_stamp
from ..wiki.delete import PageRefView, plan_cleanup
from ..wiki.service import WikiService
from .deps import kb_call
from .materials import WikiDep

router = APIRouter()


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(min_length=1, max_length=5000)


class Confirmation(Selection):
    revision: str = Field(pattern="^[0-9a-f]{64}$")


class Item(BaseModel):
    id: str
    title: str
    error: str | None = None


class Forecast(BaseModel):
    revision: str
    items: list[Item]
    pages_changed: list[PageRefView]
    pages_removed: list[PageRefView]
    user_notes_kept: int
    reader_marks_removed: int
    claims_removed: int
    connections_removed: int


def _reader_marks(directory: Path, mid: str) -> tuple[int, list[str]]:
    """Do not normalize, reattach or persist an annotation while forecasting."""
    count = 0
    stamps = []
    for name in ("annotations.json", "bookmarks.json", "clips.json"):
        path = directory / name
        if path.is_symlink():
            raise LibraryConflict("Check this material’s reader data before deleting it.")
        try:
            stamp = file_stamp(path)
            marks = read_json(path)
        except FileNotFoundError:
            continue
        except ValueError as exc:
            raise LibraryConflict("This material’s reader data could not be checked.") from exc
        if not isinstance(marks, list) or any(not isinstance(mark, dict) or mark.get("material_id") != mid
                                             for mark in marks):
            raise LibraryConflict("Check this material’s reader data before deleting it.")
        stamps.append(name + stamp)
        count += len(marks)
    return count, stamps


def _forecast(
    wiki: WikiService, body: Selection, *, apply: bool = False,
) -> Forecast:
    kb = wiki.kb
    with kb.writing():
        library = kb.require()
        items: list[Item] = []
        directories: dict[str, str] = {}
        titles: dict[str, str] = {}
        digest = hashlib.sha256(library.library_id.encode())
        removed_marks = 0
        if len(set(body.ids)) != len(body.ids):
            raise LibraryConflict("This selection includes the same material more than once.")
        for mid in body.ids:
            record = kb.material_repo.get(mid)
            item = Item(id=mid, title=record.title if record else mid)
            items.append(item)
            try:
                wiki.check_deletable(mid)
                if record is None:
                    raise LibraryConflict("The material is unavailable. Refresh the list.")
                directory = library.locate_material(mid, hint=record.rel_dir)
                if library.relative(directory) != record.rel_dir:
                    raise LibraryConflict("The material has moved. Rescan the library.")
                source = library.root / record.source_file
                stamp = material_stamp(directory, source)
                marks, stamps = _reader_marks(directory, mid)
                removed_marks += marks
                digest.update(json.dumps([mid, record.source_file, stamp, stamps]).encode())
            except KnowledgeError as exc:
                item.error = exc.message
                continue
            except OSError:
                item.error = "The material is unavailable. Rescan the library."
                continue
            directories[mid] = record.rel_dir
            titles[mid] = record.title
        plan = None
        if directories:
            first = next(iter(directories))
            plan = plan_cleanup(kb, wiki.graph, first, titles[first], directories.pop(first),
                                additional=directories)
            for page in plan.pages:
                digest.update(page.ref.id.encode())
                digest.update(hashlib.sha256(page.original).digest())
                digest.update(hashlib.sha256((page.text or "").encode()).digest())
        forecast = Forecast(
            revision="", items=items, reader_marks_removed=removed_marks,
            pages_removed=plan.pages_removed if plan else [],
            pages_changed=plan.pages_changed if plan else [],
            claims_removed=plan.claims_removed if plan else 0,
            connections_removed=plan.connections_removed if plan else 0,
            user_notes_kept=plan.user_notes_kept if plan else 0,
        )
        digest.update(forecast.model_dump_json().encode())
        forecast.revision = digest.hexdigest()
        if isinstance(body, Confirmation):
            if body.revision != forecast.revision or not plan:
                raise LibraryConflict("The selection or wiki references changed. Review the preview again.")
            if apply:
                wiki.apply_removal(plan, titles)
        return forecast


@router.post("/delete-preview")
async def preview_selection(body: Selection, wiki: WikiDep) -> Forecast:
    return await kb_call(_forecast, wiki, body)


@router.post("/delete-confirm")
async def delete_selection(body: Confirmation, wiki: WikiDep, request: Request) -> Forecast:
    speech = getattr(request.app.state.runtime, "kb_speech", None)
    if speech is not None:
        # A running speech import owns its backing session. Check before releasing it,
        # and check again under the writer lock after switching off the event loop.
        preview = await kb_call(_forecast, wiki, body)
        for item in preview.items:
            if item.error is None:
                await speech.release_deleted(item.id)
    return await kb_call(_forecast, wiki, body, apply=True)
