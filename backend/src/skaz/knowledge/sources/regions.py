"""Local text recognition in the same coordinate system as saved areas."""
from __future__ import annotations

import base64
import csv
import io
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Literal

from PIL import Image
from pydantic import BaseModel

from ..errors import NotFound
from .card_window import is_stored_card, open_card
from .clips import KbClipRect
from .document_card import (
    _VISION,
    MAX_PAGE_EDGE,
    _is_uniform_image,
    _windows_ocr_lines,
    card_pages,
    render_card_section,
)
from .pdf import PdfRejected
from .reader import ReaderInvalid
from .service import SourceService


class KbTextRegion(BaseModel):
    text: str
    rect: KbClipRect
    page: int | None
    confidence: float | None


class KbTextRegions(BaseModel):
    engine: Literal["pdf", "vision", "tesseract"]
    regions: list[KbTextRegion]


def rect(x: float, y: float, w: float, h: float) -> KbClipRect | None:
    left, top = max(0, x), max(0, y)
    right, bottom = min(1, x+w), min(1, y+h)
    if right <= left or bottom <= top:
        return None
    return KbClipRect(x=left, y=top, w=right-left, h=bottom-top)


def pdf_rect(box: str, width: float, height: float) -> KbClipRect | None:
    x, y, right, bottom = map(float, box.split(","))
    return rect(x/width, y/height, (right-x)/width, (bottom-y)/height)


def recognize(image: Image.Image, page: int | None, *, numbers: bool = False) -> KbTextRegions:
    image.thumbnail((MAX_PAGE_EDGE, MAX_PAGE_EDGE), Image.Resampling.LANCZOS)
    width, height = image.size
    with tempfile.TemporaryDirectory(prefix="skaz-regions-") as folder:
        path = Path(folder) / "page.png"
        image.save(path, "PNG")
        commands = []
        if sys.platform == "darwin":
            commands.append(["/usr/bin/osascript", "-l", "JavaScript", "-e", _VISION, str(path), "boxes"])
        if binary := shutil.which("tesseract"):
            # Sparse text mode drops isolated one-digit tick labels.
            options = (["-l", "eng", "--psm", "6", "-c", "tessedit_char_whitelist=0123456789.,-+"]
                       if numbers else ["-l", "rus+eng", "--psm", "11"])
            commands.append([binary, str(path), "stdout", *options, "tsv"])
        for command in commands:
            try:
                output = subprocess.run(command, capture_output=True, timeout=30, check=True).stdout.decode()
                words = []
                if command[-1] == "boxes":
                    for line in output.splitlines():
                        if not line.strip():
                            continue
                        text, x, y, w, h, score = json.loads(line)
                        if text.strip() and (box := rect(x, y, w, h)):
                            words.append(KbTextRegion(text=text, rect=box, page=page, confidence=score))
                    return KbTextRegions(engine="vision", regions=words)
                for row in csv.DictReader(io.StringIO(output), delimiter="\t", quoting=csv.QUOTE_NONE):
                    if row["level"] != "5" or not (word := row["text"].strip()):
                        continue
                    box = rect(float(row["left"])/width, float(row["top"])/height,
                               float(row["width"])/width, float(row["height"])/height)
                    if box:
                        words.append(KbTextRegion(text=word, rect=box, page=page,
                                                  confidence=float(row["conf"])/100))
                return KbTextRegions(engine="tesseract", regions=words)
            except (subprocess.SubprocessError, OSError, KeyError, ValueError):
                continue
        if sys.platform == "win32" and not _is_uniform_image(image):
            win_lines = _windows_ocr_lines(path)
            if win_lines is not None:
                words = []
                for text, x, y, w, h in win_lines:
                    if box := rect(x / width, y / height, w / width, h / height):
                        words.append(KbTextRegion(text=text, rect=box, page=page, confidence=None))
                return KbTextRegions(engine="vision", regions=words)
    raise ReaderInvalid("Couldn’t read this picture. Check local text recognition or install Tesseract.")


def _contains(outer: KbClipRect, inner: KbClipRect) -> bool:
    x, y = inner.x + inner.w / 2, inner.y + inner.h / 2
    return outer.x <= x <= outer.x + outer.w and outer.y <= y <= outer.y + outer.h


def text_regions(sources: SourceService, material_id: str, page: int | None = None) -> KbTextRegions:
    record = sources.kb.material_repo.get(material_id)
    if not record:
        raise NotFound("Material not found.")
    result = KbTextRegions(engine="pdf", regions=[])
    if record.kind == "image":
        kind, payload = sources.display_content(material_id)
        if kind == "image":
            with Image.open(io.BytesIO(base64.b64decode(payload))) as image:
                return recognize(image, None)
    if not is_stored_card(record):
        return result
    with open_card(sources.kb, record) as card:
        for n in ([page] if page else range(1, card.pages + 1)):
            section = card_pages(card.html(n, visual=True))[0]
            if section.get("data-blocked") == "1":
                continue
            width, height = float(section.attrib["data-width"]), float(section.attrib["data-height"])
            found = []
            for block in section.iter():
                if block.get("data-text") and block.get("data-box") and not block.get("data-flow"):
                    box = pdf_rect(block.attrib["data-box"], width, height)
                    if box and block.text:
                        found.append(KbTextRegion(text=block.text, rect=box, page=n, confidence=None))
            result.regions.extend(found)
            figures = [
                box for block in section.findall("figure")
                if block.get("data-box") and (box := pdf_rect(block.attrib["data-box"], width, height))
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
                word for word in scan.regions
                if not found or (
                    any(_contains(area, word.rect) for area in figures)
                    and not any(_contains(native.rect, word.rect) for native in found)
                )
            ]
            if extra or not found:
                result.regions.extend(extra)
                result.engine = scan.engine
    return result
