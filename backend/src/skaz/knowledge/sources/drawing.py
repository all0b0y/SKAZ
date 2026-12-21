"""Read chart strokes and fit the two axes in source coordinates."""

from __future__ import annotations

import ctypes
import math
import re
from collections.abc import Sequence
from dataclasses import dataclass
from itertools import pairwise
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel

if TYPE_CHECKING:
    import numpy as np
    from numpy.typing import NDArray

Point = tuple[float, float]
Box = tuple[float, float, float, float]
Stroke = list[Point]
Label = tuple[Box, str]
Unit = Literal["pt", "px"]
Chart = Literal["line", "bar", "scatter"]
Origin = Literal["drawing", "printed", "measured"]
OVERLAY_VERSION = "2"


class KbTick(BaseModel):
    value: float | str
    label: str


class KbAxis(BaseModel):
    label: str | None
    scale: Literal["linear", "log", "category"]
    min: float | None
    max: float | None
    ticks: list[KbTick]


class KbChartPoint(BaseModel):
    x: float | str
    y: float
    how: Origin
    error: float | None
    label_box: Box | None = None
    value_box: Box | None = None


class KbSeries(BaseModel):
    name: str
    points: list[KbChartPoint]


class KbChartCheck(BaseModel):
    source_verified: bool = False
    passed: bool
    max_offset: float
    unit: Unit
    marks: int


class KbChartData(BaseModel):
    chart: Chart
    x: KbAxis
    y: KbAxis
    series: list[KbSeries]
    check: KbChartCheck


def paths(obj: Any, height: float) -> list[Stroke]:
    """Preserve subpaths separately. Bézier controls are not data points."""
    import pypdfium2.raw as raw  # type: ignore[import-untyped]

    size = raw.FPDFPath_CountSegments(obj)
    if not 0 < size <= 8192:
        return []
    matrix = obj.get_matrix()
    x, y = ctypes.c_float(), ctypes.c_float()
    strokes: list[Stroke] = []
    for i in range(size):
        segment = raw.FPDFPath_GetPathSegment(obj, i)
        kind = raw.FPDFPathSegment_GetType(segment)
        if kind not in (raw.FPDF_SEGMENT_LINETO, raw.FPDF_SEGMENT_MOVETO):
            return []
        if not raw.FPDFPathSegment_GetPoint(segment, ctypes.byref(x), ctypes.byref(y)):
            return []
        u, v = matrix.on_point(x.value, y.value)
        if not (math.isfinite(u) and math.isfinite(v)):
            return []
        if kind == raw.FPDF_SEGMENT_MOVETO or not strokes:
            strokes.append([])
        strokes[-1].append((u, height - v))
        if raw.FPDFPathSegment_GetClose(segment) and strokes[-1][0] != strokes[-1][-1]:
            strokes[-1].append(strokes[-1][0])
    return strokes


@dataclass
class Fit:
    """screen = intercept + slope * (value or log(value))."""

    slope: float
    intercept: float
    residual: float
    logarithmic: bool
    ticks: list[KbTick]
    low: float
    high: float

    def value(self, coordinate: float) -> float:
        v = (coordinate - self.intercept) / self.slope
        return math.exp(v) if self.logarithmic else v

    def position(self, value: float) -> float:
        return self.intercept + self.slope * (math.log(value) if self.logarithmic else value)

    def axis(self, begin: float, end: float) -> KbAxis:
        return KbAxis(
            label=None,
            scale="log" if self.logarithmic else "linear",
            min=self.value(begin),
            max=self.value(end),
            ticks=self.ticks,
        )


def _number(text: str) -> float | None:
    value = text.strip().replace("−", "-").replace(",", ".").rstrip("%")
    if not re.fullmatch(r"[+-]?\d{1,12}(?:\.\d{1,10})?", value):
        return None
    return float(value)


def _fit(values: list[tuple[float, float, str]], axis: int) -> Fit | None:
    if len(values) < 2 or len({v for _, v, _ in values}) != len(values):
        return None
    values.sort()
    if any((b[1] - a[1]) * (1 if axis == 0 else -1) <= 0 for a, b in pairwise(values)):
        return None
    best = None
    center = sum(p for p, _, _ in values) / len(values)
    for log in (False, True):
        if log and (len(values) < 3 or min(v for _, v, _ in values) <= 0):
            continue
        pairs = [(p, math.log(v) if log else v) for p, v, _ in values]
        mean = sum(v for _, v in pairs) / len(pairs)
        variance = sum((v - mean) ** 2 for _, v in pairs)
        if not variance:
            continue
        slope = sum((v - mean) * (p - center) for p, v in pairs) / variance
        intercept = center - slope * mean
        err = max(abs(p - (intercept + slope * v)) for p, v in pairs)
        if slope and (not best or err < best.residual):
            best = Fit(
                slope,
                intercept,
                err,
                log,
                [KbTick(value=v, label=t) for _, v, t in values],
                values[0][0],
                values[-1][0],
            )
    return best


def _ticks(labels: Sequence[Label], axis: int, strokes: Sequence[Stroke], tolerance: float) -> Fit | None:
    candidates = []
    for box, text in labels:
        if (value := _number(text)) is None:
            continue
        x, y, r, b = box
        candidates.append((b if axis == 0 else r, (x + r) / 2 if axis == 0 else (y + b) / 2, value, text))
    if not 2 <= len(candidates) <= 300:
        return None
    groups = []
    for edge, *_ in candidates:
        row = [(p, v, t) for ref, p, v, t in candidates if abs(ref - edge) <= tolerance]
        if len(row) >= 2:
            groups.append((len(row), edge if axis == 0 else -edge, row))
    if not groups:
        return None
    _, _, row = max(groups)
    # Tick marks are more precise than the position of the label's ink.
    marks = [
        s[0][axis]
        for s in strokes
        if len(s) == 2
        and abs(s[0][axis] - s[1][axis]) < 0.1
        and 1 <= abs(s[0][1 - axis] - s[1][1 - axis]) <= 12
    ]
    if marks:
        aligned = [(min(marks, key=lambda m: abs(m - p)), v, t) for p, v, t in row]
        if all(abs(old[0] - new[0]) < 5 for old, new in zip(row, aligned, strict=True)):
            row = aligned
    return _fit(row, axis)


def _series(strokes: Sequence[Stroke], x: Fit, y: Fit) -> tuple[Chart, list[Stroke]]:
    lines: list[Stroke] = []
    bars, dots = [], []
    for stroke in strokes:
        if len(stroke) < 2:
            continue
        left, right = min(p[0] for p in stroke), max(p[0] for p in stroke)
        top, bottom = min(p[1] for p in stroke), max(p[1] for p in stroke)
        if right - left < 0.01 or bottom - top < 0.01:
            continue
        if not (x.low - 3 <= (left + right) / 2 <= x.high + 3 and y.low - 3 <= top <= y.high + 3):
            continue
        if (
            len(stroke) in (4, 5)
            and len(set(stroke)) == 4
            and all(a in (left, right) and b in (top, bottom) for a, b in stroke)
        ):
            if abs(bottom - y.high) < 3:
                bars.append(((left + right) / 2, top))
            elif max(right - left, bottom - top) < 14:
                dots.append(((left + right) / 2, (top + bottom) / 2))
        elif all(a[0] < b[0] for a, b in pairwise(stroke)) and bottom <= y.high + 3:
            if lines and lines[-1][-1] == stroke[0]:
                lines[-1].extend(stroke[1:])
            else:
                lines.append(stroke.copy())  # Joining subpaths must leave the source intact for the overlay.
    if lines:
        return "line", lines
    if len(bars) >= 2:
        return "bar", [sorted(bars)]
    return "scatter", [sorted(dots)] if len(dots) >= 2 else []


def _project(value: float | str, axis: KbAxis, begin: float, end: float) -> float:
    """Place a value from the exported table exactly as the SVG reader does."""
    if axis.min is None or axis.max is None or axis.min >= axis.max:
        raise ValueError("Invalid chart limits")
    low, high, number = axis.min, axis.max, float(value)
    if axis.scale == "log":
        low, high, number = math.log(low), math.log(high), math.log(number)
    position = begin + (end - begin) * ((number - low) / (high - low))
    if not math.isfinite(position):
        raise ValueError("Invalid chart coordinate")
    return position


def _axis_segment(a: Point, b: Point, x: Fit, y: Fit) -> bool:
    """Ignore the frame, grid and axis ticks, including the common L-shaped axes."""
    for i, across, along in ((0, x, y), (1, y, x)):
        if abs(a[i] - b[i]) > 0.01:
            continue
        lo, hi = sorted((a[1 - i], b[1 - i]))
        if min(abs(a[i] - across.low), abs(a[i] - across.high)) <= 0.5:
            return True
        if not any(abs(across.position(float(tick.value)) - a[i]) <= 0.5 for tick in across.ticks):
            continue
        if lo <= along.low + 3 and hi >= along.high - 3:
            return True
        if hi - lo <= 12 and any(lo - 3 <= edge <= hi + 3 for edge in (along.low, along.high)):
            return True
    return False


def _vector_error(chart: Chart, redraw: list[Stroke], baseline: float, strokes: Sequence[Stroke],
                  x: Fit, y: Fit) -> float | None:
    """Account for every original path in the plot, independently of the series extractor."""
    marks: Stroke = []
    offset = 0.0
    segments = (segment for line in redraw for segment in pairwise(line))
    for path in strokes:
        if len(path) < 2:
            continue
        left, right = min(p[0] for p in path), max(p[0] for p in path)
        top, bottom = min(p[1] for p in path), max(p[1] for p in path)
        if len(path) <= 3 and all(_axis_segment(a, b, x, y) for a, b in pairwise(path)):
            continue
        if chart == "line":
            for a, b in pairwise(path):
                segment = next(segments, None)
                if segment is None:
                    return None
                offset = max(offset, math.dist(a, segment[0]), math.dist(b, segment[1]))
            continue
        # A bar or square marker must trace the perimeter. A bow tie has the same
        # extrema and vertices as a rectangle, but does not draw that rectangle.
        corners = {(a, b) for a in (left, right) for b in (top, bottom)}
        if len(corners) != 4 or set(path) != corners or any(
            a[0] != b[0] and a[1] != b[1] for a, b in pairwise([*path, path[0]])
        ):
            return None
        marks.append(((left + right) / 2, top if chart == "bar" else (top + bottom) / 2))
        if chart == "bar":
            offset = max(offset, abs(baseline - bottom))
    if chart == "line":
        return offset if next(segments, None) is None else None
    placed = sorted(p for group in redraw for p in group)
    if not marks or len(marks) != len(placed):
        return None
    return max(offset, max(math.dist(a, b) for a, b in zip(sorted(marks), placed, strict=True)))


def _raster_error(
    chart: Chart, redraw: list[Stroke], baseline: float, ink: NDArray[np.bool_]
) -> float | None:
    """Check the original ink in both directions, including marks lost during extraction.

    Use horizontal runs through the bars and dots. For a trace, every occupied column
    must contain a single run of ink centred on the interpolated polyline.
    """
    import numpy as np

    edges = np.diff(ink.T if chart == "line" else ink, axis=1, prepend=False, append=False)
    if np.count_nonzero(edges) > 500_000:  # bound the working set for dense or noisy scans
        return None
    rows, ends = np.nonzero(edges)
    rows = rows[::2]
    centres = (ends[::2] + ends[1::2] - 1) / 2
    if chart == "line":
        columns, heights = rows, centres
        expected = np.full(ink.shape[1], np.nan)
        for line in redraw:
            xs, ys = np.asarray(line).T
            if np.any(np.diff(xs) <= 0):
                return None
            start, stop = round(xs[0]), round(xs[-1]) + 1
            if start < 0 or stop > len(expected) or np.isfinite(expected[start:stop]).any():
                return None
            expected[start:stop] = np.interp(np.arange(start, stop), xs, ys)
        if not len(columns) or not np.array_equal(columns, np.flatnonzero(np.isfinite(expected))):
            return None
        return float(np.max(np.abs(heights - expected[columns])))

    placed = sorted(p for group in redraw for p in group)
    xs = np.array([p[0] for p in placed])
    nearest = np.searchsorted((xs[:-1] + xs[1:]) / 2, centres)
    # Stable sorting preserves the top-to-bottom order of each column of marks.
    order = np.argsort(nearest, kind="stable")
    runs = np.split(order, np.cumsum(np.bincount(nearest, minlength=len(placed)))[:-1])
    offset = 0.0
    for (cx, cy), run in zip(placed, runs, strict=True):
        if not len(run) or np.any(np.diff(rows[run]) != 1):
            return None  # missing, duplicated or disconnected ink
        top, bottom = rows[run[0]], rows[run[-1]]
        if chart == "bar":
            offset = max(offset, math.hypot(cx - centres[run[-1]], baseline - (bottom + 1)),
                         math.hypot(cx - centres[run[0]], cy - top))
        else:
            offset = max(offset, math.hypot(cx - np.mean(centres[run]), cy - (top + bottom) / 2))
        offset = max(offset, float(np.max(np.abs(centres[run] - cx))))
    return float(offset)


def read_chart(
    bounds: Box, labels: Sequence[Label], strokes: Sequence[Stroke], unit: Unit,
    *, ink: NDArray[np.bool_] | None = None,
) -> KbChartData | None:
    x = _ticks(labels, 0, strokes, 2 if unit == "pt" else 5)
    y = _ticks(labels, 1, strokes, 2 if unit == "pt" else 5)
    if not x or not y:
        return None
    chart, groups = _series(strokes, x, y)
    if not groups:
        return None
    left, top, right, bottom = bounds
    series = []
    threshold = 0.5 if unit == "pt" else 2
    maximum = max(x.residual, y.residual)
    try:
        horizontal, vertical = x.axis(left, right), y.axis(bottom, top)
        for i, group in enumerate(groups, 1):
            points = []
            for px, py in group:
                vx, vy = round(x.value(px), 8), round(y.value(py), 8)
                if chart == "bar":
                    # Category-sized steps (e.g. years) should read as their
                    # exact tick when the bar centre agrees within tolerance.
                    tick = min((float(t.value) for t in x.ticks), key=lambda v: abs(x.position(v) - px))
                    if abs(x.position(tick) - px) <= threshold:
                        vx = tick
                error = None if unit == "pt" else abs(y.value(py + 2) - y.value(py))
                how: Origin = "drawing" if unit == "pt" else "measured"
                for (a, b, c, d), label in labels:
                    if abs((a + c) / 2 - px) > 3:
                        continue
                    if not (0 <= py - d < 12 or (chart == "bar" and py <= b and d <= y.high)):
                        continue
                    number = _number(label)
                    if number is None:
                        continue
                    # Printed values are independent observations. Never discard a
                    # contradiction just because it is far from the measured value.
                    delta = abs(_project(number, vertical, bottom, top) - py)
                    maximum = max(maximum, delta)
                    if delta <= threshold:
                        vy, how, error = number, "printed", None
                points.append(KbChartPoint(x=vx, y=vy, how=how, error=error))
            series.append(KbSeries(name=f"Series {i}", points=points))
        redraw = [
            [(_project(p.x, horizontal, left, right), _project(p.y, vertical, bottom, top))
             for p in item.points] for item in series
        ]
        baseline = _project(vertical.ticks[-1].value, vertical, bottom, top)
        offset = (_raster_error(chart, redraw, baseline, ink) if ink is not None else
                  _vector_error(chart, redraw, baseline, strokes, x, y))
    except (OverflowError, ValueError):
        return None
    maximum = max(maximum, offset or 0.0)
    check = KbChartCheck(
        passed=offset is not None and maximum <= threshold, max_offset=maximum, unit=unit,
        marks=sum(map(len, redraw)) if offset is not None else 0,
    )
    return KbChartData(chart=chart, x=horizontal, y=vertical, series=series, check=check)
