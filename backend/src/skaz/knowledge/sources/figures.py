"""Look up figures on verified pages and read raster marks only on an explicit request."""

from __future__ import annotations

import hashlib
import io
import json
import re
from collections.abc import Sequence
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from PIL import Image, ImageFilter
from pydantic import BaseModel, Field, TypeAdapter, ValidationError

from ..errors import NotFound
from ..keyed_locks import KeyedThreadLocks
from . import diagram_evidence
from .card_window import CardWindow, is_stored_card, open_card
from .clips import KbClipRect
from .document_card import _CAPTION, _page_visual_asset, card_pages, render_card_section
from .drawing import OVERLAY_VERSION, KbChartData, Label, Stroke, read_chart
from .regions import pdf_rect, recognize, rect
from .service import SourceService
from .structures import Structure

RegionKind = Literal["chart", "table", "picture", "text"]
FigureSource = Literal["vector", "raster", "page"]
_REGION_KINDS: dict[int, RegionKind] = {1: "picture", 8: "table", 18: "chart"}
_VISUAL_KINDS: frozenset[RegionKind] = frozenset({"chart", "picture", "table"})
_KIND_PRIORITY: dict[RegionKind, int] = {"table": 3, "chart": 2, "picture": 1, "text": 0}
_TABLE_CAPTION = re.compile(r"^(?:table|таблица)\s*[\dIVX]+(?:\.\d+)*\s*(?:[:.\-—–|]|$)", re.I)
_FIGURE_CAPTION = re.compile(
    r"^(?:fig(?:ure)?\.?|рис(?:унок)?\.?)\s*[\dIVX]+(?:\.\d+)*\s*(?:[:.\-—–|]|$)", re.I
)


class KbFigureDiagram(BaseModel):
    mermaid: str | None
    agent: str
    model: str | None = None
    effort: str | None = None
    orientation: str = "0"
    edges_verified: bool = False
    variant: str = ""
    matched: int
    total: int
    reason: str | None

    @classmethod
    def unavailable(cls, reason: str, agent: str = "") -> KbFigureDiagram:
        return cls(mermaid=None, agent=agent, matched=0, total=0, reason=reason)

    @classmethod
    def checked(cls, mermaid: str, labels: int) -> KbFigureDiagram:
        return cls(mermaid=mermaid, agent="Codex", matched=labels, total=labels, reason=None)


class KbTableCell(BaseModel):
    row: int
    column: int
    heading: str
    unit: str | None
    text: str
    rect: KbClipRect


class KbPageRegion(BaseModel):
    cells: list[KbTableCell] = Field(default_factory=list)
    diagram_candidate: bool = False
    kind: RegionKind
    rect: KbClipRect
    label: str | None
    diagram: KbFigureDiagram | None = None
    diagrams: list[KbFigureDiagram] = Field(default_factory=list)


class KbFigure(BaseModel):
    diagram_candidate: bool = False
    id: str
    page: int
    rect: KbClipRect
    caption: str | None
    source: FigureSource
    regions: list[KbPageRegion]
    data: KbChartData | None
    diagram: KbFigureDiagram | None = None
    diagrams: list[KbFigureDiagram] = Field(default_factory=list)
    after_seg: int | None = None
    hidden_segs: list[int] = Field(default_factory=list)


class KbFigures(BaseModel):
    figures: list[KbFigure]


# Bump when the model, preprocessing or region interpretation changes.
_LAYOUT_VERSION = 3
_DIAGRAM_VERSION = 2
_FIGURE_ID = re.compile(r"fig-([1-9]\d{0,7})-([1-9]\d{0,3})")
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


def _intersection(a: KbClipRect, b: KbClipRect) -> float:
    dx = max(0.0, min(a.x + a.w, b.x + b.w) - max(a.x, b.x))
    dy = max(0.0, min(a.y + a.h, b.y + b.h) - max(a.y, b.y))
    return dx * dy


def _area(box: KbClipRect) -> float:
    return max(0.0, box.w * box.h)


def _iou(a: KbClipRect, b: KbClipRect) -> float:
    inter = _intersection(a, b)
    if inter <= 0.0:
        return 0.0
    union = _area(a) + _area(b) - inter
    return inter / union if union > 0.0 else 0.0


def _union_rect(a: KbClipRect, b: KbClipRect) -> KbClipRect:
    left = min(a.x, b.x)
    top = min(a.y, b.y)
    right = max(a.x + a.w, b.x + b.w)
    bottom = max(a.y + a.h, b.y + b.h)
    return KbClipRect(x=left, y=top, w=max(1e-6, right - left), h=max(1e-6, bottom - top))


def _dedupe_visual_scored(items: Sequence[tuple[float, KbPageRegion]]) -> list[KbPageRegion]:
    """Cross-class NMS and nested sub-panel suppression for detected visual regions."""
    ordered = sorted(
        items,
        key=lambda entry: (entry[0], _KIND_PRIORITY[entry[1].kind], _area(entry[1].rect)),
        reverse=True,
    )
    kept: list[tuple[float, KbPageRegion]] = []
    for score, region in ordered:
        merged = False
        for idx, (k_score, k_region) in enumerate(kept):
            inter = _intersection(region.rect, k_region.rect)
            if inter <= 0.0:
                continue
            r_area, k_area = _area(region.rect), _area(k_region.rect)
            min_area = min(r_area, k_area)
            iou = _iou(region.rect, k_region.rect)
            contained = min_area > 0.0 and (inter / min_area) >= 0.75
            if iou >= 0.45:
                if abs(score - k_score) <= 0.15:
                    kind = (
                        region.kind
                        if _KIND_PRIORITY[region.kind] > _KIND_PRIORITY[k_region.kind]
                        else k_region.kind
                    )
                else:
                    kind = k_region.kind if k_score >= score else region.kind
                kept[idx] = (
                    max(k_score, score),
                    KbPageRegion(
                        kind=kind, rect=_union_rect(k_region.rect, region.rect), label=k_region.label
                    ),
                )
                merged = True
                break
            if contained:
                outer = region if r_area > k_area else k_region
                inner = k_region if r_area > k_area else region
                kind = outer.kind
                outer_area = max(_area(outer.rect), 1e-9)
                if (
                    _KIND_PRIORITY[inner.kind] > _KIND_PRIORITY[outer.kind]
                    and (inter / outer_area) >= 0.75
                ):
                    kind = inner.kind
                kept[idx] = (
                    max(k_score, score),
                    KbPageRegion(kind=kind, rect=outer.rect, label=outer.label or inner.label),
                )
                merged = True
                break
        if not merged:
            kept.append((score, region))
    return sorted((region for _, region in kept), key=lambda hit: (hit.rect.y, hit.rect.x))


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
    text_hits: list[KbPageRegion] = []
    visual_hits: list[tuple[float, KbPageRegion]] = []
    for cls, score, x, y, r, b in boxes[: int(count.item())].tolist():
        area = rect(x / w, y / h, (r - x) / w, (b - y) / h)
        if score >= 0.3 and area:
            kind: RegionKind = _REGION_KINDS.get(int(cls), "text")
            region = KbPageRegion(kind=kind, rect=area, label=None)
            if kind in _VISUAL_KINDS:
                visual_hits.append((float(score), region))
            else:
                text_hits.append(region)
    return sorted([*text_hits, *_dedupe_visual_scored(visual_hits)], key=lambda hit: (hit.rect.y, hit.rect.x))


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


def scan_labels(page: Any, crop: KbClipRect) -> list[diagram_evidence.Label]:
    """Verified OCR words centred inside this crop, in original page coordinates."""
    labels = []
    for text, (x, y, w, h), score, *_ in json.loads(page.get("data-words", "[]")):
        if not score or score < .65 or not any(c.isalpha() for c in text):
            continue
        px, py = x + w / 2, y + h / 2
        if crop.x <= px <= crop.x+crop.w and crop.y <= py <= crop.y+crop.h:
            labels.append(diagram_evidence.Label(text, px, py))
    return labels


def _raster_connections(page: Any, picture: Image.Image, regions: list[KbPageRegion]) -> None:
    if not page.get("data-words"):
        return
    w, h = picture.size
    for region in regions:
        if region.kind != "picture":
            continue
        box = region.rect
        labels = scan_labels(page, box)
        if not 2 <= len(labels) <= 48:
            continue
        with picture.crop((box.x*w, box.y*h, (box.x+box.w)*w, (box.y+box.h)*h)) as crop:
            png = io.BytesIO()
            crop.save(png, "PNG")
            links = diagram_evidence.directed_links(png.getvalue(), box, labels)
        region.diagram_candidate = bool(links)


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
                _raster_connections(section, picture, regions)
                _remember_regions(card, n, regions)
            if not read:
                return regions, None
            w, h = picture.size
            with picture.crop((box.x * w, box.y * h, (box.x + box.w) * w, (box.y + box.h) * h)) as crop:
                return regions, _raster_data(crop, n)


def _pad_visual_rect(
    box: KbClipRect,
    *,
    top: float = 0.010,
    side: float = 0.01,
    bottom: float = 0.006,
    text_boxes: Sequence[KbClipRect] = (),
) -> KbClipRect:
    """Pad cropped visual bounds slightly without swallowing adjacent text lines."""
    left = max(0.0, box.x - side)
    upper = max(0.0, box.y - top)
    right = min(1.0, box.x + box.w + side)
    lower = min(1.0, box.y + box.h + bottom)
    for tb in text_boxes:
        if min(tb.x + tb.w, right) <= max(tb.x, left):
            continue
        if tb.y + tb.h <= box.y + 0.004:
            upper = max(upper, tb.y + tb.h + 0.004)
        elif tb.y >= box.y + box.h - 0.004:
            lower = min(lower, tb.y - 0.004)
    upper = min(upper, box.y)
    lower = max(lower, box.y + box.h)
    return KbClipRect(x=left, y=upper, w=max(1e-6, right - left), h=max(1e-6, lower - upper))


def _norm_key(text: str) -> str:
    return " ".join(text.casefold().split())


def _align_fragments(
    page: Any, width: float, height: float, page_fragments: Sequence[Any]
) -> list[tuple[KbClipRect, Any]]:
    """Map HTML elements with data-box back to persisted fragments in reading order."""
    positioned: list[tuple[KbClipRect, Any]] = []
    frag_idx = 0
    for el in page.iter():
        if not el.get("data-text") or not el.text or not el.get("data-box") or el.get("data-flow"):
            continue
        el_box = pdf_rect(el.attrib["data-box"], width, height)
        if not el_box:
            continue
        el_key = _norm_key(el.text)
        for j in range(frag_idx, len(page_fragments)):
            fk = _norm_key(page_fragments[j].text)
            if el_key and (el_key == fk or el_key in fk or fk in el_key):
                positioned.append((el_box, page_fragments[j]))
                frag_idx = j + 1
                break
    return positioned


def _collect_captions(
    page: Any,
    width: float,
    height: float,
    page_fragments: Sequence[Any],
    positioned: Sequence[tuple[KbClipRect, Any]],
) -> list[tuple[KbClipRect | None, str, Any | None]]:
    """Collect captions with normalized box and optional matched fragment."""
    captions: list[tuple[KbClipRect | None, str, Any | None]] = []
    for box, frag in positioned:
        if _CAPTION.match(frag.text):
            captions.append((box, frag.text, frag))
    if captions:
        return captions
    for el in page.iter():
        if not el.get("data-text") or not el.text or not _CAPTION.match(el.text):
            continue
        raw_box = el.get("data-box")
        el_box: KbClipRect | None = (
            pdf_rect(raw_box, width, height) if raw_box and not el.get("data-flow") else None
        )
        key = _norm_key(el.text)
        matched_frag = next(
            (f for f in page_fragments if key and (key in _norm_key(f.text) or _norm_key(f.text) in key)),
            None,
        )
        captions.append((el_box, el.text, matched_frag))
    if captions:
        return captions
    for frag in page_fragments:
        if _CAPTION.match(frag.text):
            captions.append((None, frag.text, frag))
    return captions


def _caption_compatible(text: str, kind: RegionKind | None) -> bool:
    if kind == "table":
        return _TABLE_CAPTION.match(text) is not None
    if kind in ("chart", "picture"):
        return _FIGURE_CAPTION.match(text) is not None
    return _CAPTION.match(text) is not None


def _match_caption(
    box: KbClipRect,
    kind: RegionKind | None,
    captions: Sequence[tuple[KbClipRect | None, str, Any | None]],
    used: set[int],
    n_visual: int,
) -> tuple[KbClipRect | None, str, Any | None] | None:
    compatible = [
        (idx, entry)
        for idx, entry in enumerate(captions)
        if idx not in used and _caption_compatible(entry[1], kind)
    ]
    if not compatible:
        return None
    boxed = [(idx, entry) for idx, entry in compatible if entry[0] is not None]
    if boxed:
        candidates: list[tuple[tuple[int, float], int, tuple[KbClipRect | None, str, Any | None]]] = []
        for idx, entry in boxed:
            cap_box = entry[0]
            assert cap_box is not None
            overlap_x = min(box.x + box.w, cap_box.x + cap_box.w) - max(box.x, cap_box.x)
            center_cap = cap_box.x + cap_box.w / 2
            h_ok = overlap_x > 0 or (box.x - 0.1 <= center_cap <= box.x + box.w + 0.1)
            if not h_ok:
                continue
            gap_below = cap_box.y - (box.y + box.h)
            gap_above = box.y - (cap_box.y + cap_box.h)
            if -0.03 <= gap_below <= 0.14:
                is_below = True
                gap = abs(gap_below)
            elif -0.03 <= gap_above <= 0.14:
                is_below = False
                gap = abs(gap_above)
            else:
                continue
            pref = 0 if (kind == "table" or is_below) else 1
            candidates.append(((pref, gap), idx, entry))
        if not candidates:
            return None
        _, chosen_idx, chosen = min(candidates, key=lambda item: item[0])
        used.add(chosen_idx)
        return chosen
    # No caption bounding boxes (e.g. OCR'd scan): pick closest compatible unused caption.
    if n_visual == 1 and len(compatible) == 1:
        used.add(compatible[0][0])
        return compatible[0][1]
    _, chosen_idx, chosen = min(
        ((0, idx, entry) for idx, entry in compatible),
        key=lambda item: item[1],
    )
    used.add(chosen_idx)
    return chosen


def _hidden_inside(
    rect: KbClipRect,
    positioned: Sequence[tuple[KbClipRect, Any]],
    cap_text: str | None,
    *,
    page_fragments: Sequence[Any] = (),
    kind: RegionKind | None = None,
) -> list[int]:
    hidden: list[int] = []
    seen: set[int] = set()
    for tb, frag in positioned:
        if frag.seg in seen or _CAPTION.match(frag.text) or (cap_text and frag.text == cap_text):
            continue
        tb_area = _area(tb)
        if tb_area > 0.0 and (_intersection(tb, rect) / tb_area) >= 0.55:
            hidden.append(int(frag.seg))
            seen.add(int(frag.seg))
    # On native PDFs where Form XObjects omit top-level text boxes (data-flow="1"),
    # short sandwiched label/tick fragments between positioned text above and below
    # a chart/picture belong inside that figure crop rather than body prose.
    if kind in ("chart", "picture") and len(positioned) >= 2 and page_fragments:
        pos_by_seg = {int(frag.seg): tb for tb, frag in positioned}
        above_segs = [seg for seg, tb in pos_by_seg.items() if (tb.y + tb.h / 2) < rect.y + 0.02]
        below_segs = [seg for seg, tb in pos_by_seg.items() if (tb.y + tb.h / 2) > rect.y + rect.h - 0.02]
        lo_seg = max(above_segs) if above_segs else -1
        hi_seg = min(below_segs) if below_segs else 10**9
        for frag in page_fragments:
            seg = int(frag.seg)
            if (
                seg in seen
                or seg in pos_by_seg
                or not (lo_seg < seg < hi_seg)
                or _CAPTION.match(frag.text)
                or (cap_text and frag.text == cap_text)
            ):
                continue
            text = frag.text.strip()
            if len(text) < 160 and len(text.split()) <= 20 and ". " not in text:
                hidden.append(seg)
                seen.add(seg)
    return hidden


def _place_figure(
    rect: KbClipRect,
    caption_match: tuple[KbClipRect | None, str, Any | None] | None,
    positioned: Sequence[tuple[KbClipRect, Any]],
    page_fragments: Sequence[Any],
    hidden_segs: Sequence[int],
) -> int | None:
    """Return the visible fragment `seg` after which this figure sits (0 = before first)."""
    if not page_fragments:
        return None
    hidden_set = set(hidden_segs)
    visible_frags = [f for f in page_fragments if f.seg not in hidden_set]
    if not visible_frags:
        return 0
    if caption_match is not None:
        cap_box, cap_text, cap_frag = caption_match
        cap_idx: int | None = None
        if cap_frag is not None and cap_frag.seg not in hidden_set:
            cap_idx = next((i for i, f in enumerate(visible_frags) if f.seg == cap_frag.seg), None)
        if cap_idx is None:
            cap_key = _norm_key(cap_text)
            for idx, frag in enumerate(visible_frags):
                fk = _norm_key(frag.text)
                if cap_key and (cap_key in fk or (len(fk) >= 12 and fk in cap_key)):
                    cap_idx = idx
                    break
        if cap_idx is not None:
            cap_above = cap_box is not None and (cap_box.y + cap_box.h / 2) < (rect.y + rect.h / 2)
            if cap_above:
                return int(visible_frags[cap_idx].seg)
            return 0 if cap_idx == 0 else int(visible_frags[cap_idx - 1].seg)
    visible_positioned = [(tb, f) for tb, f in positioned if f.seg not in hidden_set]
    if visible_positioned:
        before = [int(f.seg) for tb, f in visible_positioned if (tb.y + tb.h / 2) < rect.y + 0.02]
        return before[-1] if before else 0
    estimate = round(rect.y * len(visible_frags))
    if estimate <= 0:
        return 0
    return int(visible_frags[min(estimate, len(visible_frags)) - 1].seg)


_STRUCTURES = TypeAdapter(list[Structure])


def _structured_regions(
    page: Any, width: float, height: float,
) -> list[tuple[KbPageRegion, KbChartData | None]]:
    serialized = page.get("data-structures")
    if not serialized:
        return []
    try:
        items = _STRUCTURES.validate_json(serialized)
    except ValidationError:
        return []

    def normalized(box: tuple[float, float, float, float]) -> KbClipRect | None:
        x, y, r, b = box
        return rect(x / width, y / height, (r - x) / width, (b - y) / height)

    result = []
    for item in items:
        area = normalized(item.box)
        if not area:
            continue
        cells = [
            KbTableCell(row=c.row, column=c.column, heading=c.heading,
                        text=c.text, unit=c.unit, rect=location)
            for c in item.cells if (location := normalized(c.box))
        ]
        result.append((KbPageRegion(kind=item.kind, rect=area, label=None,
                                    diagram_candidate=item.diagram_candidate, cells=cells), item.chart))
    return result


def _on_page(
    card: CardWindow,
    n: int,
    requested: str | None = None,
    *,
    page_fragments: Sequence[Any] | None = None,
) -> list[KbFigure]:
    raw = card.part(f"p{n}")
    if not raw or b"<figure " not in raw:
        return []
    page = card_pages(raw)[0]
    if page.get("data-blocked") == "1":
        return []
    if page_fragments is None:
        page_fragments = [
            f for f in card.kb.material_repo.fragments(card.material_id) if f.page == n
        ]
    width, height = float(page.attrib["data-width"]), float(page.attrib["data-height"])
    whole = _page_visual_asset(page) is not None
    positioned = _align_fragments(page, width, height, page_fragments)
    text_boxes = [tb for tb, _ in positioned]
    captions = _collect_captions(page, width, height, page_fragments, positioned)
    used_captions: set[int] = set()
    has_text = bool(page_fragments) or any(
        e.get("data-text") and (e.text or "").strip() for e in page.iter()
    )
    structured = _structured_regions(page,width,height)
    if whole and has_text:
        full_box = KbClipRect(x=0.0, y=0.0, w=1.0, h=1.0)
        regions, _ = _inspect_image(card, n, full_box, whole=True, read=False)
        visual = [v for v, _ in structured]
        for region in _dedupe_visual_scored([(1.0, r) for r in regions if r.kind in _VISUAL_KINDS]):
            if not any(_intersection(region.rect,v.rect) > min(_area(v.rect),_area(region.rect))*0.50
                       for v,_ in structured):
                visual.append(region)
        visual.sort(key=lambda v: (v.rect.y, v.rect.x))
        if not visual:
            return []
        pending: list[tuple[
            str,
            KbClipRect,
            KbPageRegion,
            KbChartData | None,
            tuple[KbClipRect | None, str, Any | None] | None,
            list[int],
        ]] = []
        for idx, region in enumerate(visual, 1):
            fid = f"fig-{n}-{idx}"
            padded = _pad_visual_rect(region.rect, text_boxes=text_boxes)
            data = next((c for v,c in structured if v is region), None)
            if requested == fid and region.kind == "chart" and not data:
                _, data = _inspect_image(card, n, padded, whole=False, read=True)
            cap_match = _match_caption(region.rect, region.kind, captions, used_captions, len(visual))
            cap_text = cap_match[1] if cap_match is not None else None
            hidden = [] if any(v is region for v,_ in structured) else _hidden_inside(
                padded, positioned, cap_text, page_fragments=page_fragments, kind=region.kind
            )
            pending.append((fid, padded, region, data, cap_match, hidden))
        page_hidden = [s for item in pending for s in item[5]]
        return [
            KbFigure(
                id=fid,
                page=n,
                rect=padded,
                caption=cap_match[1] if cap_match is not None else None,
                source="raster",
                regions=[region],
                diagram_candidate=region.diagram_candidate,
                data=data,
                after_seg=_place_figure(padded, cap_match, positioned, page_fragments, page_hidden),
                hidden_segs=hidden,
            )
            for fid, padded, region, data, cap_match, hidden in pending
            if not requested or requested == fid
        ]
    raw_figures = page.findall("figure")
    pending_native: list[tuple[
        str,
        KbClipRect,
        FigureSource,
        list[KbPageRegion],
        KbChartData | None,
        tuple[KbClipRect | None, str, Any | None] | None,
        list[int],
    ]] = []
    for i, figure in enumerate(raw_figures, 1):
        fid = f"fig-{n}-{i}"
        box = pdf_rect(figure.attrib["data-box"], width, height)
        if not box:
            continue
        source: FigureSource = "page" if whole else "vector" if figure.get("data-vector") else "raster"
        regions = [v for v,_ in structured if _intersection(v.rect,box) >= _area(v.rect)*0.9]
        chart = figure.get("data-chart")
        data = KbChartData.model_validate_json(chart) if chart else None
        if data and figure.get("data-overlay") != OVERLAY_VERSION:
            # Older cards retain the values, but not the source paths for a fresh overlay.
            data.check.passed = False
            data.check.marks = 0
            data.check.max_offset = 0
        if whole or (source == "raster" and requested == fid and not data):
            regions, readout = _inspect_image(card, n, box, whole=whole, read=requested == fid)
            if requested == fid:
                data = readout
        cap_match = (
            None
            if source == "page"
            else _match_caption(box, None, captions, used_captions, len(raw_figures))
        )
        cap_text = cap_match[1] if cap_match is not None else None
        hidden = (
            []
            if source == "page" or source == "vector" or regions
            else _hidden_inside(box, positioned, cap_text, page_fragments=page_fragments)
        )
        pending_native.append((fid, box, source, regions, data, cap_match, hidden))
    page_hidden_native = [s for item in pending_native for s in item[6]]
    return [
        KbFigure(
            id=fid,
            page=n,
            rect=box,
            caption=cap_match[1] if cap_match is not None else None,
            source=source,
            regions=regions,
            diagram_candidate=len(regions)==1 and regions[0].diagram_candidate,
            data=data,
            after_seg=None
            if source == "page"
            else _place_figure(box, cap_match, positioned, page_fragments, page_hidden_native),
            hidden_segs=hidden,
        )
        for fid, box, source, regions, data, cap_match, hidden in pending_native
        if not requested or requested == fid
    ]


def diagram_revision(origin: dict[str, Any] | None, page: int) -> str:
    """The card digest binds the PNG. Also bind the extraction and this page's OCR evidence."""
    info = origin or {}
    identity = [info.get(key) for key in ("sha256", "extraction_version", "card_revision")]
    identity.append((info.get("ocr_refresh") or {}).get(str(page)))
    return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()


def diagram_checksum(card: CardWindow, figure_id: str, region: int, box: KbClipRect,
                     mermaid: str, labels: int, metadata: str = "") -> bytes:
    """Bind a checked result to the original crop, including the layout model's region ordering."""
    fields: tuple[str, ...] = (
        card.material_id, card.digest, figure_id, str(region), str(_LAYOUT_VERSION),
        box.model_dump_json(), str(labels), mermaid,
    )
    if metadata:
        fields = (*fields, metadata)
    return hashlib.sha256("\0".join(fields).encode()).digest()


def restore_diagrams(card: CardWindow, items: list[KbFigure]) -> None:
    """One lookup per document, with no rendering, OCR or model call on a cache hit."""
    targets: dict[tuple[str, int], KbPageRegion | KbFigure] = {}
    for figure in items:
        if figure.source != "page" and figure.data is None:
            figure.diagram = None
            figure.diagrams = []
            targets[figure.id, -1] = figure
        for index, region in enumerate(figure.regions):
            region.diagram = None
            region.diagrams = []
            if region.kind == "picture" and (figure.source == "page" or len(figure.regions) > 1):
                targets[figure.id, index] = region
    if not targets:
        return
    with card.kb.db.read() as db:
        rows = db.execute(
            "SELECT figure_id,region,checksum,mermaid,labels,variant,metadata,version FROM card_diagrams "
            "WHERE material_id=? AND digest=? AND version IN (1,?) ORDER BY variant",
            (card.material_id, card.digest, _DIAGRAM_VERSION),
        ).fetchall()
    if not rows:
        return
    record = card.kb.material_repo.get(card.material_id)
    if not record:
        return
    for fid, position, checksum, code, labels, variant, metadata, version in rows:
        target = targets.get((fid, position))
        if not target or not isinstance(code, str) or not isinstance(labels, int) or labels < 1:
            continue
        if version == 1:
            # Only show a legacy result when its old crop and checksum still match.
            parts = (card.material_id, card.digest, fid, str(position), "2",
                     target.rect.model_dump_json(), str(labels), code)
            if not variant and hashlib.sha256("\0".join(parts).encode()).digest() == checksum:
                target.diagram = KbFigureDiagram.checked(code, labels)
                target.diagrams.append(target.diagram)
            continue
        if diagram_checksum(card, fid, position, target.rect, code, labels, metadata) != checksum:
            continue
        try:
            details = json.loads(metadata)
            if not isinstance(details, dict) or not variant or details.get("variant") != variant:
                continue
            match = _FIGURE_ID.fullmatch(fid)
            if not match or details.pop("revision", None) != diagram_revision(record.origin, int(match[1])):
                continue
            target.diagram = KbFigureDiagram(
                mermaid=code, matched=labels, total=labels, reason=None, **details,
            )
        except (TypeError, ValueError):
            continue
        target.diagrams.append(target.diagram)


def list_figures(sources: SourceService, material_id: str) -> KbFigures:
    record = sources.kb.material_repo.get(material_id)
    if not record:
        raise NotFound("Material not found.")
    if not is_stored_card(record):
        return KbFigures(figures=[])
    by_page: dict[int, list[Any]] = {}
    for fragment in sources.kb.material_repo.fragments(material_id):
        if fragment.page is not None:
            by_page.setdefault(fragment.page, []).append(fragment)
    with open_card(sources.kb, record) as card:
        items = [
            f
            for n in range(1, card.pages + 1)
            for f in _on_page(card, n, page_fragments=by_page.get(n, ()))
        ]
        restore_diagrams(card, items)
        return KbFigures(figures=items)


def read_figure(sources: SourceService, material_id: str, figure_id: str) -> KbFigure:
    record = sources.kb.material_repo.get(material_id)
    match = _FIGURE_ID.fullmatch(figure_id)
    if record and is_stored_card(record) and match:
        page_number = int(match[1])
        page_fragments = [
            f for f in sources.kb.material_repo.fragments(material_id) if f.page == page_number
        ]
        with open_card(sources.kb, record) as card:
            if found := _on_page(card, page_number, figure_id, page_fragments=page_fragments):
                restore_diagrams(card, found)
                return found[0]
    raise NotFound("Figure not found.")


def read_chart_region(sources: SourceService, material_id: str, figure_id: str, region: int) -> KbFigure:
    match = _FIGURE_ID.fullmatch(figure_id)
    record = sources.kb.material_repo.get(material_id)
    if not match or record is None or not is_stored_card(record):
        raise NotFound("Figure not found.")
    number = int(match[1])
    with open_card(sources.kb, record) as card:
        item = next((f for f in _on_page(card, number) if f.id == figure_id), None)
        if not item or not 0 <= region < len(item.regions) or item.regions[region].kind != "chart":
            raise NotFound("Chart region not found.")
        selected = item.regions[region]
        data = item.data if len(item.regions) == 1 else None
        if not data:
            _, data = _inspect_image(card, number, selected.rect, whole=False, read=True)
        return item.model_copy(update={"data": data, "rect": selected.rect, "regions": [selected],
                                       "caption": selected.label or item.caption})
