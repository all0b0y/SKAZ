"""F3: sortable typed data from one shared source, in the order supplied."""
from __future__ import annotations

import re
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, Field, TypeAdapter, ValidationError, model_validator

from . import md
from .base import (
    BlockError,
    BlockIn,
    BlockSpec,
    ItemIn,
    Items,
    KbBlockItem,
    Strict,
    clean,
    envelope,
    required,
)

MAX_ROWS = 200
# Larger integers lose precision in the renderer and in its CSV export.
MAX_SAFE_INTEGER = 2**53 - 1


def _plain(value: str) -> str:
    value = clean(value)
    if not value or not value.isprintable():
        raise ValueError("Expected non-empty, printable text.")
    return value


class KbDataTableColumn(Strict):
    label: Annotated[str, Field(min_length=1, max_length=80), AfterValidator(_plain)]
    kind: Literal["text", "number"]


_Text = Annotated[str, Field(strict=True, min_length=1, max_length=300), AfterValidator(_plain)]
_Number = Annotated[float, Field(strict=True, ge=-MAX_SAFE_INTEGER, le=MAX_SAFE_INTEGER, allow_inf_nan=False)]
_Row = Annotated[list[_Text | _Number], Field(strict=True, min_length=1)]
_ROW = TypeAdapter(_Row)


def _fits(row: _Row, columns: list[KbDataTableColumn]) -> bool:
    return len(row) == len(columns) and all(
        isinstance(cell, str) == (column.kind == "text") for cell, column in zip(row, columns, strict=True)
    )


class DataTableEnvelope(BlockIn, ItemIn):
    type: Literal["data_table"]
    columns: list[KbDataTableColumn] = Field(min_length=1)
    rows: list[Any] = Field(min_length=1, max_length=MAX_ROWS)


class DataTableIn(DataTableEnvelope):
    rows: list[_Row] = Field(
        min_length=1, max_length=MAX_ROWS,
        description="One value per column, in order. Use JSON numbers for numbers. Cite the table once.",
    )

    @model_validator(mode="after")
    def _matches_columns(self) -> DataTableIn:
        if not all(_fits(row, self.columns) for row in self.rows):
            raise ValueError("Each row must match the number and types of the columns.")
        return self


class KbDataTableBlock(KbBlockItem):
    kind: Literal["data_table"]
    title: str | None
    columns: list[KbDataTableColumn]
    rows: list[_Row]


def build(data: dict[str, Any], items: Items) -> KbDataTableBlock:
    block = envelope(DataTableEnvelope, data)
    rows = []
    for raw in block.rows:
        try:
            row = _ROW.validate_python(raw)
        except ValidationError:
            items.hide()
            continue
        if not _fits(row, block.columns):
            items.hide()
            continue
        rows.append(row)
    if not rows:
        raise BlockError("The table needs a row matching the number and types of the columns.")
    source = block.model_dump(include={"id", "cite", "basis"})
    checked, _ = required(items.item(ItemIn, source, "table"), "The table")
    return KbDataTableBlock(**checked.out(), kind="data_table", title=block.title,
                            columns=block.columns, rows=rows)


def _literal(value: str) -> str:
    return re.sub(r"([\\`*_\[\]<>~])", r"\\\1", value)


def _cell(value: str | float) -> str:
    if isinstance(value, str):
        return md.cell(_literal(value))
    return str(int(value)) if value.is_integer() else str(value)


def markdown(block: KbDataTableBlock, refs: md.Refs) -> list[str]:
    header = [_cell(column.label) for column in block.columns]
    rows = [md.row([_cell(value) for value in row]) for row in block.rows]
    lines = [*md.title(_literal(block.title) if block.title else None), *md.table(header, rows)]
    if source := refs.of(block).strip():
        lines.extend(["", source])
    return lines


SPEC = BlockSpec(
    name="data_table",
    when="many rows of text and numbers to sort by column or download as CSV",
    schema=DataTableIn,
    example={
        "type": "data_table", "title": "Сбережение по срокам",
        "columns": [{"label": "Срок", "kind": "text"}, {"label": "Сбережение, %", "kind": "number"},
                    {"label": "Забыто, %", "kind": "number"}],
        "rows": [["20 мин", 58.2, 41.8], ["1 ч", 44.2, 55.8], ["9 ч", 35.8, 64.2],
                 ["1 день", 33.7, 66.3], ["2 дня", 27.8, 72.2], ["6 дней", 25.4, 74.6],
                 ["31 день", 21.1, 78.9]],
        "cite": "m:mat-doc:2",
    },
    build=build,
    markdown=markdown,
)
