"""Recover only structures independently supported by the drawing and its guarded text."""

from __future__ import annotations

import itertools
import math
import re
from collections import defaultdict
from collections.abc import Sequence
from typing import Literal

from pydantic import BaseModel

from .drawing import (
    Box,
    KbAxis,
    KbChartCheck,
    KbChartData,
    KbChartPoint,
    KbSeries,
    KbTick,
    Label,
    Stroke,
    _number,
)


class Cell(BaseModel):
    row: int
    column: int
    heading: str
    unit: str | None
    text: str
    box: Box


class Structure(BaseModel):
    kind: Literal["table", "chart", "picture"]
    box: Box
    chart: KbChartData | None = None
    cells: tuple[Cell, ...] = ()
    diagram_candidate: bool = False
    # Membership is exact. A chart may contain axis ticks and a legend as well.
    labels: tuple[Label, ...] = ()
    rows: tuple[Label, ...] = ()


def envelope(boxes: Sequence[Box]) -> Box:
    return (
        min(b[0] for b in boxes),
        min(b[1] for b in boxes),
        max(b[2] for b in boxes),
        max(b[3] for b in boxes),
    )


def inside(inner: Box, outer: Box) -> bool:
    return (
        outer[0] <= (inner[0] + inner[2]) / 2 <= outer[2]
        and outer[1] <= (inner[1] + inner[3]) / 2 <= outer[3]
    )


def _segments(rectangles: list[Box], labels: Sequence[Label]) -> list[Structure]:
    """Separate aligned bars from cells. Confirm the same y-scale for every printed value."""
    groups: dict[tuple[int, int], list[Box]] = defaultdict(list)
    for box in rectangles:
        groups[round(box[3]), round(box[2] - box[0])].append(box)
    found: list[Structure] = []
    for bars in groups.values():
        if not 2 <= len(bars) <= 200:
            continue
        bars.sort()
        if any(a[2] >= b[0] for a, b in itertools.pairwise(bars)):
            continue
        if max(b[1] for b in bars) - min(b[1] for b in bars) < 3:
            continue
        pairs: list[tuple[Label, Label, float]] = []
        for left, t, r, b in bars:
            above, below = [], []
            for box, value in labels:
                cx = (box[0] + box[2]) / 2
                if not left <= cx <= r or len(value) > 90:
                    continue
                number = _number(value)
                if -1 <= t - box[3] <= max(10, 2.5 * (box[3] - box[1])) and number is not None:
                    above.append(((box, value), number))
                if -1 <= box[1] - b <= max(12, 2.5 * (box[3] - box[1])):
                    below.append((box, value))
            if len(above) != 1 or len(below) != 1:
                break
            pairs.append((below[0], above[0][0], above[0][1]))
        if len(pairs) != len(bars) or len({a[1] for a, _, _ in pairs}) != len(pairs):
            continue
        if max(a[0][1] for a, _, _ in pairs) - min(a[0][1] for a, _, _ in pairs) > 3:
            continue
        members = tuple(item for a, v, _ in pairs for item in (a, v))
        bounds = envelope([*bars, *(box for box, _ in members)])
        highest = max(pairs, key=lambda p: p[2])[2]
        bar_height = max(b[3] - b[1] for b in bars)
        scale = bar_height / highest if highest > 0 else 0
        error = max(abs((b[3] - b[1]) - v * scale) for b, (_, _, v) in zip(bars, pairs, strict=True))
        if not scale or error > 0.5 or len({v[1].endswith("%") for _, v, _ in pairs}) != 1:
            # Keep the words separate rather than presenting incidental PDF order as a pair.
            found.append(Structure(kind="chart", box=bounds, labels=members, rows=members))
            continue
        rows = tuple((envelope([a[0], v[0]]), a[1] + " " + v[1]) for a, v, _ in pairs)
        ticks = [KbTick(value=a[1], label=a[1]) for a, _, _ in pairs]
        points = [
            KbChartPoint(x=a[1], y=y, how="printed", error=None, label_box=a[0], value_box=v[0])
            for a, v, y in pairs
        ]
        chart = KbChartData(
            chart="bar",
            x=KbAxis(scale="category", label=None, min=None, max=None, ticks=ticks),
            y=KbAxis(
                scale="linear",
                label="%" if pairs[0][1][1].endswith("%") else None,
                min=0,
                max=highest,
                ticks=[KbTick(value=0, label="0"), KbTick(value=highest, label=str(highest))],
            ),
            series=[KbSeries(name="Series 1", points=points)],
            check=KbChartCheck(passed=True, unit="pt", marks=len(bars), max_offset=error),
        )
        found.append(Structure(kind="chart", box=bounds, chart=chart, labels=members, rows=rows))
    return found


def _tables(rectangles: list[Box], labels: Sequence[Label]) -> list[Structure]:
    lines: dict[tuple[int, int], list[Box]] = defaultdict(list)
    for box in rectangles:
        lines[round(box[1]), round(box[3])].append(box)
    grids: dict[tuple[tuple[int, int], ...], list[list[Box]]] = defaultdict(list)
    for line in lines.values():
        line.sort()
        if not 2 <= len(line) <= 64:
            continue
        if any(not -0.5 <= b[0] - a[2] <= 6 for a, b in itertools.pairwise(line)):
            continue
        grids[tuple((round(b[0]), round(b[2])) for b in line)].append(line)
    found = []
    for grid in grids.values():
        if len(grid) < 2:
            continue
        grid.sort(key=lambda row: row[0][1])
        if any(not -0.5 <= b[0][1] - a[0][3] <= 6 for a, b in itertools.pairwise(grid)):
            continue
        members = []
        cells: list[Cell] = []
        rows = []
        for i, row in enumerate(grid):
            values = []
            for j, box in enumerate(row):
                content = sorted(item for item in labels if inside(item[0], box))
                members.extend(content)
                text = " ".join(t for _, t in content)
                heading = cells[j].text if i else text
                unit = re.search(r"[$€£₽¥%]|\b(?:USD|EUR|RUB|руб\.?|кг|мл|км)\b", heading)
                cells.append(
                    Cell(row=i, column=j, box=box, text=text, heading=heading, unit=unit[0] if unit else None)
                )
                values.append(text)
            rows.append((envelope(row), " ".join(values)))
        if all(c.text for c in cells) and any(any(ch.isalpha() for ch in c.text) for c in cells):
            found.append(
                Structure(
                    kind="table",
                    box=envelope([c.box for c in cells]),
                    labels=tuple(members),
                    rows=tuple(rows),
                    cells=tuple(cells),
                )
            )
    return found


def _connections(
    rectangles: list[Box], strokes: Sequence[Stroke], labels: Sequence[Label]
) -> list[Structure]:
    nodes: list[Box] = []
    # Gradient fills can generate nested rectangles. Only the outer node matters.
    for r in sorted(rectangles, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]), reverse=True):
        if not any(inside(r, existing) for existing in nodes) and any(inside(box, r) for box, _ in labels):
            nodes.append(r)
    if not 2 <= len(nodes) <= 100:
        return []
    components: list[set[Box]] = []
    for stroke in strokes:
        if not 2 <= len(stroke) <= 14:
            continue
        left, top, right, bottom = envelope([(x, y, x, y) for x, y in stroke])
        if max(right - left, bottom - top) < 8:
            continue
        # Identify each endpoint independently. Do not connect ambiguous overlaps,
        # or join disconnected diagrams on the same slide into one bounding box.
        cx, cy = (left + right) / 2, (top + bottom) / 2
        if right - left > bottom - top:
            starts = [n for n in nodes if abs(n[2] - left) <= 5 and n[1] < cy < n[3]]
            ends = [n for n in nodes if abs(n[0] - right) <= 5 and n[1] < cy < n[3]]
        else:
            starts = [n for n in nodes if abs(n[3] - top) <= 5 and n[0] < cx < n[2]]
            ends = [n for n in nodes if abs(n[1] - bottom) <= 5 and n[0] < cx < n[2]]
        if len(starts) == len(ends) == 1 and starts != ends:
            edge = {starts[0], ends[0]}
            for group in components.copy():
                if group & edge:
                    edge.update(group)
                    components.remove(group)
            components.append(edge)
    return [
        Structure(kind="picture", box=envelope(list(component)), diagram_candidate=True)
        for component in components
    ]


def detect(
    strokes: Sequence[Stroke], labels: Sequence[Label], width: float, height: float
) -> list[Structure]:
    if not labels or not 2 <= len(strokes) <= 600 or len(labels) > 2500:
        return []
    rectangles = []
    for stroke in strokes:
        if len(stroke) != 5 or stroke[0] != stroke[-1]:
            continue
        xs = {round(x, 2) for x, _ in stroke}
        ys = {round(y, 2) for _, y in stroke}
        if len(xs) != 2 or len(ys) != 2:
            continue
        w, h = max(xs) - min(xs), max(ys) - min(ys)
        if w >= 6 and h >= 6 and not (w > width * 0.9 and h > height * 0.9) and math.isfinite(w + h):
            rectangles.append((min(xs), min(ys), max(xs), max(ys)))
    tables = _tables(rectangles, labels)
    others = [b for b in rectangles if not any(inside(b, t.box) for t in tables)]
    charts = _segments(others, labels)
    nodes = [b for b in others if not any(inside(b, c.box) for c in charts)]
    return tables + charts + _connections(nodes, strokes, labels)
