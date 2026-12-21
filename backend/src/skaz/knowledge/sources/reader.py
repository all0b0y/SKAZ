"""Reader records travel with the material and survive an index rebuild."""

import hashlib
import json
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from typing import Literal, TypeVar

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ..errors import KnowledgeError, LibraryUnavailable, NotFound
from ..ids import new_id, utc_now_ms
from ..library.fsio import dump_json, read_json, write_atomic
from ..service import KnowledgeService
from ..store.records import FragmentRecord, MaterialRecord
from .material_info import read_intake, unreadable_pages


class ReaderInvalid(KnowledgeError):
    status_code = 422


def reader_version(record: MaterialRecord, fragments: Sequence[FragmentRecord]) -> str:
    """Stable across moves and index rebuilds, sensitive to edits and changed coordinates."""
    origin = record.origin or {}
    digest = hashlib.sha256(str(origin.get("sha256") or "").encode())
    versions = {k: origin[k] for k in ("stored_sha256", "extraction_version", "card_revision", "ocr_refresh")
                if origin.get(k)}
    if versions:
        digest.update(json.dumps(versions, sort_keys=True, separators=(",", ":")).encode())
    for row in fragments:
        digest.update(json.dumps([row.id, row.page, row.start_ms, row.end_ms, row.text],
                                 ensure_ascii=False, separators=(",", ":")).encode())
    return digest.hexdigest()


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
def records(kb: KnowledgeService, material_id: str, name: str, model: type[T], *,
            persist: bool = True) -> Iterator[list[T]]:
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
        if not persist:
            return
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
            intake = read_intake(directory)
            count = intake.get("pages")
            if (not isinstance(count, int) or target.page > count) and (
                target.page not in unreadable_pages(directory, intake)
            ):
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


class KbAnchor(BaseModel):
    fragment_id: str
    start: int = Field(ge=0, strict=True)
    end: int = Field(gt=0, strict=True)
    quote: str = Field(min_length=1)
    page: int | None = Field(ge=1, strict=True)


Style = Literal["highlight", "underline"]
Color = Literal["blue", "green", "violet", "rose", "grey"]


class KbAnnotationCreate(BaseModel):
    anchor: KbAnchor
    style: Style
    color: Color
    comment: str | None = None


class KbAnnotationBatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operation: str = Field(pattern=r"^[a-zA-Z0-9_-]{12,80}$")
    version: str = Field(pattern=r"^[0-9a-f]{64}$")
    parts: list[KbAnnotationCreate] = Field(min_length=1, max_length=2048)


class KbAnnotation(ReaderRecord):
    anchor: KbAnchor
    style: Style
    color: Color
    comment: str | None
    updated_at: str


class KbAnnotationPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    style: Style = "highlight"
    color: Color = "blue"
    comment: str | None = None


class KbAnnotations(BaseModel):
    annotations: list[KbAnnotation]


def _anchor(fragments: list[FragmentRecord], anchor: KbAnchor, *, reattach: bool) -> KbAnchor:
    for fragment in fragments:
        if fragment.id == anchor.fragment_id and fragment.page == anchor.page:
            if fragment.text[anchor.start:anchor.end] == anchor.quote and anchor.end <= len(fragment.text):
                return anchor
            if reattach and fragment.text.count(anchor.quote) == 1:
                start = fragment.text.index(anchor.quote)
                return anchor.model_copy(update={"start": start, "end": start + len(anchor.quote)})
    if not reattach:
        raise ReaderInvalid("Select words inside a single passage of this material.")
    matches = [(f, f.text.index(anchor.quote)) for f in fragments
               if f.page == anchor.page and anchor.quote in f.text]
    if len(matches) == 1 and matches[0][0].text.count(anchor.quote) == 1:
        found, start = matches[0]
        return anchor.model_copy(update={
            "fragment_id": found.id, "start": start, "end": start + len(anchor.quote)
        })
    return anchor


def annotations(kb: KnowledgeService, material_id: str, *, persist: bool = True) -> KbAnnotations:
    """Reattach anchors in memory only when reading them for a draft."""
    with records(kb, material_id, "annotations.json", KbAnnotation, persist=persist) as rows:
        fragments = kb.material_repo.fragments(material_id)
        for row in rows:
            row.anchor = _anchor(fragments, row.anchor, reattach=True)
        return KbAnnotations(annotations=rows)


def annotate(kb: KnowledgeService, material_id: str, data: KbAnnotationCreate) -> KbAnnotation:
    with records(kb, material_id, "annotations.json", KbAnnotation) as rows:
        _anchor(kb.material_repo.fragments(material_id), data.anchor, reattach=False)
        now = utc_now_ms()
        mark = KbAnnotation(id=new_id("ann"), material_id=material_id, created_at=now,
                            updated_at=now, **data.model_dump())
        rows.append(mark)
        return mark


def annotate_batch(kb: KnowledgeService, material_id: str, data: KbAnnotationBatch) -> KbAnnotations:
    """One selection, one validated file replacement. A lost HTTP reply can safely be retried."""
    with records(kb, material_id, "annotations.json", KbAnnotation) as rows:
        record = kb.material_repo.get(material_id)
        fragments = kb.material_repo.fragments(material_id)
        if not record or reader_version(record, fragments) != data.version:
            raise ReaderInvalid("The material changed. Reopen it before highlighting.")
        for part in data.parts:
            _anchor(fragments, part.anchor, reattach=False)
        prefix = "ann-" + hashlib.sha256(data.operation.encode()).hexdigest()[:32] + "-"
        previous = [row for row in rows if row.id.startswith(prefix)]
        if previous:
            if len(previous) != len(data.parts) or any(
                KbAnnotationCreate.model_validate(row, from_attributes=True) != part
                for row, part in zip(previous, data.parts, strict=True)
            ):
                raise ReaderInvalid("This selection has changed. Select the text again.")
            return KbAnnotations(annotations=previous)
        now = utc_now_ms()
        created = [
            KbAnnotation(id=f"{prefix}{index}", material_id=material_id,
                         created_at=now, updated_at=now, **part.model_dump())
            for index, part in enumerate(data.parts)
        ]
        rows.extend(created)
        return KbAnnotations(annotations=created)


def edit_annotation(kb: KnowledgeService, material_id: str, annotation_id: str,
                    data: KbAnnotationPatch | None) -> KbAnnotation:
    with records(kb, material_id, "annotations.json", KbAnnotation) as rows:
        if data is None:
            return remove_record(rows, annotation_id)
        for index, row in enumerate(rows):
            if row.id == annotation_id:
                changes = data.model_dump(exclude_unset=True)
                changed = row.model_copy(update={**changes, "updated_at": utc_now_ms()})
                rows[index] = changed
                return changed
        raise NotFound("This annotation no longer exists.")
