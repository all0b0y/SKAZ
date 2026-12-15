"""F1/F2 use the same checked sources, hidden items and Markdown as the other answer blocks."""
from __future__ import annotations

import math
from typing import Any

import pytest
from pydantic import ValidationError

from skaz.knowledge.answer_blocks import formula, line_chart
from skaz.knowledge.answer_blocks.base import BlockError, Items
from skaz.knowledge.answer_blocks.md import Refs
from tests.knowledge.test_p1_answer_blocks import FakeChecker

DOC = "m:mat-doc:1"


def test_examples_draw_with_checked_sources() -> None:
    for spec in (line_chart.SPEC, formula.SPEC):
        spec.schema.model_validate(spec.example)
        items = Items(FakeChecker())
        shown = spec.build(spec.example, items)
        assert shown.model_dump()["kind"] == spec.name and items.hidden == 0
        assert items.shown > 0 and 4 <= len(spec.when.split()) <= 22
        assert "[1]" in "\n".join(spec.markdown(shown, Refs(["[1]"])))


@pytest.mark.parametrize("values", [[0], [0, 1, 2], [1, math.inf], [math.nan, 2], ["1", 2], [True, 2]])
def test_invalid_line_is_hidden_as_a_unit_and_does_not_consume_a_reference(values: list[Any]) -> None:
    checker = FakeChecker()
    items = Items(checker)
    data = {"type": "line_chart", "x": [" A\u200b ", "B|C"], "unit": " ms\u200b ",
            "series": [{"label": "Mismatch", "values": values, "cite": "m:mat-doc:2"},
                       {"label": "Kept ⟦m:mat-doc:1⟧", "values": [-3, 2.5]},
                       {"label": "No source", "values": [0, 1], "cite": "p:missing"}]}
    with pytest.raises(ValidationError):
        line_chart.SPEC.schema.model_validate(data)
    block = line_chart.build(data, items)
    assert checker.sources == [DOC] and (items.hidden, items.shown) == (2, 1)
    assert block.unit == "ms" and block.x == ["A", "B|C"]
    assert [(s.label, s.values, s.src) for s in block.series] == [("Kept", [-3, 2.5], [0])]
    result = line_chart.markdown(block, Refs(["[source|page]"], cells=False))
    assert "B\\|C" in result[0] and result[-1].endswith("| [source|page]")
    assert "| -3 | 2.5 |" in result[-1]


def test_line_chart_axis_and_series_limits_are_envelope_errors() -> None:
    data: dict[str, Any] = {
        "type": "line_chart", "x": [str(n) for n in range(24)],
        "series": [{"label": str(n), "values": list(range(24)), "basis": "agent"} for n in range(3)],
    }
    assert len(line_chart.build(data, Items(FakeChecker())).series) == 3
    bad: dict[str, Any]
    for bad in ({"x": [*data["x"], "25"]}, {"series": data["series"] * 2}, {"x": ["one", "⟦ref⟧"]},
                {"x": []}, {"series": []}, {"unknown": True}):
        with pytest.raises(BlockError):
            line_chart.build({**data, **bad}, Items(FakeChecker()))


def test_formula_cleans_tex_and_symbols_and_will_not_trust_source_indexes() -> None:
    items = Items(FakeChecker())
    block = formula.build({
        "type": "formula", "tex": " I_n = I_{n-1} \\cdot EF ⟦ref⟧", "symbols": [
            {"id": "s", "symbol": " I_n ", "text": "new interval", "basis": "agent"},
            {"symbol": "hidden", "text": "made up", "src": [0]},
            {"symbol": "missing", "text": "no source", "cite": "p:missing"},
            {"symbol": "blank", "text": "\u200b", "cite": DOC},
            {"id": "s", "symbol": "EF", "text": "factor ⟦m:mat-doc:1⟧"}],
    }, items)
    assert block.tex == r"I_n = I_{n-1} \cdot EF"
    assert items.hidden == 3 and items.shown == 2
    assert [(s.id, s.symbol, s.src, s.agent) for s in block.symbols] == [
        ("s", "I_n", [], True), ("s-2", "EF", [0], False)]
    output = "\n".join(formula.markdown(block, Refs(["[1]"])))
    assert block.tex in output and "factor [1]" in output and "made up" not in output


def test_formula_requires_a_nonempty_equation_and_a_bounded_symbol_list() -> None:
    bad: dict[str, Any]
    for bad in ({"tex": "⟦ref⟧"}, {"tex": "x" * 10_000}, {"symbols": []}, {"symbols": [{}] * 100}):
        with pytest.raises(BlockError):
            formula.build({**formula.SPEC.example, **bad}, Items(FakeChecker()))
