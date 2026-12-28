"""Prepare a verified crop on demand and persist only a diagram checked against that page."""
from __future__ import annotations

import hashlib
import io
import json
from dataclasses import dataclass
from math import ceil, floor

from PIL import Image

from ...visual_transport041.authorization import DEFAULT_MAX_VISUAL_BYTES
from ..agents.redraw_choice import RedrawChoice
from ..errors import NotFound
from . import document_card, figures, pages, regions
from .card_window import CardChanged, CardWindow, open_card
from .clips import KbClipRect
from .diagram_evidence import Label, directed_links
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
    labels: list[Label]
    choice: RedrawChoice
    orientation: str
    variant: str
    revision: str


def _target(card: CardWindow, page: int, figure_id: str, region: int | None) -> KbFigure | KbPageRegion:
    # Inspect the same regions as GET /figures. Never use client-supplied coordinates or paths.
    item = next((f for f in figures._on_page(card, page) if f.id == figure_id), None)
    if item is None:
        raise NotFound("Figure not found.")
    figures.restore_diagrams(card, [item])
    if item.source != "page" and region is None:
        if item.data is not None:
            raise PdfRejected("Choose a picture without chart data.")
        if any(r.kind in ("table", "chart") for r in item.regions):
            raise PdfRejected("Only pictures can be redrawn as diagrams.")
        if not item.diagram_candidate:
            raise PdfRejected("Only flowcharts with visible connections can be redrawn.")
        return item
    if region is None:
        raise PdfRejected("Choose a picture on the page.")
    if item.source != "page" and len(item.regions) == 1:
        raise PdfRejected("Choose the figure for this picture.")
    if not 0 <= region < len(item.regions):
        raise NotFound("Picture not found.")
    target = item.regions[region]
    if target.kind != "picture" or not target.diagram_candidate:
        raise PdfRejected("Only pictures can be redrawn as diagrams.")
    return target


def _png(raw: bytes, rect: KbClipRect, orientation: str) -> bytes:
    with Image.open(io.BytesIO(raw)) as image:
        w, h = image.size
        bounds = (floor(rect.x * w), floor(rect.y * h),
                  ceil((rect.x + rect.w) * w), ceil((rect.y + rect.h) * h))
        with image.crop(bounds) as crop:
            angle = int(orientation.rstrip("xy"))
            if angle or "x" in orientation or "y" in orientation:
                crop = crop.rotate(-angle, expand=True)
                if "x" in orientation:
                    crop = crop.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
                if "y" in orientation:
                    crop = crop.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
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
    choice: RedrawChoice, orientation: str, retry: bool,
) -> DiagramCrop | KbFigureDiagram:
    match = figures._FIGURE_ID.fullmatch(figure_id)
    if not match:
        raise NotFound("Figure not found.")
    number = int(match[1])
    record = pages.document(sources, material_id)
    revision = figures.diagram_revision(record.origin, number)
    with open_card(sources.kb, record) as card:
        target = _target(card, number, figure_id, region)
        key = [card.digest, revision, card.material_id, number, figure_id, region, target.rect.model_dump(),
               "diagram", figures._LAYOUT_VERSION, figures._DIAGRAM_VERSION, orientation, choice.model_dump()]
        variant = hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest()
        if not retry:
            cached = next((d for d in target.diagrams if d.variant == variant), None)
            if cached:
                return cached
        raw = pages._verified_image(card, number)
        png = _png(raw, target.rect, orientation)
        page = document_card.card_pages(card.html(number))[0]
        width = float(page.attrib["data-width"])
        height = float(page.attrib["data-height"])
        rect = target.rect
        refresh = ((record.origin or {}).get("ocr_refresh") or {}).get(str(number))
        if refresh:
            verified = regions._verified(sources, material_id, number, refresh)
            if not verified:
                raise CardChanged("The page’s text changed. Read it again before redrawing.")
            words = [Label(r.text, r.rect.x + r.rect.w/2, r.rect.y + r.rect.h/2)
                     for r in verified.regions if (r.confidence or 0) >= 0.65 and
                     regions._contains(rect, r.rect) and any(c.isalpha() for c in r.text)]
        else:
            words = figures.scan_labels(page, rect)
        for block in page.iter():
            if not block.get("data-text") or not block.text or not block.get("data-box"):
                continue
            a, b, c, d = map(float, block.attrib["data-box"].split(","))
            if (rect.x <= a/width and c/width <= rect.x+rect.w and
                    rect.y <= b/height and d/height <= rect.y+rect.h):
                words.append(Label(block.text, (a+c)/(2*width), (b+d)/(2*height)))
        text = "\n".join(word.text for word in words)
        # Only the selected crop may supply missing labels. Never OCR the rest of the page.
        recognized = document_card.recognize_image(png) or ""
        if recognized and recognized not in text:
            text = (text + "\n" + recognized).strip()
        return DiagramCrop(material_id, figure_id, number, region, rect, card.digest, card.stamp, png,
                           text[:12_000], words, choice, orientation, variant, revision)


def reject(sources: SourceService, material_id: str, figure_id: str, region: int, variant: str) -> None:
    pages.document(sources, material_id)
    with sources.kb.db.write() as db:
        db.execute("DELETE FROM card_diagrams WHERE material_id=? AND figure_id=? AND region=? AND variant=?",
                   (material_id, figure_id, region, "" if variant == "legacy" else variant))


def complete(sources: SourceService, crop: DiagramCrop, raw: str) -> KbFigureDiagram:
    from .diagram_labels import DiagramLabelError, validate_diagram, verified_links

    try:
        mermaid, labels = validate_diagram(raw, crop.page_text)
        evidence = directed_links(crop.png, crop.rect, crop.labels) if crop.orientation == "0" else set()
        checked = verified_links(mermaid, evidence, [label.text for label in crop.labels])
    except DiagramLabelError as error:
        return KbFigureDiagram.unavailable(str(error), crop.choice.name)

    # The model ran without an open file or DB transaction. Recheck the material,
    # its verified revision and its region before allowing the result into the cache.
    record = pages.document(sources, crop.material_id)
    if figures.diagram_revision(record.origin, crop.page) != crop.revision:
        raise CardChanged("The source page changed. Open the page again.")
    with open_card(sources.kb, record) as card:
        if card.digest != crop.digest or card.stamp != crop.stamp:
            raise CardChanged("The source page changed. Open the page again.")
        target = _target(card, crop.page, crop.figure_id, crop.region)
        if target.rect != crop.rect:
            raise CardChanged("The picture changed. Open the page again.")
        index = -1 if crop.region is None else crop.region
        result = KbFigureDiagram(mermaid=mermaid, matched=labels, total=labels, reason=None,
                                 agent=crop.choice.name, model=crop.choice.model, effort=crop.choice.effort,
                                 orientation=crop.orientation, edges_verified=checked, variant=crop.variant)
        details = result.model_dump(exclude={"mermaid", "matched", "total", "reason"})
        metadata = json.dumps({**details, "revision": crop.revision}, sort_keys=True)
        checksum = figures.diagram_checksum(card, crop.figure_id, index, crop.rect, mermaid, labels, metadata)
        with card.kb.db.write() as db:
            written = db.execute(
                "INSERT OR REPLACE INTO card_diagrams"
                "(material_id,figure_id,region,digest,version,checksum,mermaid,labels,variant,metadata) "
                "SELECT material_id,?,?,digest,?,?,?,?,?,? FROM card_heads "
                "WHERE material_id=? AND digest=? AND stamp=?",
                (crop.figure_id, index, figures._DIAGRAM_VERSION, checksum, mermaid, labels,
                 crop.variant, metadata, crop.material_id, crop.digest, crop.stamp),
            )
            if written.rowcount != 1:
                raise CardChanged("The source page changed. Open the page again.")
    return result
