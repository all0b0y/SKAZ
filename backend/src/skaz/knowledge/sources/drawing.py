"""Read chart strokes and fit the two axes in source coordinates."""

from __future__ import annotations

import ctypes
import math
import re
from collections.abc import Sequence
from dataclasses import dataclass
from itertools import pairwise
from typing import Any, Literal

import pypdfium2.raw as raw
from pydantic import BaseModel

Point = tuple[float, float]
Box = tuple[float, float, float, float]
Stroke = list[Point]
Label = tuple[Box, str]
Unit = Literal["pt", "px"]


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
    how: Literal["drawing", "printed", "measured"]
    error: float | None


class KbSeries(BaseModel):
    name: str
    points: list[KbChartPoint]


class KbChartCheck(BaseModel):
    passed: bool
    max_offset: float
    unit: Unit
    marks: int


class KbChartData(BaseModel):
    chart: Literal["line", "bar", "scatter"]
    x: KbAxis
    y: KbAxis
    series: list[KbSeries]
    check: KbChartCheck


def paths(obj: Any, height: float) -> list[Stroke]:
    """Preserve subpaths separately. Bézier controls are not data points."""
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


def _series(strokes: Sequence[Stroke], x: Fit, y: Fit) -> tuple[str, list[Stroke]]:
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
                lines.append(stroke)
    if lines:
        return "line", lines
    if len(bars) >= 2:
        return "bar", [sorted(bars)]
    return "scatter", [sorted(dots)] if len(dots) >= 2 else []


def read_chart(
    bounds: Box, labels: Sequence[Label], strokes: Sequence[Stroke], unit: Unit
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
    # Include every independent tick residual in the round-trip overlay, even when
    # the data happens to lie exactly at the centres of the fitted axes.
    offsets = [x.residual, y.residual]
    try:
        for i, group in enumerate(groups, 1):
            points = []
            for px, py in group:
                vx, vy = round(x.value(px), 8), round(y.value(py), 8)
                if chart == "bar":
                    # Category-sized steps (e.g. years) should read as their
                    # exact tick when the bar centre agrees within tolerance.
                    tick = min((float(t.value) for t in x.ticks), key=lambda v: abs(x.position(v) - px))
                    if abs(x.position(tick) - px) <= (0.5 if unit == "pt" else 2):
                        vx = tick
                error = None if unit == "pt" else abs(y.value(py + 2) - y.value(py))
                how = "drawing" if unit == "pt" else "measured"
                for (a, _b, c, d), label in labels:
                    if abs((a + c) / 2 - px) > 3 or not 0 < py - d < 12:
                        continue
                    number = _number(label)
                    if (
                        number is not None
                        and (not y.logarithmic or number > 0)
                        and abs(y.position(number) - py) <= 2
                    ):
                        vy, how, error = number, "printed", None
                        break
                offsets.append(math.hypot(x.position(vx) - px, y.position(vy) - py))
                points.append(KbChartPoint(x=vx, y=vy, how=how, error=error))
            series.append(KbSeries(name=f"Series {i}", points=points))
        horizontal, vertical = x.axis(left, right), y.axis(bottom, top)
    except (OverflowError, ValueError):
        return None
    maximum = max(offsets)
    check = KbChartCheck(
        passed=maximum <= (0.5 if unit == "pt" else 2), max_offset=maximum, unit=unit, marks=len(offsets) - 2
    )
    return KbChartData(chart=chart, x=horizontal, y=vertical, series=series, check=check)
