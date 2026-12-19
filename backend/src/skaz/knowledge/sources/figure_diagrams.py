"""Prepare a verified crop on demand and persist only a diagram checked against that page."""
from __future__ import annotations

import io
from dataclasses import dataclass
from math import ceil, floor

from PIL import Image

from ...visual_transport041.authorization import DEFAULT_MAX_VISUAL_BYTES
from ..errors import NotFound
from . import document_card, figures, pages
from .card_window import CardChanged, CardWindow, open_card
from .clips import KbClipRect
from .figures import KbFigure, KbFigureDiagram, KbPageRegion
from .pdf import PdfRejected
from .service import SourceService


@dataclass(frozen=True)
class DiagramCrop:
    material_id: str
    figure_id: str
    page: int
    region: int | None
    rect: KbClipRect
    digest: str
    stamp: str
    png: bytes
    page_text: str


def _target(card: CardWindow, page: int, figure_id: str, region: int | None) -> KbFigure | KbPageRegion:
    # Inspect the same regions as GET /figures. Never use client-supplied coordinates or paths.
    item = next((f for f in figures._on_page(card, page) if f.id == figure_id), None)
    if item is None:
        raise NotFound("Figure not found.")
    figures.restore_diagrams(card, [item])
    if item.source != "page":
        if region is not None or item.data is not None:
            raise PdfRejected("Choose a picture without chart data.")
        if any(r.kind in ("table", "chart") for r in item.regions):
            raise PdfRejected("Only pictures can be redrawn as diagrams.")
        return item
    if region is None:
        raise PdfRejected("Choose a picture on the page.")
    if not 0 <= region < len(item.regions):
        raise NotFound("Picture not found.")
    target = item.regions[region]
    if target.kind != "picture":
        raise PdfRejected("Only pictures can be redrawn as diagrams.")
    return target


def _png(raw: bytes, rect: KbClipRect) -> bytes:
    with Image.open(io.BytesIO(raw)) as image:
        w, h = image.size
        bounds = (floor(rect.x * w), floor(rect.y * h),
                  ceil((rect.x + rect.w) * w), ceil((rect.y + rect.h) * h))
        with image.crop(bounds) as crop:
            # Even a high-entropy RGB picture fits the visual transport at the last size.
            for edge in (2048, 1280, 768):
                crop.thumbnail((edge, edge), Image.Resampling.LANCZOS)
                out = io.BytesIO()
                crop.save(out, "PNG")
                if out.tell() <= DEFAULT_MAX_VISUAL_BYTES:
                    return out.getvalue()
    raise PdfRejected("The picture is too large to redraw.")


def prepare(
    sources: SourceService, material_id: str, figure_id: str, region: int | None,
) -> DiagramCrop | KbFigureDiagram:
    match = figures._FIGURE_ID.fullmatch(figure_id)
    if not match:
        raise NotFound("Figure not found.")
    number = int(match[1])
    with open_card(sources.kb, pages.document(sources, material_id)) as card:
        target = _target(card, number, figure_id, region)
        if target.diagram:
            return target.diagram
        raw = pages._verified_image(card, number)
        png = _png(raw, target.rect)
        page = document_card.card_pages(card.html(number))[0]
        text = "\n".join(el.text for el in page.iter() if el.get("data-text") and el.text)
        # Vector labels inside a chart box are intentionally omitted from the HTML transcript.
        # Only local OCR on these verified pixels can supply the missing words.
        recognized = document_card.recognize_image(png) or ""
        if not text and not recognized:
            recognized = document_card.recognize_image(raw) or ""
        if recognized and recognized not in text:
            text = (text + "\n" + recognized).strip()
        return DiagramCrop(material_id, figure_id, number, region, target.rect,
                           card.digest, card.stamp, png, text)


def complete(sources: SourceService, crop: DiagramCrop, raw: str) -> KbFigureDiagram:
    from .diagram_labels import DiagramLabelError, validate_diagram

    try:
        mermaid, labels = validate_diagram(raw, crop.page_text)
    except DiagramLabelError as error:
        return KbFigureDiagram.unavailable(str(error))

    # The model ran without an open file or DB transaction. Recheck the material,
    # its verified revision and its region before allowing the result into the cache.
    record = pages.document(sources, crop.material_id)
    with open_card(sources.kb, record) as card:
        if card.digest != crop.digest or card.stamp != crop.stamp:
            raise CardChanged("The source page changed. Open the page again.")
        target = _target(card, crop.page, crop.figure_id, crop.region)
        if target.rect != crop.rect:
            raise CardChanged("The picture changed. Open the page again.")
        index = -1 if crop.region is None else crop.region
        checksum = figures.diagram_checksum(card, crop.figure_id, index, crop.rect, mermaid, labels)
        with card.kb.db.write() as db:
            written = db.execute(
                "INSERT OR REPLACE INTO card_diagrams"
                "(material_id,figure_id,region,digest,version,checksum,mermaid,labels) "
                "SELECT material_id,?,?,digest,?,?,?,? FROM card_heads "
                "WHERE material_id=? AND digest=? AND stamp=?",
                (crop.figure_id, index, figures._DIAGRAM_VERSION, checksum, mermaid, labels,
                 crop.material_id, crop.digest, crop.stamp),
            )
            if written.rowcount != 1:
                raise CardChanged("The source page changed. Open the page again.")
    return KbFigureDiagram.checked(mermaid, labels)
