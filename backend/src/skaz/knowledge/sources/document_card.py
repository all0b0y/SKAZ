"""Build a portable, script-free material from a PDF. Coordinates use the top-left origin."""

from __future__ import annotations

import base64
import hashlib
import io
import math
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from collections.abc import Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from html import escape
from pathlib import Path
from typing import TYPE_CHECKING, cast

from lxml import etree  # type: ignore[import-untyped]
from PIL import Image

from . import drawing
from .fragments import Paragraph
from .guard import clean_invisible
from .pdf import PdfExtraction, PdfRejected, extract_pdf, open_pdf, pdf_raster_inputs

if TYPE_CHECKING:
    import pypdfium2 as pdfium  # type: ignore[import-untyped]

CARD_NAME = "material.html"
MAX_CARD_BYTES = 64 * 1024 * 1024
MAX_PAGE_EDGE = 2400
_PDFIUM_LOCK = threading.Lock()  # PDFium is not reentrant even across documents.
Box = tuple[float, float, float, float]
_CAPTION = re.compile(r"^(?:fig(?:ure)?\.?|рис(?:унок)?\.?|table|таблица)\s*[\dIVX]", re.I)


@dataclass
class VisualPage:
    width: float
    height: float
    lines: list[tuple[Box, str]] = field(default_factory=list)
    figures: list[tuple[Box, bytes]] = field(default_factory=list)
    chart_boxes: list[Box] = field(default_factory=list)
    charts: dict[Box, drawing.KbChartData] = field(default_factory=dict)
    scan: bool = False
    whole: bool = False
    blocked: bool = False
    raster: bytes | None = None


def _union(boxes: Sequence[Box]) -> Box:
    return (
        min(b[0] for b in boxes),
        min(b[1] for b in boxes),
        max(b[2] for b in boxes),
        max(b[3] for b in boxes),
    )


def _near(a: Box, b: Box, gap: float) -> bool:
    return a[0] <= b[2] + gap and b[0] <= a[2] + gap and a[1] <= b[3] + gap and b[1] <= a[3] + gap


def _inside(point_box: Box, box: Box) -> bool:
    x, y = (point_box[0] + point_box[2]) / 2, (point_box[1] + point_box[3]) / 2
    return box[0] <= x <= box[2] and box[1] <= y <= box[3]


def _webp(image: Image.Image, *, photo: bool) -> bytes:
    out = io.BytesIO()
    image.save(out, "WEBP", quality=87, lossless=not photo, method=4)
    return out.getvalue()


def _bitmap(page: pdfium.PdfPage) -> Image.Image:
    width, height = page.get_size()
    scale = min(2.5, MAX_PAGE_EDGE / max(width, height))
    bitmap = page.render(scale=scale)
    try:
        return cast(Image.Image, bitmap.to_pil()).convert("RGB")
    finally:
        bitmap.close()


def _render_page(
    display: bytes, comparisons: Sequence[bytes]
) -> tuple[VisualPage, Image.Image | None, list[tuple[Box, bool]]]:
    import pypdfium2 as pdfium
    import pypdfium2.raw as raw  # type: ignore[import-untyped]

    with _PDFIUM_LOCK, pdfium.PdfDocument(display) as doc:
        page = doc[0]
        width, height = page.get_size()
        if not all(math.isfinite(x) and 0 < x <= 20000 for x in (width, height)):
            raise PdfRejected("This PDF contains an unsupported page size.")
        result = VisualPage(width, height)
        full: Box = (0, 0, width, height)
        textpage = page.get_textpage()
        images: list[Box] = []
        paths: list[Box] = []
        unread_paths: list[Box] = []
        strokes: list[drawing.Stroke] = []
        vertices = 0
        rotated = page.get_rotation() != 0
        complex_page = rotated or tuple(page.get_bbox()) != (0, 0, width, height)
        for obj in page.get_objects(max_depth=1, textpage=textpage):
            x0, y0, x1, y1 = obj.get_bounds()
            box = (x0, height - y1, x1, height - y0)
            if not all(math.isfinite(v) for v in box):
                complex_page = True
                continue
            if obj.type == raw.FPDF_PAGEOBJ_TEXT:
                text = obj.extract().strip()
                if text:
                    result.lines.append((box, text))
            elif obj.type == raw.FPDF_PAGEOBJ_IMAGE:
                images.append(box)
            elif obj.type == raw.FPDF_PAGEOBJ_PATH:
                paths.append(box)
                if vertices < 24000 and len(paths) <= 600:
                    points = drawing.paths(obj, height)
                    if not points:
                        unread_paths.append(box)
                    strokes.extend(points)
                    vertices += sum(map(len, points))
            else:
                complex_page = True
        image_area = sum((b[2] - b[0]) * (b[3] - b[1]) for b in images)
        result.scan = (
            (len(images) == 1 and image_area > 0.70 * width * height)
            or (bool(images) and not result.lines and image_area >= 0.50 * width * height)
        )
        # A chart is often drawn from individual axes, bars and strokes. Keep touching marks
        # together, including nearby labels but excluding the author's figure caption.
        clusters: list[Box] = []
        if len(paths) > 600:
            complex_page = True
        else:
            for path in paths:
                touching = [b for b in clusters if _near(path, b, 15)]
                clusters = [b for b in clusters if b not in touching]
                clusters.append(_union([path, *touching]))
        regions = [(box, True) for box in images]
        for core in clusters:
            if core[2] - core[0] < 8 or core[3] - core[1] < 8:
                complex_page = True
                break
            near = [box for box, text in result.lines if not _CAPTION.match(text) and _near(box, core, 24)]
            region = _union([core, *near])
            result.chart_boxes.append(region)
            regions.append((region, False))
        if len(regions) > 32 or any(
            _near(a, b, 0) for i, (a, _) in enumerate(regions) for b, _ in regions[:i]
        ):
            complex_page = True
        result.whole = complex_page or result.scan
        rendered = _bitmap(page)
        for comparison in comparisons:
            with pdfium.PdfDocument(comparison) as filtered:
                if _bitmap(filtered[0]).tobytes() != rendered.tobytes():
                    result.blocked = True
                    return result, None, []
        if not result.whole and vertices < 24000:
            for bounds in result.chart_boxes:
                if any(_near(path, bounds, 0) for path in unread_paths):
                    continue  # Curved or unreadable paths leave the original as the only verified view.
                labels = [(b, t) for b, t in result.lines if _inside(b, bounds)]
                lines = [s for s in strokes if any(_inside((*p, *p), bounds) for p in s)]
                if data := drawing.read_chart(bounds, labels, lines, "pt"):
                    result.charts[bounds] = data
        return result, rendered, [(full, result.scan)] if result.whole else regions


def _encode_page(
    page: VisualPage, rendered: Image.Image, regions: Sequence[tuple[Box, bool]], *, keep_raster: bool
) -> None:
    # _bitmap made an independent RGB copy. Never hold the PDFium lock while encoding WebP.
    if page.whole:
        page.raster = _webp(rendered, photo=page.scan)
        page.figures.append((regions[0][0], page.raster))
        return
    if keep_raster:
        page.raster = _webp(rendered, photo=False)
    sx, sy = rendered.width / page.width, rendered.height / page.height
    for box, photo in regions:
        crop = (
            max(0, math.floor(box[0] * sx)),
            max(0, math.floor(box[1] * sy)),
            min(rendered.width, math.ceil(box[2] * sx)),
            min(rendered.height, math.ceil(box[3] * sy)),
        )
        if crop[2] > crop[0] and crop[3] > crop[1]:
            page.figures.append((box, _webp(rendered.crop(crop), photo=photo)))


def _visual_pages(
    data: bytes, text_task: Future[PdfExtraction], work: ThreadPoolExecutor
) -> tuple[list[VisualPage], dict[int, str | None]]:
    import pypdfium2 as pdfium

    reader = open_pdf(data)
    pages: list[VisualPage] = []
    recognized: dict[int, str | None] = {}
    pending_ocr: tuple[int, Future[str | None]] | None = None
    scan_pages: set[int] | None = None
    unique: dict[bytes, bytes] = {}
    encoded_bytes = 0
    optional_bytes = 0
    for number in range(1, len(reader.pages) + 1):
        display, *checks = pdf_raster_inputs(reader, number)
        try:
            page, rendered, regions = _render_page(display, checks)
            if rendered is not None:
                _encode_page(page, rendered, regions, keep_raster=optional_bytes < MAX_CARD_BYTES)
        except (pdfium.PdfiumError, ValueError, RuntimeError) as exc:
            raise PdfRejected(f"Could not read the layout of page {number}.") from exc
        if page.scan or page.blocked:
            if scan_pages is None:
                scan_pages = set(text_task.result().scan_pages)
            if number in scan_pages:
                if rendered is None:
                    raise PdfRejected(f"SKAZ can't faithfully read the scan on page {number}.")
                # Once extraction finishes its worker can recognize a scan while the next page
                # renders. Keep at most one pending bitmap, using the original verified pixels.
                if pending_ocr is not None:
                    recognized[pending_ocr[0]] = pending_ocr[1].result()
                pending_ocr = number, work.submit(_ocr, rendered)
        del rendered
        # The portable card embeds identical figures once. Match that accounting here, and
        # release repeated bytes as each page is assembled (common with logos and slide masters).
        for i, (box, content) in enumerate(page.figures):
            if content not in unique:
                unique[content] = content
                encoded_bytes += 4 * ((len(content) + 2) // 3)
            else:
                page.figures[i] = (box, unique[content])
                if page.whole:
                    page.raster = unique[content]
        if page.raster is not None and not page.whole:
            optional_bytes += 4 * ((len(page.raster) + 2) // 3)
            if optional_bytes >= MAX_CARD_BYTES:
                page.raster = None
        if encoded_bytes >= MAX_CARD_BYTES:
            raise PdfRejected("The illustrated material exceeds the local import size limit.")
        pages.append(page)
    if pending_ocr is not None:
        recognized[pending_ocr[0]] = pending_ocr[1].result()
    return pages, recognized


_VISION = """
ObjC.import('Vision'); ObjC.import('Foundation');
function run(argv) {
  const req = $.VNRecognizeTextRequest.alloc.init;
  req.recognitionLevel = 0;
  req.automaticallyDetectsLanguage = true;
  const url = $.NSURL.fileURLWithPath($(argv[0]));
  const handler = $.VNImageRequestHandler.alloc.initWithURLOptions(url, $({}));
  const err = Ref();
  if (!handler.performRequestsError($([req]), err)) throw Error('Recognition failed');
  const found = req.results;
  const out = [];
  for (let i=0; i<found.count; i++) {
    const candidates = found.objectAtIndex(i).topCandidates(1);
    if (!candidates.count) continue;
    const first = candidates.firstObject;
    const text = ObjC.unwrap(first.string);
    const box = found.objectAtIndex(i).boundingBox;
    out.push(argv[1] === 'boxes'
      ? JSON.stringify([text, box.origin.x, 1-box.origin.y-box.size.height,
                        box.size.width, box.size.height, first.confidence])
      : text);
  }
  return out.join('\\n');
}
"""


def _ocr(image: Image.Image) -> str | None:
    binary = shutil.which("tesseract")
    if not binary and sys.platform != "darwin":
        return None
    with tempfile.TemporaryDirectory(prefix="skaz-ocr-") as tmp:
        path = Path(tmp) / "scan.png"
        image.save(path, "PNG")
        commands: list[list[str]] = []
        if sys.platform == "darwin":
            commands.append(["/usr/bin/osascript", "-l", "JavaScript", "-e", _VISION, str(path)])
        if binary:
            commands.append([binary, str(path), "stdout", "-l", "rus+eng", "--psm", "3"])
        for command in commands:
            try:
                job = subprocess.run(command, capture_output=True, timeout=30, check=True)
                return job.stdout.decode("utf-8", "replace").strip()
            except (OSError, subprocess.SubprocessError):
                continue
        return None


def _key(text: str) -> str:
    return "".join(text.casefold().split())


def recognize_image(webp: bytes) -> str | None:
    """Local recognition of the already verified, normalized material image."""
    try:
        with Image.open(io.BytesIO(webp)) as image:
            image.thumbnail((MAX_PAGE_EDGE, MAX_PAGE_EDGE), Image.Resampling.LANCZOS)
            return _ocr(image)
    except (OSError, ValueError, Image.DecompressionBombError):
        return None


def _box(box: Box) -> str:
    return ",".join(f"{v:.2f}" for v in box)


@dataclass
class CardBlock:
    box: Box
    markup: str
    paragraph: Paragraph | None = None


def _in_reading_order(blocks: list[CardBlock], width: float) -> list[CardBlock]:
    ordered = sorted(blocks, key=lambda v: (v.box[1], v.box[0]))
    # A spanning heading, figure or footer breaks the two-column reading band.
    middle = width / 2
    result: list[CardBlock] = []
    band: list[CardBlock] = []

    def flush() -> None:
        left = [item for item in band if item.box[2] <= middle]
        right = [item for item in band if item.box[0] >= middle]
        overlap = (
            left
            and right
            and max(item.box[3] for item in left) > right[0].box[1]
            and max(item.box[3] for item in right) > left[0].box[1]
        )
        result.extend([*left, *right] if overlap else band)
        band.clear()

    for block in ordered:
        if block.box[0] < middle < block.box[2]:
            flush()
            result.append(block)
        else:
            band.append(block)
    flush()
    return result


def build_card(data: bytes, fallback: str) -> tuple[PdfExtraction, bytes]:
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="skaz-pdf-text") as work:
        text_task = work.submit(extract_pdf, data)
        pages, recognized = _visual_pages(data, text_task, work)
        extraction = text_task.result()
    title = escape(extraction.title or fallback)
    output = [
        f'<!doctype html><html><head><meta charset="utf-8"><title>{title}</title>'
        '<meta name="viewport" content="width=device-width, initial-scale=1"><style>'
        "body{font:1rem/1.55 system-ui;max-width:58rem;margin:auto;padding:1rem;color-scheme:light dark}"
        "section{border-block-start:1px solid #8886;margin-block:1rem}"
        "figure{margin:1rem 0}svg{max-width:100%;height:auto}"
        "summary{cursor:pointer}p{white-space:pre-wrap}</style></head><body>"
    ]
    assets: dict[str, bytes] = {}
    paragraphs: list[Paragraph] = []
    by_page: dict[int, list[Paragraph]] = {}
    for paragraph in extraction.paragraphs:
        if paragraph.page is not None:
            by_page.setdefault(paragraph.page, []).append(paragraph)
    for number, page in enumerate(pages, 1):
        source = by_page.get(number, [])
        output.append(
            f'<section data-page="{number}" data-width="{page.width}" data-height="{page.height}"'
            f' data-blocked="{int(page.blocked)}"><h2>Page {number}</h2>'
        )
        blocks: list[CardBlock] = []
        chart_boxes = () if page.whole else tuple(page.charts)
        line_index = 0
        for index, p in enumerate(source):
            key = _key(p.text)
            # Match guarded paragraphs to drawing positions. Geometry never introduces new text.
            matched: list[Box] = []
            for j in range(line_index, len(page.lines)):
                pos, line = page.lines[j]
                if _key(line) and _key(line) in key:
                    matched.append(pos)
                    line_index = j + 1
                    if _key(line) == key:
                        break
                elif matched:
                    break
            if matched and all(any(_inside(b, c) for c in chart_boxes) for b in matched):
                continue
            pos = _union(matched) if matched else (20, 20 + index * 14, page.width - 20, 33 + index * 14)
            tag = "h3" if p.role == "heading" else "p"
            hint = '' if matched else ' data-flow="1"'
            markup = f'<{tag} data-text="1" data-box="{_box(pos)}"{hint}>{escape(p.text)}</{tag}>'
            blocks.append(CardBlock(pos, markup, p))
        for pos, image in page.figures:
            asset = hashlib.sha256(image).hexdigest()
            attributes = ' data-vector="1"' if pos in page.chart_boxes and not page.whole else ''
            if chart := page.charts.get(pos):
                attributes += f' data-overlay="{drawing.OVERLAY_VERSION}"'
                attributes += f' data-chart="{escape(chart.model_dump_json())}"'
            assets.setdefault(asset, image)
            with Image.open(io.BytesIO(image)) as decoded:
                w, h = decoded.size
            blocks.append(
                CardBlock(
                    pos,
                    f'<figure data-asset="{asset}" data-box="{_box(pos)}"{attributes}>'
                    f'<svg role="img" aria-label="Page {number} illustration" width="{w}" height="{h}" '
                    f'viewBox="0 0 {w} {h}"><use href="#asset-{asset}"/></svg></figure>',
                    None,
                )
            )
        if page.whole and page.figures:
            for block in blocks:
                if block.paragraph is None:
                    output.append(block.markup)
            transcript = [b.paragraph for b in blocks if b.paragraph is not None]
            if page.scan and not transcript:
                ocr = recognized.get(number)
                if ocr is None:
                    output.append("<p>Text recognition is unavailable on this computer.</p>")
                elif ocr:
                    ocr = clean_invisible(ocr, page=number).text
                    transcript = [Paragraph(line, page=number) for line in ocr.splitlines() if line.strip()]
            if transcript:
                output.append("<details><summary>Recognized text</summary>")
                output.extend(f'<p data-text="1">{escape(p.text)}</p>' for p in transcript)
                output.append("</details>")
                paragraphs.extend(transcript)
        else:
            for block in _in_reading_order(blocks, page.width):
                output.append(block.markup)
                if block.paragraph is not None:
                    paragraphs.append(block.paragraph)
        output.append("</section>")
    output.append('<svg width="0" height="0" aria-hidden="true"><defs>')
    output.extend(_asset_markup("asset-" + asset, image) for asset, image in assets.items())
    base = "".join(output).encode()
    end = b"</defs></svg></body></html>"
    remaining = MAX_CARD_BYTES - len(base) - len(end)
    if remaining < 0:
        raise PdfRejected("The illustrated material exceeds the local import size limit.")

    # The reading layout gets the existing storage budget first. A complete visual that does not
    # fit is unavailable for model input, but the document and its searchable text can still be saved.
    visuals: list[bytes] = []
    for number, page in enumerate(pages, 1):
        if page.raster is not None and not page.whole:
            visual_markup = _asset_markup(f"page-visual-{number}", page.raster).encode()
            if len(visual_markup) <= remaining:
                visuals.append(visual_markup)
                remaining -= len(visual_markup)
    card = b"".join((base, *visuals, end))
    return replace(
        extraction, paragraphs=paragraphs, failure=None if paragraphs else extraction.failure
    ), card


def _asset_markup(asset_id: str, image: bytes) -> str:
    with Image.open(io.BytesIO(image)) as decoded:
        w, h = decoded.size
    encoded = base64.b64encode(image).decode("ascii")
    return f'<image id="{asset_id}" width="{w}" height="{h}" href="data:image/webp;base64,{encoded}"/>'


def card_pages(data: bytes) -> list[etree._Element]:
    if len(data) > MAX_CARD_BYTES:
        raise PdfRejected("The stored material exceeds the local import size limit.")
    tree = etree.HTML(data, parser=etree.HTMLParser(no_network=True, encoding="utf-8", huge_tree=True))
    if tree is None or not (pages := list(tree.iter("section"))):
        raise PdfRejected("The stored document could not be read.")
    return pages


def _page_visual_asset(page: etree._Element) -> str | None:
    # Existing cards already render a whole scan or complex page as a single figure.
    # Partial figures and the HTML transcription cannot reconstruct the original typography.
    bounds = _box((0, 0, float(page.attrib["data-width"]), float(page.attrib["data-height"])))
    figures = page.findall("figure")
    if len(figures) == 1 and figures[0].get("data-box") == bounds:
        asset = figures[0].get("data-asset")
        return asset if isinstance(asset, str) else None
    return None


def card_page_png(pages: list[etree._Element], number: int) -> bytes:
    return render_card_section(pages[number - 1], number)


def render_card_section(page: etree._Element, number: int) -> bytes:
    if page.get("data-blocked") == "1":
        raise PdfRejected(f"SKAZ can't faithfully render page {number} with its hidden text.")
    try:
        asset = _page_visual_asset(page)
        ids = {f"page-visual-{number}"}
        if asset:
            ids.add(f"asset-{asset}")
        href = next(
            (el.get("href", "") for el in page.getroottree().getroot().iter("image") if el.get("id") in ids),
            "",
        )
        prefix = "data:image/webp;base64,"
        if not href.startswith(prefix):
            raise PdfRejected(
                f"Page {number} has no stored full-page image. Attach the page as an image to use it."
            )
        with Image.open(io.BytesIO(base64.b64decode(href[len(prefix):], validate=True))) as image:
            if image.format != "WEBP" or max(image.size) > MAX_PAGE_EDGE + 1:
                raise ValueError("Invalid page image")
            out = io.BytesIO()
            image.convert("RGB").save(out, "PNG")
            return out.getvalue()
    except (OSError, KeyError, ValueError, Image.DecompressionBombError) as error:
        raise PdfRejected(f"Could not read the stored image for page {number}.") from error
