"""Reader records travel with the material and survive an index rebuild."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import TypeVar

from pydantic import BaseModel, Field, ValidationError

from ..errors import KnowledgeError, LibraryUnavailable, NotFound
from ..ids import new_id, utc_now_ms
from ..library.fsio import dump_json, read_json, write_atomic
from ..service import KnowledgeService
from .material_info import read_intake, unreadable_pages


class ReaderInvalid(KnowledgeError):
    status_code = 422


class ReaderRecord(BaseModel):
    id: str
    material_id: str
    created_at: str


class KbBookmarkCreate(BaseModel):
    page: int | None = Field(ge=1, strict=True)
    fragment_id: str | None


class KbBookmark(ReaderRecord, KbBookmarkCreate):
    pass


class KbBookmarks(BaseModel):
    bookmarks: list[KbBookmark]


T = TypeVar("T", bound=ReaderRecord)


@contextmanager
def records(kb: KnowledgeService, material_id: str, name: str, model: type[T]) -> Iterator[list[T]]:
    """Validate before editing. Never replace a damaged file with an empty list."""
    with kb.writing():
        record = kb.material_repo.get(material_id)
        if record is None:
            raise NotFound("Material not found.")
        directory = kb.require().locate_material(material_id, hint=record.rel_dir)
        path = directory / name
        if path.is_symlink():
            raise LibraryUnavailable("Reader data must be stored inside its material.")
        try:
            raw = read_json(path)
        except FileNotFoundError:
            raw = []
        except ValueError as error:
            raise LibraryUnavailable("Cannot read this material’s reader data.") from error
        try:
            if not isinstance(raw, list):
                raise LibraryUnavailable("Invalid reader data for this material.")
            rows = [model.model_validate(item) for item in raw]
        except ValidationError as error:
            raise LibraryUnavailable("Invalid reader data for this material.") from error
        if any(row.material_id != material_id for row in rows):
            raise LibraryUnavailable("Reader data belongs to another material.")
        yield rows
        updated = [row.model_dump(mode="json") for row in rows]
        if updated != raw:
            write_atomic(path, dump_json(updated))


def bookmarks(kb: KnowledgeService, material_id: str) -> KbBookmarks:
    with records(kb, material_id, "bookmarks.json", KbBookmark) as rows:
        return KbBookmarks(bookmarks=rows)


def add_bookmark(kb: KnowledgeService, material_id: str, target: KbBookmarkCreate) -> KbBookmark:
    with records(kb, material_id, "bookmarks.json", KbBookmark) as rows:
        fragments = kb.material_repo.fragments(material_id)
        if target.fragment_id is not None:
            fragment = next((f for f in fragments if f.id == target.fragment_id), None)
            if not fragment or (target.page is not None and target.page != fragment.page):
                raise ReaderInvalid("Choose a fragment on this page.")
        elif target.page is None:
            raise ReaderInvalid("Choose a page or a passage to bookmark.")
        elif not any(f.page == target.page for f in fragments):
            directory = kb.require().locate_material(material_id)
            if target.page not in unreadable_pages(directory, read_intake(directory)):
                raise ReaderInvalid("Page not found in this material.")
        for mark in rows:
            if (mark.page, mark.fragment_id) == (target.page, target.fragment_id):
                return mark
        mark = KbBookmark(
            id=new_id("bm"), material_id=material_id, created_at=utc_now_ms(), **target.model_dump()
        )
        rows.append(mark)
        return mark


def remove_record(rows: list[T], identity: str) -> T:
    for index, row in enumerate(rows):
        if row.id == identity:
            return rows.pop(index)
    raise NotFound("This mark no longer exists.")


def delete_bookmark(kb: KnowledgeService, material_id: str, bookmark_id: str) -> KbBookmark:
    with records(kb, material_id, "bookmarks.json", KbBookmark) as rows:
        return remove_record(rows, bookmark_id)
