"""Save a reference to a passage or drawing, plus the words it contained when marked."""

from __future__ import annotations

import base64
import io
import re
from pathlib import Path
from typing import Annotated, Literal, Self

from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, model_validator

from ...media_source import InvalidMediaSource, video_source
from ..errors import NotFound
from ..ids import new_id, utc_now_ms
from ..service import KnowledgeService
from .card_window import is_stored_card, open_card
from .document_card import card_pages, recognize_image, render_card_section
from .pdf import PdfRejected
from .reader import ReaderInvalid, ReaderRecord, reader_version, records, remove_record
from .service import SourceService
from .visual import PreparedVisual, VisualSourceUnsupported


class _Request(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class KbClipRect(_Request):
    x: float = Field(ge=0, le=1, strict=True)
    y: float = Field(ge=0, le=1, strict=True)
    w: float = Field(gt=0, le=1, strict=True)
    h: float = Field(gt=0, le=1, strict=True)

    @model_validator(mode="after")
    def within_image(self) -> Self:
        if self.x + self.w > 1 or self.y + self.h > 1:
            raise ValueError("Choose an area inside the picture.")
        return self


class KbClipMoment(_Request):
    kind: Literal["moment"]
    start_ms: int = Field(ge=0, strict=True)
    end_ms: int = Field(gt=0, strict=True)

    @model_validator(mode="after")
    def ordered(self) -> Self:
        if self.end_ms <= self.start_ms:
            raise ValueError("A moment must end after it starts.")
        return self


class KbClipArea(_Request):
    kind: Literal["area"]
    page: int | None = Field(gt=0, strict=True)
    slide: int | None = Field(gt=0, strict=True)
    rect: KbClipRect

    @model_validator(mode="after")
    def location(self) -> Self:
        if self.page is not None and self.slide is not None:
            raise ValueError("Select a single page or slide.")
        return self


class KbClipSlide(_Request):
    kind: Literal["slide"]
    slide: int = Field(gt=0, strict=True)


class KbClipFigure(_Request):
    kind: Literal["figure"]
    figure_id: str = Field(min_length=1, max_length=120)


Target = Annotated[KbClipMoment | KbClipArea | KbClipSlide | KbClipFigure, Field(discriminator="kind")]


class KbClipOrientation(_Request):
    rotate: Literal[0, 90, 180, 270]
    flipX: bool
    flipY: bool


class KbClip(ReaderRecord):
    orientation: KbClipOrientation | None = None
    version: str | None = None
    target: Target
    title: str
    note: str | None
    text: str | None
    still_frame_id: str | None


class KbClips(BaseModel):
    clips: list[KbClip]


class KbClipCreate(_Request):
    orientation: KbClipOrientation | None = None
    version: str | None = Field(default=None, max_length=128)
    target: Target
    title: str = Field(min_length=1, max_length=240)
    note: str | None = Field(default=None, max_length=10_000)
    keep_still: bool = False


class KbClipPatch(_Request):
    title: str = Field(default_factory=str, min_length=1, max_length=240)
    note: str | None = Field(default=None, max_length=10_000)


def clips(kb: KnowledgeService, material_id: str) -> KbClips:
    with records(kb, material_id, "clips.json", KbClip) as items:
        return KbClips(clips=items)


def _crop_text(data: bytes, rect: KbClipRect) -> str | None:
    """Read only the user's crop through the existing local OCR, then discard its pixels."""
    with Image.open(io.BytesIO(data)) as image:
        w, h = image.size
        crop = image.crop(
            (round(w * rect.x), round(h * rect.y), round(w * (rect.x + rect.w)), round(h * (rect.y + rect.h)))
        )
        if min(crop.size) < 2:
            return None
        buffer = io.BytesIO()
        crop.save(buffer, "PNG")
        return recognize_image(buffer.getvalue()) or None


def _selection_words(
    sources: SourceService, material_id: str, number: int, rect: KbClipRect,
) -> str:
    """Use the same centre rule and case-preserving words as the reader, including refreshed OCR."""
    from .regions import text_regions

    hits = text_regions(sources, material_id, page=number, words=True)
    words = [
        hit.text for hit in hits.regions
        if rect.x <= hit.rect.x + hit.rect.w / 2 <= rect.x + rect.w
        and rect.y <= hit.rect.y + hit.rect.h / 2 <= rect.y + rect.h
        and (hit.confidence is None or hit.confidence >= .65)
    ]
    return " ".join(words)


def _picture_text(
    sources: SourceService,
    material_id: str,
    target: KbClipSlide | KbClipArea | KbClipFigure,
) -> str | None:
    record = sources.kb.material_repo.get(material_id)
    if not record:
        raise NotFound("Material not found.")
    if record.kind == "image" and isinstance(target, KbClipArea) and not (target.page or target.slide):
        if (record.origin or {}).get("ocr_refresh", {}).get("1") and (
            selected := _selection_words(sources, material_id, 1, target.rect)
        ):
            return selected
        kind, raw = sources.display_content(material_id)
        if kind != "image":
            raise NotFound("Picture not found.")
        return _crop_text(base64.b64decode(raw, validate=True), target.rect)
    if not is_stored_card(record):
        raise ReaderInvalid("Choose an area, slide or figure in a document.")
    if isinstance(target, KbClipFigure):
        match = re.fullmatch(r"fig-([1-9]\d*)-([1-9]\d*)", target.figure_id)
        if not match:
            raise NotFound("Figure not found.")
        number = int(match.group(1))
    elif target.slide:
        origin = record.origin or {}
        ext = Path(str(origin.get("file_name", ""))).suffix.lower()
        if ext not in (".pptx", ".key") and origin.get("format") not in ("pptx", "key"):
            raise ReaderInvalid("This document has no slides.")
        number = target.slide
    elif isinstance(target, KbClipArea) and target.page:
        number = target.page
    else:
        raise ReaderInvalid("Select a page.")
    try:
        with open_card(sources.kb, record) as card:
            if number > card.pages:
                raise ReaderInvalid("This page is outside the document.")
            if isinstance(target, KbClipFigure):
                from .figures import _on_page

                if not any(item.id == target.figure_id for item in _on_page(card, number)):
                    raise NotFound("Figure not found.")
                return None
            page = card_pages(card.html(number, visual=True))[0]
        if isinstance(target, KbClipSlide):
            return "\n".join(item.text or "" for item in page.iter() if item.get("data-text")) or None
        if not isinstance(target, KbClipArea):
            raise ReaderInvalid("Select a picture or a page.")
        rect = target.rect
        if selected := _selection_words(sources, material_id, number, rect):
            return selected
        # For a scan the stored transcription has no positional labels.
        return _crop_text(render_card_section(page, number), rect)
    except PdfRejected as exc:
        raise ReaderInvalid(str(exc)) from exc


def prepare(sources: SourceService, material_id: str, payload: KbClipCreate) -> KbClip:
    target = payload.target
    repo = sources.kb.material_repo
    record = repo.get(material_id)
    if not record:
        raise NotFound("Material not found.")
    version = reader_version(record, repo.fragments(material_id))
    if payload.version and payload.version != version:
        raise ReaderInvalid("The source changed. Reopen it before saving a selection.")
    if isinstance(target, KbClipMoment):
        material = sources.kb.material(material_id)
        if material.kind not in ("video", "video_link", "audio", "recording"):
            raise ReaderInvalid("Choose a moment in a video or recording.")
        words = [
            f.text
            for f in material.fragments
            if f.start_ms is not None
            and f.start_ms < target.end_ms
            and (f.end_ms if f.end_ms is not None else f.start_ms + 1) > target.start_ms
        ]
        text = " ".join(words) or None
    else:
        text = _picture_text(sources, material_id, target)
    return KbClip(
        id=new_id("clip"),
        version=version,
        orientation=payload.orientation,
        material_id=material_id,
        created_at=utc_now_ms(),
        target=target,
        title=payload.title,
        note=payload.note or None,
        text=text,
        still_frame_id=None,
    )


async def prepare_still(sources: SourceService, clip: KbClip) -> PreparedVisual | None:
    """Nothing is fetched unless the source permits both retrieval and storage."""
    target = clip.target
    if not isinstance(target, KbClipMoment):
        return None
    material = sources.kb.material_repo.get(clip.material_id)
    if not material or material.kind != "video_link":
        return None
    try:
        source = video_source(str((material.origin or {}).get("url", "")))
        policy = sources.visual._policy_for(source)
        if not policy.retrieval_permitted or not policy.retention_permitted:
            return None
        frames = await sources.visual.prepare_video_frames(clip.material_id, timestamps_ms=[target.start_ms])
        return next(
            (
                f
                for f in frames
                if f.timestamp_ms is not None and target.start_ms <= f.timestamp_ms < target.end_ms
            ),
            None,
        )
    except (InvalidMediaSource, VisualSourceUnsupported, OSError):
        return None


def save(sources: SourceService, clip: KbClip, still: PreparedVisual | None) -> KbClip:
    with records(sources.kb, clip.material_id, "clips.json", KbClip) as items:
        if still:
            clip.still_frame_id = sources.visual.pin_video_frame(clip.material_id, still).frame_id
        items.append(clip)
    return clip


def patch(kb: KnowledgeService, material_id: str, clip_id: str, update: KbClipPatch) -> KbClip:
    with records(kb, material_id, "clips.json", KbClip) as items:
        for item in items:
            if item.id == clip_id:
                if "title" in update.model_fields_set:
                    item.title = update.title
                if "note" in update.model_fields_set:
                    item.note = update.note or None
                return item
    raise NotFound("Saved fragment not found.")


def delete(kb: KnowledgeService, material_id: str, clip_id: str) -> KbClip:
    with records(kb, material_id, "clips.json", KbClip) as items:
        return remove_record(items, clip_id)
