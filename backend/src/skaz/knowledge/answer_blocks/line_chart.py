"""A line per checked series, in the supplied order along a shared axis."""
from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, model_validator

from . import md
from .base import BlockError, BlockIn, BlockSpec, ItemIn, Items, KbBlockItem, clean, envelope
from .chart import number

MAX_POINTS = 24
MAX_SERIES = 3
Point = Annotated[float, Field(strict=True, allow_inf_nan=False)]
AxisLabel = Annotated[str, Field(min_length=1, max_length=80)]


class LineSeriesIn(ItemIn):
    label: str = Field(min_length=1, max_length=80, description="What the line measures.")
    values: list[Point] = Field(min_length=2, max_length=MAX_POINTS,
                                description="One finite number per x label, in the same order.")


class LineChartEnvelope(BlockIn):
    type: Literal["line_chart"]
    unit: str | None = Field(default=None, min_length=1, max_length=16,
                             description="Unit shared by all the lines, such as % or ms.")
    x: list[AxisLabel] = Field(min_length=2, max_length=MAX_POINTS,
                               description="Ordered labels along the horizontal axis.")
    series: list[Any] = Field(min_length=1, max_length=MAX_SERIES)


class LineChartIn(LineChartEnvelope):
    series: list[LineSeriesIn] = Field(min_length=1, max_length=MAX_SERIES,
                                       description="One to three lines, each with its own sources.")

    @model_validator(mode="after")
    def _aligned(self) -> LineChartIn:
        if any(len(line.values) != len(self.x) for line in self.series):
            raise ValueError("Every series needs one value per x label.")
        return self


class KbLineSeries(KbBlockItem):
    label: str
    values: list[float]


class KbLineChartBlock(BaseModel):
    kind: Literal["line_chart"]
    title: str | None
    unit: str | None
    x: list[str]
    series: list[KbLineSeries]


def build(data: dict[str, Any], items: Items) -> KbLineChartBlock:
    block = envelope(LineChartEnvelope, data)
    labels = [clean(label) for label in block.x]
    if not all(labels):
        raise BlockError("Invalid block data: x: every point needs a label.")
    series: list[KbLineSeries] = []
    for n, raw in enumerate(block.series, start=1):
        # Reject a misaligned line before resolving its references. Never shift later points.
        values = raw.get("values") if isinstance(raw, dict) else None
        if not isinstance(values, list) or len(values) != len(labels):
            items.hide()
            continue
        checked = items.item(LineSeriesIn, raw, f"s{n}")
        if checked:
            ids, line = checked
            series.append(KbLineSeries(**ids.out(), label=line.label, values=line.values))
    unit = (clean(block.unit) or None) if block.unit else None
    return KbLineChartBlock(kind="line_chart", title=block.title, unit=unit, x=labels, series=series)


def markdown(block: KbLineChartBlock, refs: md.Refs) -> list[str]:
    """A row per series so the references stay with their line even in a wiki export."""
    sources = refs.cells and any(refs.of(line) for line in block.series)
    header = [md.cell(block.unit or ""), *(md.cell(label) for label in block.x)]
    if sources:
        header.append("Source")
    rows = []
    for line in block.series:
        cells = [md.cell(line.label), *(number(value) for value in line.values)]
        if sources:
            cells.append(md.cell(refs.of(line).strip()))
        rows.append(md.row(cells, "" if refs.cells else refs.of(line)))
    return [*md.title(block.title), *md.table(header, rows)]


SPEC = BlockSpec(
    name="line_chart",
    when="how a quantity changes over time, with one to three lines and up to 24 points",
    schema=LineChartIn,
    example={
        "type": "line_chart",
        "title": "Кривая забывания, сбережение в процентах",
        "unit": "%",
        "x": ["сразу", "20 мин", "1 ч", "9 ч", "1 день", "2 дня", "6 дней", "31 день"],
        "series": [{"label": "Эббингауз, 1885", "values": [100, 58.2, 44.2, 35.8, 33.7, 27.8, 25.4, 21.1],
                    "cite": "m:mat-doc:1"}],
    },
    build=build,
    markdown=markdown,
)
