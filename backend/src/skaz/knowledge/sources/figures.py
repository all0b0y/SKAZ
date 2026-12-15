"""Look up figures on verified pages and read raster marks only on an explicit request."""

from __future__ import annotations

import io
import re
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from PIL import Image, ImageFilter
from pydantic import BaseModel, TypeAdapter, ValidationError

from ..errors import NotFound
from ..keyed_locks import KeyedThreadLocks
from .card_window import CardWindow, is_stored_card, open_card
from .clips import KbClipRect
from .document_card import _CAPTION, _page_visual_asset, card_pages, render_card_section
from .drawing import OVERLAY_VERSION, KbChartData, Label, Stroke, read_chart
from .regions import pdf_rect, recognize, rect
from .service import SourceService

RegionKind = Literal["chart", "table", "picture", "text"]
FigureSource = Literal["vector", "raster", "page"]
_REGION_KINDS: dict[int, RegionKind] = {1: "picture", 8: "table", 18: "chart"}


class KbPageRegion(BaseModel):
    kind: RegionKind
    rect: KbClipRect
    label: str | None


class KbFigure(BaseModel):
    id: str
    page: int
    rect: KbClipRect
    caption: str | None
    source: FigureSource
    regions: list[KbPageRegion]
    data: KbChartData | None


class KbFigures(BaseModel):
    figures: list[KbFigure]


# Bump when the model, preprocessing or region interpretation changes.
_LAYOUT_VERSION = 1
_PAGE_LOCKS = KeyedThreadLocks()
_REGIONS = TypeAdapter(list[KbPageRegion])


def _cached_regions(card: CardWindow, page: int) -> list[KbPageRegion] | None:
    with card.kb.db.read() as conn:
        row = conn.execute(
            "SELECT regions FROM card_layouts WHERE material_id=? AND page=? AND digest=? AND version=?",
            (card.material_id, page, card.digest, _LAYOUT_VERSION),
        ).fetchone()
    if row is None:
        return None
    try:
        return _REGIONS.validate_json(row[0])
    except ValidationError:
        return None  # Rebuild damaged cache entries from the verified page.


def _remember_regions(card: CardWindow, page: int, regions: list[KbPageRegion]) -> None:
    # Don't write back to a removed or replaced card after a slow inference.
    with card.kb.db.write_rebuildable() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO card_layouts(material_id,page,digest,version,regions) "
            "SELECT material_id,?,digest,?,? FROM card_heads WHERE material_id=? AND digest=? AND stamp=?",
            (page, _LAYOUT_VERSION, _REGIONS.dump_json(regions), card.material_id, card.digest, card.stamp),
        )


@lru_cache(maxsize=1)
def _model() -> Any:
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    options.log_severity_level = 3
    model = Path(__file__).with_name("layout") / "pp_doclayout_s.onnx"
    return ort.InferenceSession(str(model), sess_options=options, providers=["CPUExecutionProvider"])


def _layout(image: Image.Image) -> list[KbPageRegion]:
    import numpy as np

    small = image.convert("RGB").resize((480, 480), Image.Resampling.BILINEAR)
    pixels = np.asarray(small, dtype=np.float32) / 255
    pixels -= [0.485, 0.456, 0.406]
    pixels /= [0.229, 0.224, 0.225]
    w, h = image.size
    boxes, count = _model().run(
        None,
        {
            "image": pixels.transpose(2, 0, 1)[None, ...],
            "scale_factor": np.array([[480 / h, 480 / w]], dtype=np.float32),
        },
    )
    output = []
    for cls, score, x, y, r, b in boxes[: int(count.item())].tolist():
        area = rect(x / w, y / h, (r - x) / w, (b - y) / h)
        if score >= 0.3 and area:
            kind: RegionKind = _REGION_KINDS.get(int(cls), "text")
            output.append(KbPageRegion(kind=kind, rect=area, label=None))
    return sorted(output, key=lambda hit: (hit.rect.y, hit.rect.x))


def _raster_data(image: Image.Image, page: int) -> KbChartData | None:
    """Measure separated bars or a continuous coloured trace, ignoring text and neutral grid lines."""
    import numpy as np

    w, h = image.size
    labels: list[Label] = []
    rgb = np.asarray(image.convert("RGB"))
    colour = np.ptp(rgb, axis=2) > 42
    # A chart can mix grey and coloured bars. A 5-pixel opening keeps solid
    # neutral fills without mistaking thin axis rules or type for another series.
    neutral = Image.fromarray((~colour & (rgb.max(axis=2) < 205)).astype(np.uint8))
    filled = neutral.filter(ImageFilter.MinFilter(5)).filter(ImageFilter.MaxFilter(5))
    original_ink = colour | (np.asarray(filled) > 0)
    ink = original_ink.copy()
    # Recognize numbers on a separate copy. A block of adjacent bars is often
    # mistaken for a single word, hiding the very marks we want to measure.
    paper = rgb.copy()
    # Remove a light one-pixel compression fringe only from the OCR copy.
    # Dark type and the source mask used for the overlay stay intact.
    halo = np.asarray(Image.fromarray(ink.astype(np.uint8)).filter(ImageFilter.MaxFilter(3))) > 0
    paper[ink | (halo & (rgb.min(axis=2) > 64))] = 255
    dark = paper[:, :, 0] < 110
    paper[dark.sum(axis=1) > w * 0.65, :] = 255
    paper[:, dark.sum(axis=0) > h * 0.65] = 255
    ticks = Image.fromarray(paper)
    if max(w, h) < 1200:
        ticks = ticks.resize((2 * w, 2 * h), Image.Resampling.BICUBIC)
    words = recognize(ticks, page, numbers=True)
    for word in words.regions:
        box = word.rect
        if not any(c.isdigit() for c in word.text) or box.h > 0.18:
            continue
        x, y = box.x * w, box.y * h
        r, b = x + box.w * w, y + box.h * h
        labels.append(((x, y, r, b), word.text))
        ink[int(y) : int(b) + 1, int(x) : int(r) + 1] = False
    if not ink.any():
        ink = np.asarray(image.convert("L")) < 110
        for (x, y, r, b), _ in labels:
            ink[int(y) : int(b) + 1, int(x) : int(r) + 1] = False
        ink[ink.sum(axis=1) > w * 0.65, :] = False
        ink[:, ink.sum(axis=0) > h * 0.65] = False
        original_ink = ink
    strokes: list[Stroke] = []
    columns = np.flatnonzero(ink.any(axis=0))
    for run in np.split(columns, np.flatnonzero(np.diff(columns) > 1) + 1):
        if len(run) < 4:
            continue
        left, right = int(run[0]), int(run[-1])
        part = ink[:, run]
        top = part.argmax(axis=0)
        bottom = h - 1 - part[::-1].argmax(axis=0)
        if np.ptp(top) <= 2 and np.ptp(bottom) <= 2 and np.median(bottom - top) >= 4:
            a, b = float(np.median(top)), float(np.median(bottom))
            strokes.append([(left, a), (right, a), (right, b), (left, b)])
        elif len(run) > w * 0.15 and np.max(bottom - top) < h * 0.08:
            strokes.append([(float(x), float((a + b) / 2)) for x, a, b in zip(run, top, bottom, strict=True)])
    return read_chart((0, 0, w, h), labels, strokes, "px", ink=original_ink)


def _inspect_image(card: CardWindow, n: int, box: KbClipRect, *, whole: bool,
                   read: bool) -> tuple[list[KbPageRegion], KbChartData | None]:
    # Concurrent lists and a direct Read share the work. No database lock during rendering or inference.
    with _PAGE_LOCKS.hold(f"{card.material_id}:{n}"):
        regions = _cached_regions(card, n) if whole else []
        if regions is not None and not read:
            return regions, None
        section = card_pages(card.html(n, visual=True))[0]
        with Image.open(io.BytesIO(render_card_section(section, n))) as picture:
            if regions is None:
                regions = _layout(picture)
                _remember_regions(card, n, regions)
            if not read:
                return regions, None
            w, h = picture.size
            with picture.crop((box.x * w, box.y * h, (box.x + box.w) * w, (box.y + box.h) * h)) as crop:
                return regions, _raster_data(crop, n)


def _on_page(card: CardWindow, n: int, requested: str | None = None) -> list[KbFigure]:
    raw = card.part(f"p{n}")
    if not raw or b"<figure " not in raw:
        return []
    page = card_pages(raw)[0]
    if page.get("data-blocked") == "1":
        return []
    width, height = float(page.attrib["data-width"]), float(page.attrib["data-height"])
    whole = _page_visual_asset(page) is not None
    captions = [e.text for e in page.iter() if e.get("data-text") and e.text and _CAPTION.match(e.text)]
    results = []
    for i, figure in enumerate(page.findall("figure"), 1):
        fid = f"fig-{n}-{i}"
        if requested and requested != fid:
            continue
        box = pdf_rect(figure.attrib["data-box"], width, height)
        if not box:
            continue
        source: FigureSource = "page" if whole else "vector" if figure.get("data-vector") else "raster"
        regions: list[KbPageRegion] = []
        chart = figure.get("data-chart")
        data = KbChartData.model_validate_json(chart) if chart else None
        if data and figure.get("data-overlay") != OVERLAY_VERSION:
            # Older cards retain the values, but not the source paths for a fresh overlay.
            data.check.passed = False
            data.check.marks = 0
            data.check.max_offset = 0
        if whole or (source == "raster" and requested and not data):
            regions, readout = _inspect_image(card, n, box, whole=whole, read=requested is not None)
            if requested:
                data = readout
        results.append(
            KbFigure(
                id=fid,
                page=n,
                rect=box,
                caption=captions[i - 1] if i <= len(captions) else None,
                source=source,
                regions=regions,
                data=data,
            )
        )
    return results


def list_figures(sources: SourceService, material_id: str) -> KbFigures:
    record = sources.kb.material_repo.get(material_id)
    if not record:
        raise NotFound("Material not found.")
    if not is_stored_card(record):
        return KbFigures(figures=[])
    with open_card(sources.kb, record) as card:
        return KbFigures(figures=[f for n in range(1, card.pages + 1) for f in _on_page(card, n)])


def read_figure(sources: SourceService, material_id: str, figure_id: str) -> KbFigure:
    record = sources.kb.material_repo.get(material_id)
    match = re.fullmatch(r"fig-([1-9]\d{0,7})-([1-9]\d{0,3})", figure_id)
    if record and is_stored_card(record) and match:
        with open_card(sources.kb, record) as card:
            if found := _on_page(card, int(match[1]), figure_id):
                return found[0]
    raise NotFound("Figure not found.")
