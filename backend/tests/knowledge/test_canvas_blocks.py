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
    assert set(canvas.catalog()["components"]) == {"Column", "Row", "Card", "Tabs", "Divider", "Text", "List",
                                                    "Table", "Chart", "Stat"}


def test_the_parser_reports_a_canvas_fence_at_once_and_its_lines_when_it_closes() -> None:
    parser = StreamParser()
    out = parser.feed("Вот обзор:\n```skaz-canvas\n" + _lines(ROOT) + "\n")
    assert out == [TextOut("Вот обзор:\n"), BlockStart()]
    out = parser.feed("```\n⟦m:mat-rec:1⟧")
    assert out[0] == BlockData(_lines(ROOT) + "\n", canvas=True)
    parser = StreamParser()
    parser.feed("```skaz-canvas\n{\"updateComponents\"")
    assert parser.finish() == [BlockData('{"updateComponents"', "unfinished", canvas=True)]


def test_only_display_messages_are_accepted() -> None:
    for message in ({"updateDataModel": {"path": "/", "value": {}}}, {"deleteSurface": {"surfaceId": "s"}},
                    {"callFunction": {"name": "openUrl"}}, {"createSurface": {}, "updateComponents": {}}):
        assert "createSurface and updateComponents" in _broken(json.dumps(message))
    assert "catalog" in _broken(json.dumps({"createSurface": {"surfaceId": "s", "catalogId": "basic"}}))
    assert "version" in _broken(json.dumps({"version": "0.9", "updateComponents": {"components": []}}))
    assert "Line 2" in _broken(_lines(ROOT) + "\n{not json")


def test_a_full_a2ui_envelope_pretty_printed_or_listed_is_read_the_same() -> None:
    lines = [{"version": "1.0", "createSurface": {"surfaceId": "a", "catalogId": canvas.CATALOG_ID}},
             {"version": "1.0", "updateComponents": {"surfaceId": "a", "components": [ROOT, TITLE, STAT]}}]
    expected = canvas.build(_lines(ROOT, TITLE, STAT))[0]
    assert canvas.build(json.dumps(lines, indent=2))[0] == expected
    assert canvas.build("\n".join(json.dumps(line) for line in lines))[0] == expected


def test_actions_bindings_and_calls_never_reach_the_canvas() -> None:
    data, hidden = _build(
        {"id": "root", "component": "Column", "children": ["t", "b", "bound", "call"]}, TITLE,
        {"id": "b", "component": "Button", "child": "t", "action": {"event": {"name": "go"}}},
        {"id": "bound", "component": "Text", "text": {"@path": "/x"}},
        {"id": "call", "component": "Text", "text": {"@call": "openUrl", "args": {"url": "https://x"}}})
    assert _ids(data) == ["root", "t"] and hidden == 3
    assert data["components"][0]["children"] == ["t"]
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
    part = _answer().canvas(json.dumps({"updateDataModel": {}}), "blk-1")
    assert part.state == "broken" and part.kind == "canvas" and "createSurface" in (part.error or "")
    assert part.raw == json.dumps({"updateDataModel": {}})
    part = _answer().from_fence(BlockData('{"updateComponents"', "unfinished", canvas=True), "blk-1")
    assert isinstance(part, BlockPart) and part.state == "broken" and part.raw == '{"updateComponents"'

    def explode(_payload: str) -> Any:
        raise RecursionError("deep")

    monkeypatch.setattr(canvas, "build", explode)
    part = _answer().canvas(_lines(ROOT), "blk-1")
    assert part.state == "broken" and part.error == chat_blocks.UNEXPECTED
    assert block_agent_text(part).startswith("\n[A block you wrote couldn't be drawn")
