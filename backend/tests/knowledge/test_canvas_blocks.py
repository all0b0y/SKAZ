# ruff: noqa: E501 (component lines read best whole)
"""The A2UI canvas: display-only components in a ``skaz-canvas`` fence, checked into one block."""
from __future__ import annotations

import json
from typing import Any

import pytest

from skaz.knowledge.answer_blocks import canvas
from skaz.knowledge.answer_blocks.base import BlockError
from skaz.knowledge.answer_blocks.md import Refs
from skaz.knowledge.answer_blocks.part import BlockPart
from skaz.knowledge.answer_blocks.registry import KINDS
from skaz.knowledge.answer_blocks.text import block_agent_text, block_markdown, block_plain
from skaz.knowledge.api.schemas_blocks import answer_block_part
from skaz.knowledge.chats import blocks as chat_blocks
from skaz.knowledge.chats.model import part_from_json, part_to_json
from skaz.knowledge.chats.parsing import CANVAS_FENCE_INFO, BlockData, BlockStart, StreamParser, TextOut


def _lines(*components: dict[str, Any]) -> str:
    return "\n".join(json.dumps({"updateComponents": {"components": [component]}}, ensure_ascii=False)
                     for component in components)


def _build(*components: dict[str, Any]) -> tuple[dict[str, Any], int]:
    block, hidden = canvas.build(_lines(*components))
    return block.model_dump(mode="json"), hidden


def _broken(payload: str) -> str:
    with pytest.raises(BlockError) as error:
        canvas.build(payload)
    return str(error.value)


def _ids(data: dict[str, Any]) -> list[str]:
    return [component["id"] for component in data["components"]]


def _answer() -> chat_blocks.AnswerBlocks:
    answer = chat_blocks.AnswerBlocks.__new__(chat_blocks.AnswerBlocks)
    answer.resolver, answer.web = None, None  # type: ignore[assignment]
    return answer


def _unused(*_args: Any) -> Any:
    raise AssertionError("a canvas has no item sources to look up")


ROOT = {"id": "root", "component": "Column", "children": ["t", "s"]}
TITLE = {"id": "t", "component": "Text", "variant": "title", "text": "Итоги"}
STAT = {"id": "s", "component": "Stat", "value": "4 ms", "label": "Raft write latency"}


def test_the_example_draws_every_component_in_reading_order() -> None:
    block, hidden = canvas.build(canvas.EXAMPLE)
    assert hidden == 0
    assert [c.id for c in block.components] == ["root", "head", "tabs", "chart", "table"]
    assert canvas.FENCE == CANVAS_FENCE_INFO == "skaz-canvas"
    assert canvas.KIND in KINDS
    assert set(canvas.catalog()["components"]) == {
        "Column", "Row", "Card", "Tabs", "Divider", "Text", "List",
        "Table", "Chart", "Stat", "Slider", "Choice", "Toggle", "Scene",
    }
    assert set(canvas.catalog()["functions"]) == {"calc", "format", "when"}


def test_the_parser_reports_a_canvas_fence_at_once_and_its_lines_when_it_closes() -> None:
    parser = StreamParser()
    out = parser.feed("Вот обзор:\n```skaz-canvas\n" + _lines(ROOT) + "\n")
    assert out == [TextOut("Вот обзор:\n"), BlockStart()]
    out = parser.feed("```\n⟦m:mat-rec:1⟧")
    assert out[0] == BlockData(_lines(ROOT) + "\n", canvas=True)
    parser = StreamParser()
    parser.feed("```skaz-canvas\n{\"updateComponents\"")
    assert parser.finish() == [BlockData('{"updateComponents"', "unfinished", canvas=True)]


def test_only_display_and_local_data_messages_are_accepted() -> None:
    for message in ({"deleteSurface": {"surfaceId": "s"}},
                    {"callFunction": {"name": "openUrl"}},
                    {"callRendererFunction": {"functionCallId": "1", "callFunction": {}}},
                    {"createSurface": {}, "updateComponents": {}}):
        assert "createSurface, updateDataModel and updateComponents" in _broken(json.dumps(message))
    assert "catalog" in _broken(json.dumps({"createSurface": {"surfaceId": "s", "catalogId": "basic"}}))
    assert "version" in _broken(json.dumps({"version": "0.9", "updateComponents": {"components": []}}))
    assert "Line 2" in _broken(_lines(ROOT) + "\n{not json")
    assert "forbidden path segment" in _broken(json.dumps({"updateDataModel": {"path": "/__proto__/x", "value": 1}}))


def test_a_full_a2ui_envelope_pretty_printed_or_listed_is_read_the_same() -> None:
    lines = [{"version": "1.0", "createSurface": {"surfaceId": "a", "catalogId": canvas.CATALOG_ID}},
             {"version": "1.0", "updateComponents": {"surfaceId": "a", "components": [ROOT, TITLE, STAT]}}]
    expected = canvas.build(_lines(ROOT, TITLE, STAT))[0]
    assert canvas.build(json.dumps(lines, indent=2))[0] == expected
    assert canvas.build("\n".join(json.dumps(line) for line in lines))[0] == expected


def test_actions_and_unsafe_calls_are_rejected_while_safe_local_bindings_work() -> None:
    data, hidden = _build(
        {"id": "root", "component": "Column", "children": ["t", "b", "bound", "safe_call", "bad_call"]}, TITLE,
        {"id": "b", "component": "Button", "child": "t", "action": {"event": {"name": "go"}}},
        {"id": "bound", "component": "Text", "text": {"@path": "/x"}},
        {"id": "safe_call", "component": "Text", "text": {"@call": "format", "args": {"template": "r={r}"}}},
        {"id": "bad_call", "component": "Text", "text": {"@call": "openUrl", "args": {"url": "https://x"}}})
    assert _ids(data) == ["root", "t", "bound", "safe_call"] and hidden == 2
    assert data["components"][0]["children"] == ["t", "bound", "safe_call"]
    assert "root component is invalid" in _broken(_lines({"id": "root", "component": "Button", "child": "t"}))
    data, _ = _build({"id": "root", "component": "Text", "text": "x", "@accessibility": {"label": "y"},
                      "@catalogId": "basic", "weight": 2})
    assert data["components"] == [{"id": "root", "component": "Text", "text": "x", "variant": "body"}]


def test_the_tree_is_checked_missing_cyclic_shared_and_too_deep_children_are_left_out() -> None:
    assert "id \"root\"" in _broken(_lines(TITLE))
    # A cycle back to the root and a second parent for "t" are dropped; "orphan" is never placed.
    data, hidden = _build({"id": "root", "component": "Column", "children": ["c", "t", "ghost"]},
                          {"id": "c", "component": "Card", "child": "inner"},
                          {"id": "inner", "component": "Column", "children": ["root", "t"]}, TITLE,
                          {"id": "orphan", "component": "Divider"})
    assert _ids(data) == ["root", "c", "inner", "t"] and hidden == 1
    assert data["components"][2]["children"] == ["t"]
    assert data["components"][0]["children"] == ["c"]
    chain = [{"id": f"n{n}", "component": "Card", "child": f"n{n + 1}"} for n in range(1, 12)]
    data, _ = _build({"id": "root", "component": "Column", "children": ["t", "n1"]}, TITLE, *chain,
                     {"id": "n12", "component": "Divider"})
    assert _ids(data) == ["root", "t"]  # the chain runs past the depth limit, so no card has a child
    many = [{"id": f"d{n}", "component": "Divider"} for n in range(canvas.MAX_COMPONENTS)]
    assert "at most" in _broken(_lines(ROOT, *many))
    assert "nothing to show" in _broken(_lines({"id": "root", "component": "Card", "child": "gone"}))


def test_tables_and_charts_need_one_value_per_column_or_label() -> None:
    data, hidden = _build(
        {"id": "root", "component": "Row", "children": ["tab", "bad", "ch", "bad2"]},
        {"id": "tab", "component": "Table", "columns": ["A", "B"], "rows": [["x", 1], ["y", None]]},
        {"id": "bad", "component": "Table", "columns": ["A", "B"], "rows": [["x"]]},
        {"id": "ch", "component": "Chart", "variant": "line", "labels": ["1", "2"],
         "series": [{"name": "s", "values": [1, None]}]},
        {"id": "bad2", "component": "Chart", "labels": ["1", "2"], "series": [{"name": "s", "values": [1]}]})
    assert _ids(data) == ["root", "tab", "ch"] and hidden == 2
    assert data["components"][1]["rows"] == [["x", 1.0], ["y", None]]
    assert "root component is invalid" in _broken(
        _lines({"id": "root", "component": "Row", "children": ["a", "b", "c", "d", "e"]}))


def test_text_loses_reference_tokens_and_invisible_characters_but_keeps_its_markdown() -> None:
    data, _ = _build({"id": "root", "component": "Text",
                      "text": "**Raft**\u200b ⟦m:mat-rec:1⟧ is simple.\n\n- $O(n)$ messages  \n- one leader"})
    assert data["components"][0]["text"] == "**Raft** is simple.\n\n- $O(n)$ messages\n- one leader"
    data, _ = _build({"id": "root", "component": "Text", "variant": "title", "text": "A\nB ⟦p:pg-1⟧"})
    assert data["components"][0]["text"] == "A B"


def test_a_canvas_part_is_stored_copied_shown_and_returned_to_the_agent() -> None:
    payload = canvas.EXAMPLE
    part = _answer().from_fence(BlockData(payload, canvas=True), "blk-1")
    assert isinstance(part, BlockPart) and part.state == "ready" and part.kind == "canvas"
    assert part_from_json(part_to_json(part)) == part
    markdown = block_markdown(part, Refs([]))
    assert markdown.startswith("### Raft vs Paxos on the lecture's bench")
    assert "**Latency**" in markdown and "| Basic Paxos | 8.4 |" in markdown
    assert "| Protocol | Latency, ms | Leader |" in markdown and "| Raft | 4 | stable |" in markdown
    assert "Write latency, ms" in markdown
    assert "Raft vs Paxos" in block_plain(part)
    replay = block_agent_text(part).strip()
    assert replay.startswith("```skaz-canvas\n") and replay.endswith("\n```")
    again = _answer().canvas(replay.split("\n")[1], "blk-2")
    assert again.data == part.data
    shown = answer_block_part(part, _unused, _unused, lambda _: True)
    assert shown.state == "ready" and shown.block is not None and shown.block.kind == "canvas"
    assert shown.markdown == markdown


def test_a_broken_unfinished_or_failing_canvas_breaks_only_itself(monkeypatch: pytest.MonkeyPatch) -> None:
    part = _answer().canvas(json.dumps({"deleteSurface": {"surfaceId": "s"}}), "blk-1")
    assert part.state == "broken" and part.kind == "canvas" and "createSurface" in (part.error or "")
    assert part.raw == json.dumps({"deleteSurface": {"surfaceId": "s"}})
    part = _answer().from_fence(BlockData('{"updateComponents"', "unfinished", canvas=True), "blk-1")
    assert isinstance(part, BlockPart) and part.state == "broken" and part.raw == '{"updateComponents"'

    def explode(_payload: str) -> Any:
        raise RecursionError("deep")

    monkeypatch.setattr(canvas, "build", explode)
    part = _answer().canvas(_lines(ROOT), "blk-1")
    assert part.state == "broken" and part.error == chat_blocks.UNEXPECTED
    assert block_agent_text(part).startswith("\n[A block you wrote couldn't be drawn")


def test_interactive_controls_scene_formula_chart_and_data_model_roundtrip() -> None:
    payload = "\n".join([
        json.dumps({"updateDataModel": {"path": "/", "value": {"r": 3, "mode": "area", "grid": True}}}),
        _lines(
            {"id": "root", "component": "Column", "children": ["sl", "ch", "tg", "st", "sc", "plot"]},
            {"id": "sl", "component": "Slider", "label": "Radius", "value": {"@path": "/r"}, "min": 1, "max": 10, "step": 0.5, "unit": "cm"},
            {"id": "ch", "component": "Choice", "label": "Mode", "value": {"@path": "/mode"},
             "options": [{"label": "Area", "value": "area"}, {"label": "Circ", "value": "circ"}]},
            {"id": "tg", "component": "Toggle", "label": "Grid", "value": {"@path": "/grid"}},
            {"id": "st", "component": "Stat",
             "value": {"@call": "format", "args": {"template": "{v:.2f} cm2", "v": {"@call": "calc", "args": {"expr": "pi * r^2"}}}},
             "label": {"@call": "when", "args": {"cond": "mode == 'area'", "then": "Circle area", "else": "Circumference"}}},
            {"id": "sc", "component": "Scene", "width": 300, "height": 200, "grid": True, "title": "Circle model",
             "elements": [
                 {"shape": "circle", "cx": 150, "cy": 100, "r": {"@call": "calc", "args": {"expr": "r * 10"}},
                  "tone": "accent", "fill": "hatch", "label": "Ball",
                  "onSelect": {"path": "/picked", "value": "ball"}},
                 {"shape": "curve", "xExpr": "50 + t * 200", "yExpr": "100 - 30 * sin(t * pi)", "tMin": 0, "tMax": 1, "tone": "positive"},
                 {"shape": "group", "tx": 10, "ty": 10, "elements": [{"shape": "text", "x": 40, "y": 20, "text": "Origin"}]},
             ]},
            {"id": "plot", "component": "Chart", "variant": "plot", "xRange": [0, 10], "samples": 20,
             "series": [{"name": "y = r * x", "expr": "r * x"}]},
        ),
    ])
    part = _answer().from_fence(BlockData(payload, canvas=True), "blk-int")
    assert isinstance(part, BlockPart) and part.state == "ready" and part.hidden == 0
    md_text = block_markdown(part, Refs([]))
    assert "28.27 cm2" in md_text and "Circle area" in md_text and "Circle model" in md_text and "Ball" in md_text
    assert "`r * x`" in md_text
    shown = answer_block_part(part, _unused, _unused, lambda _: True)
    assert shown.state == "ready" and shown.block is not None and shown.block.kind == "canvas"
    assert shown.block.data_model == {"r": 3, "mode": "area", "grid": True}
    replay = block_agent_text(part).strip()
    rebuilt, hidden = canvas.build("\n".join(replay.split("\n")[1:-1]))
    assert hidden == 0 and rebuilt.data_model == {"r": 3, "mode": "area", "grid": True}


def test_unsafe_scene_paths_and_expressions_are_rejected() -> None:
    data, hidden = _build(
        {"id": "root", "component": "Column", "children": ["t", "bad_expr", "bad_svg", "bad_plot"]},
        TITLE,
        {"id": "bad_expr", "component": "Text", "text": {"@call": "calc", "args": {"expr": "eval('1')"}}},
        {"id": "bad_svg", "component": "Scene", "elements": [{"shape": "path", "d": "<script>alert(1)</script>"}]},
        {"id": "bad_plot", "component": "Chart", "variant": "line", "xRange": [0, 5],
         "series": [{"name": "bad", "expr": "window.alert(1)"}]},
    )
    assert _ids(data) == ["root", "t"]
    assert hidden == 3
    from skaz.knowledge.answer_blocks.canvas_expr import eval_expr, validate_expr

    assert validate_expr("2 * pi * r + clamp(x, 0, 1)") == {"r", "x"}
    assert eval_expr("sqrt(16) + 2^3", {}) == 12.0
    assert eval_expr("1 / 0", {}) is None


def test_transposed_trailing_brackets_on_complete_line_are_repaired_while_garbage_fails() -> None:
    payload = "\n".join([
        _lines({"id": "root", "component": "Column", "children": ["tabs"]}),
        '{"updateComponents":{"components":[{"id":"tabs","component":"Tabs","tabs":[{"title":"A","child":"t1"}]}}]',
        _lines({"id": "t1", "component": "Text", "text": "Tab one"}),
    ])
    block, hidden = canvas.build(payload)
    assert hidden == 0
    assert [c.id for c in block.components] == ["root", "tabs", "t1"]
    assert "Line 1" in _broken('{"updateComponents"')
    assert "Line 1" in _broken("{not json")


def test_single_top_level_container_is_promoted_to_root_while_bare_leaf_still_fails() -> None:
    block, hidden = canvas.build(_lines(
        {"id": "root2", "component": "Column", "children": ["t", "s"]},
        TITLE,
        STAT,
    ))
    assert hidden == 0
    assert [c.id for c in block.components] == ["root", "t", "s"]
    assert "id \"root\"" in _broken(_lines(TITLE))
    # Two disconnected top-level containers are ambiguous and must not be guessed.
    assert "id \"root\"" in _broken(_lines(
        {"id": "a", "component": "Column", "children": ["t"]},
        {"id": "b", "component": "Column", "children": ["s"]},
        TITLE,
        STAT,
    ))


def test_canvas_expr_matches_js_round_and_mod_semantics() -> None:
    from skaz.knowledge.answer_blocks.canvas_expr import eval_expr

    assert eval_expr("round(2.5)", {}) == 3.0
    assert eval_expr("round(3.5)", {}) == 4.0
    assert eval_expr("mod(-7, 3)", {}) == -1.0


def test_locate_opencode_runs_without_name_error(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> None:
    from skaz.knowledge.agents import opencode

    monkeypatch.setattr(opencode, "locate", lambda _name: None)
    monkeypatch.setattr(opencode.sys, "platform", "win32")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    assert opencode.locate_opencode(home=tmp_path) is None
    monkeypatch.setattr(opencode.sys, "platform", "darwin")
    assert opencode.locate_opencode(home=tmp_path) is None


def test_midline_brace_miscount_in_nested_call_components_is_recovered() -> None:
    bad_line = (
        '{"updateComponents":{"components":['
        '{"id":"s1","component":"Stat","label":"Сложный","value":{"@call":"format","args":'
        '{"template":"{v:.0f} ₽","v":{"@call":"calc","args":{"expr":"P * (1 + r/100)^25"}}}}}},'
        '{"id":"s2","component":"Stat","label":"Простой","value":{"@call":"format","args":'
        '{"template":"{v:.0f} ₽","v":{"@call":"calc","args":{"expr":"P * (1 + r*25/100)"}}}}}]}}'
    )
    payload = "\n".join([
        json.dumps({"updateDataModel": {"path": "/", "value": {"P": 100_000, "r": 8}}}),
        _lines({"id": "root", "component": "Row", "children": ["s1", "s2"]}),
        bad_line,
    ])
    block, hidden = canvas.build(payload)
    assert hidden == 0
    assert [c.id for c in block.components] == ["root", "s1", "s2"]

