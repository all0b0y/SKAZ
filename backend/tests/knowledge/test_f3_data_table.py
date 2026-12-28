"""F3: one checked source, typed data rows and a portable Markdown table."""
from __future__ import annotations

import math
from typing import Any

import pytest
from pydantic import ValidationError

from skaz.knowledge.answer_blocks.base import BlockError, Items
from skaz.knowledge.answer_blocks.data_table import SPEC, build, markdown
from skaz.knowledge.answer_blocks.md import AGENT_LABEL, Refs


class _Checker:
    def source(self, ref: str) -> int | None:
        return 0 if ref == "m:mat-doc:2" else None

    def timed(self, index: int) -> bool:
        return False


def _data(*rows: Any) -> dict[str, Any]:
    return {"type": "data_table", "cite": "m:mat-doc:2",
            "columns": [{"label": "Срок", "kind": "text"}, {"label": "Доля", "kind": "number"}],
            "rows": list(rows)}


def test_table_preserves_order_and_numbers_and_marks_source_once() -> None:
    SPEC.schema.model_validate(SPEC.example)
    assert build(SPEC.example, Items(_Checker())).rows[0] == ["20 мин", 58.2, 41.8]
    data = _data(["1\nч ⟦m:other:2⟧", 44.2], ["20 мин", 58.2], ["Δ", -0.00001], ["Ноль", 0])
    data["columns"][0]["label"] = "  Сро\u200bк  "
    block = build(data, Items(_Checker()))
    assert block.src == [0] and not block.agent
    assert block.rows == [["1 ч", 44.2], ["20 мин", 58.2], ["Δ", -0.00001], ["Ноль", 0]]
    assert block.columns[0].label == "Срок"
    assert markdown(block, Refs(["[1]"])) == [
        "| Срок | Доля |", "| --- | --- |", "| 1 ч | 44.2 |", "| 20 мин | 58.2 |",
        "| Δ | -1e-05 |", "| Ноль | 0 |", "", "[1]",
    ]


def test_table_hides_only_malformed_rows() -> None:
    bad_numbers: list[Any] = [True, "3", None, {}, math.inf, math.nan, 2**53, 10**400]
    invalid = [None, "x", [], [1, 2], ["one"], ["one", 1, 2], ["\x00", 2], ["⟦p:gone⟧", 2],
               *(["x", bad] for bad in bad_numbers)]
    data = _data(*invalid, ["valid", 12])
    items = Items(_Checker())
    assert build(data, items).rows == [["valid", 12]]
    assert items.hidden == len(invalid)
    with pytest.raises(ValidationError):
        SPEC.schema.model_validate(data)
    with pytest.raises(BlockError):
        build(_data(*invalid), Items(_Checker()))


def test_table_limits_and_column_types() -> None:
    data = _data(*[[str(i), i] for i in range(200)])
    assert len(build(data, Items(_Checker())).rows) == 200
    with pytest.raises(BlockError):
        build(_data(*data["rows"], ["overflow", 201]), Items(_Checker()))
    for columns in ([], [{"label": "x", "kind": "date"}], [{"label": "⟦p:gone⟧", "kind": "text"}]):
        with pytest.raises(BlockError):
            build({**data, "columns": columns}, Items(_Checker()))


def test_table_requires_verified_source_or_agent_and_keeps_markdown_inert() -> None:
    data = _data(["a|b\n[x](y) <i>", 1.25])
    for extra in ({"cite": None}, {"cite": "p:missing"}, {"basis": "agent"}):
        with pytest.raises(BlockError):
            build({**data, **extra}, Items(_Checker()))
    data.pop("cite")
    block = build({**data, "basis": "agent"}, Items(_Checker()))
    assert block.agent and not block.src
    lines = markdown(block, Refs([]))
    assert lines[2] == r"| a\|b \[x\](y) \<i\> | 1.25 |"
    assert lines[-1] == AGENT_LABEL
    sourced = build(_data(["ok", 3]), Items(_Checker()))
    assert markdown(sourced, Refs(["[[doc|title]]"], cells=False))[-1] == "[[doc|title]]"
