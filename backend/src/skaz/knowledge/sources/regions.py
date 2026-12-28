"""Local text recognition in the same coordinate system as saved areas."""

from __future__ import annotations

import base64
import io
import json
from hashlib import sha256
from typing import Literal

from PIL import Image
from pydantic import BaseModel

from ..errors import NotFound
from . import local_ocr
from .card_window import is_stored_card, open_card
from .clips import KbClipRect
from .document_card import (
    _VISION,
    MAX_PAGE_EDGE,
    _windows_ocr_lines,
    card_pages,
    render_card_section,
)
from .guard import clean_invisible
from .pdf import PdfRejected
from .reader import ReaderInvalid
from .service import SourceService


class KbTextRegion(BaseModel):
    engine: Literal["pdf", "vision", "tesseract", "windows"] | None = None
    line: int | None = None
    text: str
    rect: KbClipRect
    page: int | None
    confidence: float | None


class KbTextRegions(BaseModel):
    engine: Literal["pdf", "vision", "tesseract", "windows"]
    issue: str | None = None
    regions: list[KbTextRegion]


def rect(x: float, y: float, w: float, h: float) -> KbClipRect | None:
    left, top = max(0, x), max(0, y)
    right, bottom = min(1, x + w), min(1, y + h)
    if right <= left or bottom <= top:
        return None
    return KbClipRect(x=left, y=top, w=right - left, h=bottom - top)


def pdf_rect(box: str, width: float, height: float) -> KbClipRect | None:
    x, y, right, bottom = map(float, box.split(","))
    return rect(x / width, y / height, (right - x) / width, (bottom - y) / height)


def recognize(image: Image.Image, page: int | None, *, numbers: bool = False) -> KbTextRegions:
    image.thumbnail((MAX_PAGE_EDGE, MAX_PAGE_EDGE), Image.Resampling.LANCZOS)
    reading = local_ocr.read(image, _VISION, _windows_ocr_lines, numbers=numbers)
    return as_regions(reading, page)


def as_regions(reading: local_ocr.Reading, page: int | None) -> KbTextRegions:
    words = [
        KbTextRegion(
            text=w.text, rect=area, page=page, confidence=w.confidence, engine=reading.engine, line=w.line
        )
        for w in reading.words
        if (area := rect(*w.box)) and clean_invisible(w.text, page=page).text == w.text
    ]
    if reading.issue == "unavailable":
        raise ReaderInvalid("Couldn’t read this picture. Check local text recognition or install Tesseract.")
    return KbTextRegions(engine=reading.engine, regions=words, issue=reading.issue)


def _contains(outer: KbClipRect, inner: KbClipRect) -> bool:
    x, y = inner.x + inner.w / 2, inner.y + inner.h / 2
    return outer.x <= x <= outer.x + outer.w and outer.y <= y <= outer.y + outer.h


def _verified(
    sources: SourceService,
    material_id: str,
    page: int,
    expected: str,
) -> KbTextRegions | None:
    intake = sources._intake(sources._material_files(material_id).directory)
    data = (intake.model_extra or {}).get("ocr_boxes", {}) if intake else {}
    payload = data.get(str(page)) if isinstance(data, dict) else None
    if isinstance(payload, str) and sha256(payload.encode()).hexdigest() == expected:
        return KbTextRegions.model_validate_json(payload)
    return None


def text_regions(
    sources: SourceService,
    material_id: str,
    page: int | None = None,
    words: bool = False,
) -> KbTextRegions:
    record = sources.kb.material_repo.get(material_id)
    if not record:
        raise NotFound("Material not found.")
    result = KbTextRegions(engine="pdf", regions=[])
    cache = (record.origin or {}).get("ocr_refresh", {})
    if record.kind == "image":
        kind, image_data = sources.display_content(material_id)
        if kind == "image":
            if cache.get("1") and (verified := _verified(sources, material_id, 1, cache["1"])):
                return verified
            with Image.open(io.BytesIO(base64.b64decode(image_data))) as image:
                return recognize(image, None)
    if not is_stored_card(record):
        return result
    with open_card(sources.kb, record) as card:
        for n in [page] if page else range(1, card.pages + 1):
            section = card_pages(card.html(n, visual=True))[0]
            if section.get("data-blocked") == "1":
                continue
            width, height = float(section.attrib["data-width"]), float(section.attrib["data-height"])
            refresh = cache.get(str(n))
            if refresh and (verified := _verified(sources, material_id, n, refresh)):
                result.regions.extend(verified.regions)
                result.engine = verified.engine
                continue
            if not refresh and section.get("data-words"):
                engine = section.get("data-engine")
                if engine in ("vision", "tesseract", "windows"):
                    result.engine = engine
                for value, position, score, *row in json.loads(section.attrib["data-words"]):
                    if area := rect(*position):
                        result.regions.append(
                            KbTextRegion(
                                text=value,
                                rect=area,
                                page=n,
                                confidence=score,
                                engine=result.engine,
                                line=row[0] if row else None,
                            )
                        )
                result.issue = result.issue or (record.origin or {}).get("ocr_issues", {}).get(str(n))
                continue
            found = []
            if words and section.get("data-native"):
                for native_box, value in json.loads(section.attrib["data-native"]):
                    if box := pdf_rect(native_box, width, height):
                        found.append(
                            KbTextRegion(text=value, rect=box, page=n, confidence=None, engine="pdf")
                        )
            for block in [] if found else section.iter():
                if block.get("data-text") and block.get("data-box") and not block.get("data-flow"):
                    box = pdf_rect(block.attrib["data-box"], width, height)
                    if box and block.text:
                        found.append(
                            KbTextRegion(text=block.text, rect=box, page=n, confidence=None, engine="pdf")
                        )
            result.regions.extend(found)
            figures = [
                box
                for block in section.findall("figure")
                if block.get("data-box")
                and not block.get("data-vector")
                and (box := pdf_rect(block.attrib["data-box"], width, height))
            ]
            if not figures:
                continue
            # One local pass over the verified page keeps pictures and captions in
            # the same coordinates. A missing OCR engine must not hide native text.
            try:
                with Image.open(io.BytesIO(render_card_section(section, n))) as image:
                    scan = recognize(image, n)
            except (ReaderInvalid, PdfRejected):
                if found:
                    continue
                raise
            extra = [
                word
                for word in scan.regions
                if not found
                or (
                    any(_contains(area, word.rect) for area in figures)
                    and not any(_contains(native.rect, word.rect) for native in found)
                )
            ]
            if extra or not found:
                result.regions.extend(extra)
                result.engine = scan.engine
                result.issue = scan.issue
    return result
