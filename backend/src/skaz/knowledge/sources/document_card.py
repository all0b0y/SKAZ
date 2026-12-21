"""Build a portable, script-free material from a PDF. Coordinates use the top-left origin."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import math
import os
import re
import subprocess
import threading
from collections.abc import Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from html import escape
from pathlib import Path
from typing import TYPE_CHECKING, cast

from lxml import etree  # type: ignore[import-untyped]
from PIL import Image

from . import drawing, local_ocr, structures
from .fragments import Paragraph
from .guard import clean_invisible
from .pdf import PdfExtraction, PdfRejected, extract_pdf, open_pdf, pdf_raster_inputs

if TYPE_CHECKING:
    import pypdfium2 as pdfium  # type: ignore[import-untyped]

    from .slide_notes import ChartSource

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
    words: list[tuple[Box, str]] = field(default_factory=list)
    figures: list[tuple[Box, bytes]] = field(default_factory=list)
    chart_boxes: list[Box] = field(default_factory=list)
    charts: dict[Box, drawing.KbChartData] = field(default_factory=dict)
    structures: list[structures.Structure] = field(default_factory=list)
    scan: bool = False
    whole: bool = False
    blocked: bool = False
    raster: bytes | None = None
    recognition: local_ocr.Reading | None = None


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


def _native_words(textpage: pdfium.PdfTextPage, height: float) -> list[drawing.Label]:
    """Get exact word boxes while PDFium is locked. Skip ambiguous UCS-2 offsets."""
    try:
        count = textpage.count_chars()
        if count <= 0 or count > 16_000:
            return []
        text = textpage.get_text_range(index=0, count=count)
        if len(text) != count:
            # A broken font can skip an individual code point. Do not shift all
            # subsequent character boxes left or discard the rest of the page.
            parts = [textpage.get_text_range(index=i, count=1) for i in range(count)]
            text = "".join(c if len(c) == 1 else " " for c in parts)
        text = text.replace("\x00", " ").replace("�", " ")
        words = []
        for match in re.finditer(r"\S+", text):
            bounds = []
            for index in range(match.start(), match.end()):
                x0, y0, x1, y1 = textpage.get_charbox(index)
                if not all(math.isfinite(v) for v in (x0, y0, x1, y1)):
                    return []
                bounds.append((x0, height - y1, x1, height - y0))
            words.append((_union(bounds), match[0]))
        return words
    except (UnicodeError, ValueError, IndexError, RuntimeError):
        return []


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
        complex_page = rotated or any(
            abs(a - b) > 1.0 for a, b in zip(page.get_bbox(), (0.0, 0.0, width, height), strict=True)
        )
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
        result.scan = (len(images) == 1 and image_area > 0.70 * width * height) or (
            bool(images) and not result.lines and image_area >= 0.50 * width * height
        )
        # Pairs of wide, aligned horizontal rules mark booktabs/grid tables; route them
        # through the visual layout detector so tables stay whole and typed as "table".
        h_rules = [b for b in paths if (b[3] - b[1]) < 8 and (b[2] - b[0]) >= 0.25 * width]
        for idx_a, rule_a in enumerate(h_rules):
            if complex_page:
                break
            aw = rule_a[2] - rule_a[0]
            for rule_b in h_rules[idx_a + 1 :]:
                bw = rule_b[2] - rule_b[0]
                overlap_x = min(rule_a[2], rule_b[2]) - max(rule_a[0], rule_b[0])
                gap_y = abs(rule_a[1] - rule_b[1])
                if overlap_x >= 0.5 * min(aw, bw) and 10.0 <= gap_y <= 0.55 * height:
                    complex_page = True
                    break
        # A chart is often drawn from individual axes, bars and strokes. Keep touching marks
        # together, including nearby labels but excluding the author's figure caption.
        clusters: list[tuple[Box, int]] = []
        if len(paths) > 600:
            complex_page = True
        else:
            for path in paths:
                touching = [entry for entry in clusters if _near(path, entry[0], 15)]
                clusters = [entry for entry in clusters if entry not in touching]
                clusters.append(
                    (
                        _union([path, *(entry[0] for entry in touching)]),
                        1 + sum(entry[1] for entry in touching),
                    )
                )
        if not rotated and result.lines:
            result.words = _native_words(textpage, height)
        if not rotated and vertices < 24000 and not result.scan:
            result.structures = structures.detect(strokes, result.lines, width, height)
        regions = [(box, True) for box in images]
        for item in result.structures:
            result.chart_boxes.append(item.box)
            regions.append((item.box, False))
        for core, path_count in clusters.copy():
            if any(_inside(core, item.box) or _inside(item.box, core) for item in result.structures):
                clusters.remove((core, path_count))
        for core, path_count in clusters:
            cw, ch = core[2] - core[0], core[3] - core[1]
            # Thin decorative rules, underlines, and LaTeX footnote lines are text layout.
            if cw < 8 or ch < 8:
                continue
            # Full-page borders or background rectangles frame prose rather than figures.
            if cw > 0.92 * width and ch > 0.92 * height and path_count <= 4:
                continue
            if path_count <= 3 and not any(_CAPTION.match(t) and _near(b, core, 40) for b, t in result.lines):
                # Keep arbitrary illustrations and plots, but do not replace a
                # heading or paragraph with an isolated rectangular backdrop.
                enclosed = [b for b in paths if _inside(b, core)]
                filled = [
                    s
                    for s in strokes
                    if len(s) == 5 and s[0] == s[-1] and all(_near((x, y, x, y), core, 0.1) for x, y in s)
                ]
                if len(filled) == len(enclosed) and (
                    path_count == 1 or any(_inside(b, core) for b, _ in result.lines)
                ):
                    continue
            if path_count <= 3:
                inside_lines = [(b, t) for b, t in result.lines if _inside(b, core)]
                if (
                    inside_lines
                    and sum(len(t) for _, t in inside_lines) >= 140
                    and max(len(t) for _, t in inside_lines) >= 45
                    and not drawing.read_chart(
                        core,
                        inside_lines,
                        [s for s in strokes if any(_inside((*p, *p), core) for p in s)],
                        "pt",
                    )
                ):
                    continue
            near = [
                box
                for box, text in result.lines
                if not _CAPTION.match(text) and len(text) <= 40 and _near(box, core, 12)
            ]
            region = _union([core, *near])
            result.chart_boxes.append(region)
            regions.append((region, False))
        # Merge overlapping regions instead of falling back to a whole-page screenshot.
        merged: list[tuple[Box, bool]] = []
        for box, photo in regions:
            overlapping = [entry for entry in merged if _near(box, entry[0], 0)]
            if overlapping:
                merged = [entry for entry in merged if entry not in overlapping]
                box = _union([box, *(entry[0] for entry in overlapping)])
                photo = photo or any(entry[1] for entry in overlapping)
            merged.append((box, photo))
        regions = merged
        if len(regions) > 32:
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
    budget = local_ocr.Budget()
    pending_ocr: tuple[int, Future[tuple[str | None, local_ocr.Reading | None]]] | None = None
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
                    recognized[pending_ocr[0]], pages[pending_ocr[0] - 1].recognition = pending_ocr[
                        1
                    ].result()
                pending_ocr = number, work.submit(_read_scan, rendered, budget)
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
        recognized[pending_ocr[0]], pages[pending_ocr[0] - 1].recognition = pending_ocr[1].result()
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
    if (argv[1] === 'boxes') {
      try {
        const boxes = [];
        const pattern = /\\S+/g;
        let match;
        while ((match = pattern.exec(text)) !== null) {
          const range = $.NSMakeRange(match.index, match[0].length);
          const b = first.boundingBoxForRangeError(range, Ref()).boundingBox;
          boxes.push(JSON.stringify([match[0], b.origin.x, 1-b.origin.y-b.size.height,
            b.size.width, b.size.height, first.confidence, i]));
        }
        if (boxes.length) {
          out.push(...boxes);
          continue;
        }
      } catch (e) { /* older Vision versions supply only the line */ }
    }
    const box = found.objectAtIndex(i).boundingBox;
    out.push(argv[1] === 'boxes'
      ? JSON.stringify([text, box.origin.x, 1-box.origin.y-box.size.height,
                        box.size.width, box.size.height, first.confidence])
      : text);
  }
  return out.join('\\n');
}
"""


_WINDOWS_OCR_PS = (
    "$ProgressPreference = 'SilentlyContinue'\n"
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n"
    "Add-Type -AssemblyName System.Runtime.WindowsRuntime\n"
    "$null = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]\n"
    "$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]\n"
    "$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]\n"
    "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { "
    "$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod })[0]\n"
    "function Await($op, $type) { "
    "$t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(); return $t.Result }\n"
    "$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:SKAZ_OCR_PATH)) "
    "([Windows.Storage.StorageFile])\n"
    "$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) "
    "([Windows.Storage.Streams.IRandomAccessStream])\n"
    "$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) "
    "([Windows.Graphics.Imaging.BitmapDecoder])\n"
    "$bmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])\n"
    "$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()\n"
    "if ($null -eq $engine) { "
    "$lang = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | Select-Object -First 1; "
    "if ($lang) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang) } }\n"
    "if ($null -eq $engine) { exit 2 }\n"
    "$res = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])\n"
    "$n = 0\n"
    "foreach ($line in $res.Lines) {\n"
    "  $n += 1\n"
    "  foreach ($word in $line.Words) {\n"
    "    $b = $word.BoundingRect\n"
    "    [pscustomobject]@{text=$word.Text;x=$b.X;y=$b.Y;w=$b.Width;h=$b.Height;line=$n} "
    "| ConvertTo-Json -Compress\n"
    "  }\n"
    "}\n"
)


def _windows_ocr_lines(
    path: Path, timeout: float = local_ocr.PAGE_SECONDS
) -> list[local_ocr.WindowsWord] | None:
    encoded = base64.b64encode(_WINDOWS_OCR_PS.encode("utf-16le")).decode("ascii")
    env = {**os.environ, "SKAZ_OCR_PATH": str(path)}
    try:
        job = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
            capture_output=True,
            timeout=timeout,
            check=True,
            env=env,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    lines: list[local_ocr.WindowsWord] = []
    for raw_line in job.stdout.decode("utf-8", "replace").splitlines():
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        try:
            entry = json.loads(raw_line)
            text = str(entry["text"]).strip()
            if text:
                lines.append(
                    (
                        text,
                        float(entry["x"]),
                        float(entry["y"]),
                        float(entry["w"]),
                        float(entry["h"]),
                        int(entry["line"]),
                    )
                )
        except (ValueError, KeyError, TypeError):
            continue
    return lines


def _read_scan(image: Image.Image, budget: local_ocr.Budget) -> tuple[str | None, local_ocr.Reading | None]:
    token = local_ocr.current_budget.set(budget)
    budget.last = None
    try:
        return _ocr(image), budget.last
    finally:
        local_ocr.current_budget.reset(token)


def _ocr(image: Image.Image) -> str | None:
    reading = local_ocr.read(image, _VISION, _windows_ocr_lines)
    return reading.text if reading.words or reading.issue == "blank" else None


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
    sort_y: float | None = None


def _in_reading_order(blocks: list[CardBlock], width: float) -> list[CardBlock]:
    ordered = sorted(blocks, key=lambda v: (v.box[1] if v.sort_y is None else v.sort_y, v.box[0]))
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


def _match_paragraph_boxes(text: str, lines: Sequence[tuple[Box, str]], start: int) -> tuple[list[Box], int]:
    """Match one guarded paragraph sequentially to PDF drawing lines without corrupting `start`."""
    key = _key(text)
    if not key:
        return [], start
    matched: list[Box] = []
    cursor = 0
    matched_chars = 0
    end_j = start
    anchor_limit = max(12, len(key) // 4)
    single_exact = False
    for j in range(start, len(lines)):
        pos, line = lines[j]
        lkey = _key(line)
        if not lkey:
            continue
        if not matched:
            if len(lkey) < 4 and lkey != key:
                continue
            found_at = key.find(lkey)
            if 0 <= found_at <= anchor_limit:
                matched.append(pos)
                cursor = found_at + len(lkey)
                matched_chars = len(lkey)
                end_j = j + 1
                single_exact = lkey == key
                if cursor >= len(key):
                    break
        else:
            prev = matched[-1]
            if abs(pos[1] - prev[3]) > 24 or pos[1] < prev[1] - 12:
                break
            search_from = max(0, cursor - 4) if len(lkey) >= 4 else cursor
            found_at = key.find(lkey, search_from)
            if found_at != -1 and found_at - cursor <= 25:
                matched.append(pos)
                cursor = max(cursor, found_at + len(lkey))
                matched_chars += len(lkey)
                end_j = j + 1
                if cursor >= len(key):
                    break
            else:
                break
    if matched and (matched_chars >= 0.35 * len(key) or matched_chars >= 16 or single_exact):
        return matched, end_j
    return [], start


def _ordered_rows(
    page: VisualPage,
    source: list[Paragraph],
    number: int,
) -> dict[int, tuple[Box, float | None]]:
    """Reorder only existing words. Never reintroduce hidden, blocked or filtered PDF text."""
    if page.blocked:
        page.structures.clear()
        return {}

    def key(text: str) -> str:
        return _key(text.replace("�", ""))

    source_text = "".join(key(p.text) for p in source)
    drawing_text = "".join(key(t) for _, t in page.lines)
    if not source_text or source_text != drawing_text:
        page.structures.clear()
        return {}
    # Distinguish repeated rows by the actual paragraph they generated.
    result: dict[int, tuple[Box, float | None]] = {}
    for item in page.structures:
        if not item.rows:
            continue
        # Replace the complete set of source paragraphs occupied by the labels.
        # Leave unrelated words (including legends and axis ticks) in their own rows.
        members = set(item.labels)
        positions = [i for i, line in enumerate(page.lines) if line in members]
        if len(positions) != len(members):
            continue
        start = sum(len(key(t)) for _, t in page.lines[: positions[0]])
        end = sum(len(key(t)) for _, t in page.lines[: positions[-1] + 1])
        offset = 0
        hits = []
        for idx, p in enumerate(source):
            size = len(key(p.text))
            if offset < end and offset + size > start:
                hits.append((idx, offset, offset + size))
            offset += size
        if not hits:
            continue
        rows: list[drawing.Label] = []
        offset = 0
        for box, text in page.lines:
            next_offset = offset + len(key(text))
            if hits[0][1] <= offset and next_offset <= hits[-1][2] and (box, text) not in members:
                rows.append((box, text))
            offset = next_offset
        rows.extend(item.rows)
        original = "".join(key(s.text) for s in source[hits[0][0] : hits[-1][0] + 1])
        if sorted(original) != sorted("".join(key(t) for _, t in rows)):
            continue
        replacements = []
        for box, text in rows:
            paragraph = Paragraph(text, page=number)
            # All categories share one baseline. Sort bars left to right, not tallest first.
            baseline = item.box[3] if item.chart and (box, text) in item.rows else None
            result[id(paragraph)] = (box, baseline)
            replacements.append(paragraph)
        source[hits[0][0] : hits[-1][0] + 1] = replacements
        if item.chart and not page.whole:
            page.charts[item.box] = item.chart
    return result


def _confirm_series(page: VisualPage, sources: list[ChartSource]) -> None:
    """Trust a source series only if every category and plotted value agrees with the page."""
    for item in page.structures:
        if not item.chart:
            continue
        points = item.chart.series[0].points
        candidates = [
            series for series in sources if [_key(c) for c, _ in series] == [_key(str(pt.x)) for pt in points]
        ]
        if not candidates:
            continue
        if len(candidates) != 1 or any(pt.y != v for pt, (_, v) in zip(points, candidates[0], strict=True)):
            # Never teach the index a pair that the embedded data contradicts.
            item.chart = None
            item.rows = item.labels
            page.charts.pop(item.box, None)
            continue
        item.chart.check.source_verified = True


def build_card(
    data: bytes,
    fallback: str,
    *,
    chart_sources: dict[int, list[ChartSource]] | None = None,
    presentation: bool = False,
) -> tuple[PdfExtraction, bytes]:
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="skaz-pdf-text") as work:
        text_task = work.submit(extract_pdf, data)
        pages, recognized = _visual_pages(data, text_task, work)
        extraction = text_task.result()
    # The converter may copy its random temporary filename into /Title.
    # Drop that exact placeholder before creating either the card or catalog row.
    if presentation and re.fullmatch(
        r"SKAZ-[0-9a-f]{32}(?:\.(?:key|pptx|pdf))?", extraction.title or "", re.I,
    ):
        extraction = replace(extraction, title=None)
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
    issues: dict[str, str] = {}
    engines: dict[str, str] = {}
    by_page: dict[int, list[Paragraph]] = {}
    for paragraph in extraction.paragraphs:
        if paragraph.page is not None:
            by_page.setdefault(paragraph.page, []).append(paragraph)
    for number, page in enumerate(pages, 1):
        source = by_page.get(number, [])
        if chart_sources and number in chart_sources:
            _confirm_series(page, chart_sources[number])
        attributes = ""
        if page.words and not page.blocked:
            page_words = "".join(t for _, t in page.words)
            guarded = "".join("".join(p.text.split()) for p in source)
            if page_words == guarded.replace("�", ""):
                native = [(_box(b), t) for b, t in page.words]
                attributes += f' data-native="{escape(json.dumps(native, ensure_ascii=False))}"'
        rows = _ordered_rows(page, source, number)
        if page.recognition:
            engines[str(number)] = page.recognition.engine
            if issue := page.recognition.issue:
                issues[str(number)] = issue
            attributes += f' data-engine="{page.recognition.engine}"'
            if page.recognition.words:
                boxes = [
                    (w.text, w.box, w.confidence, w.line)
                    for w in page.recognition.words
                    if clean_invisible(w.text, page=number).text == w.text
                ]
                attributes += f' data-words="{escape(json.dumps(boxes, ensure_ascii=False))}"'
        if page.structures:
            raw = json.dumps(
                [s.model_dump(exclude={"labels", "rows"}) for s in page.structures], ensure_ascii=False
            )
            attributes += f' data-structures="{escape(raw)}"'
        output.append(
            f'<section data-page="{number}" data-width="{page.width}" data-height="{page.height}"'
            f' data-blocked="{int(page.blocked)}"{attributes}><h2>Page {number}</h2>'
        )
        blocks: list[CardBlock] = []
        chart_boxes = () if page.whole else tuple(page.charts)
        line_index = 0
        for index, p in enumerate(source):
            # Match guarded paragraphs to drawing positions. Geometry never introduces new text.
            if id(p) in rows:
                pos, baseline = rows[id(p)]
                blocks.append(
                    CardBlock(
                        pos,
                        f'<p data-text="1" data-box="{_box(pos)}">{escape(p.text)}</p>',
                        p,
                        sort_y=baseline,
                    )
                )
                continue
            matched, line_index = _match_paragraph_boxes(p.text, page.lines, line_index)
            if matched and all(any(_inside(b, c) for c in chart_boxes) for b in matched):
                continue
            pos = _union(matched) if matched else (20, 20 + index * 14, page.width - 20, 33 + index * 14)
            tag = "h3" if p.role == "heading" else "p"
            hint = "" if matched else ' data-flow="1"'
            markup = f'<{tag} data-text="1" data-box="{_box(pos)}"{hint}>{escape(p.text)}</{tag}>'
            blocks.append(CardBlock(pos, markup, p))
        for pos, image in page.figures:
            asset = hashlib.sha256(image).hexdigest()
            attributes = ' data-vector="1"' if pos in page.chart_boxes and not page.whole else ""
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
            text_blocks = [b for b in blocks if b.paragraph is not None]
            transcript = [b.paragraph for b in text_blocks if b.paragraph is not None]
            if page.scan and not transcript:
                ocr = recognized.get(number)
                if ocr is None:
                    output.append("<p>Text recognition is unavailable on this computer.</p>")
                elif ocr:
                    ocr = clean_invisible(ocr, page=number).text
                    transcript = [Paragraph(line, page=number) for line in ocr.splitlines() if line.strip()]
            if transcript:
                output.append("<details><summary>Recognized text</summary>")
                if text_blocks:
                    output.extend(b.markup for b in text_blocks)
                else:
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
        extraction,
        paragraphs=paragraphs,
        ocr_issues=issues,
        ocr_engines=engines,
        failure=None if paragraphs else (_failure(issues) if issues else extraction.failure),
    ), card


def _failure(issues: dict[str, str]) -> str:
    if "language" in issues.values():
        return "Local OCR could not load a required language. Install the language data and retry."
    if "timeout" in issues.values():
        return "Local text recognition timed out. Retry individual pages."
    if set(issues.values()) == {"blank"}:
        return "The scanned pages are blank."
    if "low_confidence" in issues.values():
        return "Text recognition was uncertain. Check the original page and retry."
    if "corrupt" in issues.values():
        return "Local text recognition failed. Check the page and OCR installation."
    return "Local text recognition is unavailable on this computer."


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
        with Image.open(io.BytesIO(base64.b64decode(href[len(prefix) :], validate=True))) as image:
            if image.format != "WEBP" or max(image.size) > MAX_PAGE_EDGE + 1:
                raise ValueError("Invalid page image")
            out = io.BytesIO()
            image.convert("RGB").save(out, "PNG")
            return out.getvalue()
    except (OSError, KeyError, ValueError, Image.DecompressionBombError) as error:
        raise PdfRejected(f"Could not read the stored image for page {number}.") from error
