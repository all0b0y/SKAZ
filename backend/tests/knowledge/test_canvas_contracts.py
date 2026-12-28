"""Paper and the backend check the same documents, including a live-to-history replay."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

import pytest

from skaz.knowledge.answer_blocks import canvas
from skaz.knowledge.answer_blocks.base import BlockError
from skaz.knowledge.answer_blocks.md import Refs
from skaz.knowledge.answer_blocks.part import BlockPart
from skaz.knowledge.answer_blocks.text import block_markdown
from skaz.knowledge.chats.blocks import AnswerBlocks
from skaz.knowledge.chats.model import KnowledgePart, TextPart, part_from_json, part_to_json
from skaz.knowledge.chats.parsing import BlockData, BlockStart, KnowledgeOut, StreamParser, TextOut
from skaz.knowledge.chats.resolve import MaterialReader
from skaz.knowledge.mcp.bb_projection import project_answer

CASES = Path(__file__).resolve().parents[3] / "paper/src/chats/canvas/contracts.json"


def payload(*items: dict[str, Any]) -> str:
    return json.dumps({"updateComponents": {"components": list(items)}})


@pytest.mark.parametrize("case", json.loads(CASES.read_text(encoding="utf-8")),
                         ids=lambda case: case["label"])
def test_shared_contract(case: dict[str, Any]) -> None:
    text = payload(case["component"])
    if not case["valid"]:
        with pytest.raises(BlockError):
            canvas.build(text)
        return
    block, hidden = canvas.build(text)
    assert not hidden
    replay = "\n".join(canvas.agent_fence(block).splitlines()[1:-1])
    assert canvas.build(replay) == (block, hidden)


@pytest.mark.parametrize("count", [2600, 3999, 4000, 4001])
def test_text_limit(count: int) -> None:
    text = "😀" * count
    raw = payload({"id": "root", "component": "Text", "text": text})
    if count > 4000:
        with pytest.raises(BlockError):
            canvas.build(raw)
    else:
        assert text in canvas.plain(canvas.build(raw)[0])


def test_copy_formula_over_labels_and_tiny_numbers() -> None:
    raw = payload({"id": "root", "component": "Chart", "labels": ["A", "B"], "variant": "line",
                   "series": [{"name": "Rate", "expr": "x^2"}], "unit": "Hz", "xRange": [0, 0.0000002]})
    text = canvas.plain(canvas.build(raw)[0])
    assert "Rate" in text and "Hz" in text and "x^2" in text and "2e-07" in text and "|" not in text


def test_invalid_scene_elements_report_their_paths_and_survive_serialization() -> None:
    good = {"shape": "circle", "cx": 0, "cy": 0, "r": 1}
    bad = {"shape": "polygon", "points": [1]}
    raw = payload({"id": "root", "component": "Scene",
                   "elements": [good, bad, {"shape": "group", "elements": [bad, good]}]})
    part = AnswerBlocks.__new__(AnswerBlocks).canvas(raw, "blk-1")
    assert part.state == "ready" and part.hidden == 2
    assert part.error and "root.elements[1]" in part.error and "root.elements[2].elements[0]" in part.error
    assert part_from_json(part_to_json(part)) == part
    assert (part.data or "").count('"circle"') == 2
    empty = payload({"id": "root", "component": "Scene", "elements": [bad]})
    assert AnswerBlocks.__new__(AnswerBlocks).canvas(empty, "blk-2").state == "broken"


@pytest.mark.parametrize("outer", ["````", "~~~", "~~~~"])
def test_fenced_example_is_not_a_surface_at_any_input_boundary(outer: str) -> None:
    raw = payload({"id": "root", "component": "Text", "text": "Checked"})
    fence = "```skaz-canvas\n" + raw + "\n```\n"
    example = outer + "markdown\n" + fence + outer + "\n"
    text = example + fence
    for cut in range(len(text) + 1):
        parser = StreamParser()
        parts = parser.feed(text[:cut]) + parser.feed(text[cut:]) + parser.finish()
        assert "".join(item.text for item in parts if isinstance(item, TextOut)) == example
        assert [item for item in parts if not isinstance(item, TextOut)] == [
            BlockStart(), BlockData(raw + "\n", canvas=True)
        ]


@pytest.mark.parametrize("ticks", ["```", "~~~"])
@pytest.mark.parametrize("closing", ["", "\n{ticks}"])
def test_bb_projection_never_exports_broken_canvas_protocol(ticks: str, closing: str) -> None:
    text = "Before\n" + ticks + 'skaz-canvas\n{"updateComponents":' + closing.format(ticks=ticks)
    parts = project_answer(MaterialReader(cast(Any, None)), None, "chat", text)
    assert [p.text for p in parts if isinstance(p, TextPart)] == ["Before\n"]
    block = parts[-1]
    assert isinstance(block, BlockPart) and block.kind == "canvas" and block.state == "broken"
    assert not block_markdown(block, Refs([]))


@pytest.mark.parametrize("ticks", ["```", "~~~"])
@pytest.mark.parametrize("gap", ["", " "])
def test_disclosure_before_canvas_preserves_marker_table_and_prose(ticks: str, gap: str) -> None:
    # OpenCode omitted the ]} between the final row and the outer closures.
    raw = ('{"updateComponents":{"components":[{"id":"root","component":"Column","children":["grid"]},'
           '{"id":"grid","component":"Table","columns":["Round","Games"],"rows":[["1","A–B"],["2","B–C"]]}}')
    text = "⟦knowledge⟧" + gap + ticks + "skaz-canvas\n" + raw + "\n" + ticks + "\nAfter"
    for cut in range(len(text) + 1):
        parser = StreamParser()
        outputs = parser.feed(text[:cut]) + parser.feed(text[cut:]) + parser.finish()
        assert [p for p in outputs if not isinstance(p, TextOut)] == [
            KnowledgeOut(), BlockStart(), BlockData(raw + "\n", canvas=True)
        ], cut
        assert "".join(p.text for p in outputs if isinstance(p, TextOut)) == "After"
    marker, part, after = project_answer(MaterialReader(cast(Any, None)), None, "chat", text)
    assert isinstance(marker, KnowledgePart) and after == TextPart("After")
    assert isinstance(part, BlockPart) and part.state == "ready" and not part.hidden
    assert "B–C" in block_markdown(part, Refs([]))
    assert part_from_json(part_to_json(part)) == part
    assert canvas.build(raw) == canvas.build(raw + "\n")


@pytest.mark.parametrize("before", ["Inline ⟦knowledge⟧", "⟦p:pg-1⟧", "````markdown\n⟦knowledge⟧"])
def test_only_leading_disclosure_can_precede_canvas(before: str) -> None:
    text = before + "```skaz-canvas\n{}\n```\n"
    for cut in range(len(text) + 1):
        parser = StreamParser()
        outputs = parser.feed(text[:cut]) + parser.feed(text[cut:]) + parser.finish()
        assert not any(isinstance(p, (BlockStart, BlockData)) for p in outputs)


@pytest.mark.parametrize("label", ["skaz-connection", "skaz-block", "json", "markdown"])
def test_leading_disclosure_does_not_enable_other_blocks(label: str) -> None:
    example = "````" + label + "\n```skaz-canvas\n{}\n```\n````\n"
    parser = StreamParser()
    outputs = [out for ch in "⟦knowledge⟧" + example for out in parser.feed(ch)] + parser.finish()
    assert [p for p in outputs if not isinstance(p, TextOut)] == [KnowledgeOut()]
    assert "".join(p.text for p in outputs if isinstance(p, TextOut)) == example


def test_repair_never_finishes_an_unclosed_fence_or_accepts_invalid_data() -> None:
    head = "⟦knowledge⟧```skaz-canvas\n"
    raw = '{"updateComponents":{"components":[{"id":"root","component":"Table","columns":["x"],"rows":[[1]]}}'
    for text in (head + raw, head + raw.replace("[[1]]", "[[1,2]]") + "\n```"):
        marker, part = project_answer(MaterialReader(cast(Any, None)), None, "chat", text)
        assert isinstance(marker, KnowledgePart)
        assert isinstance(part, BlockPart) and part.state == "broken" and not part.data


def test_adjacent_tables_with_an_extra_brace_stay_distinct_after_projection() -> None:
    # Codex sent the container in an earlier record, then an extra } between tables.
    root = payload({"id": "root", "component": "Column", "children": ["first", "last"]})
    raw = (root + '\n{"updateComponents":{"components":['
           '{"id":"first","component":"Table","columns":["a","b"],"rows":[[1,2]]}},'
           '{"id":"last","component":"Table","columns":["c","d"],"rows":[[3,4]]}]}}')
    part, = project_answer(MaterialReader(cast(Any, None)), None, "chat", "```skaz-canvas\n" + raw + "\n```")
    assert isinstance(part, BlockPart) and part.state == "ready" and not part.hidden
    assert part.data
    tables = json.loads(part.data)["components"][1:]
    assert [(item["id"], item["rows"]) for item in tables] == [("first", [[1, 2]]), ("last", [[3, 4]])]


@pytest.mark.parametrize("suffix", [
    "",
    ',{"id":"tail","component":"Text","text":"unfinished',
    ',{"id":"tail",bad}]}}',
    '}}}, {"id":"tail","component":"Text","text":"extra"}]}}',
    ',,{"id":"tail","component":"Text","text":"comma"}]}}',
])
def test_repair_must_not_silently_drop_corrupt_or_unfinished_records(suffix: str) -> None:
    raw = '{"updateComponents":{"components":[{"id":"root","component":"Text","text":"ok"}' + suffix
    with pytest.raises(BlockError):
        canvas.build(raw)
    part, = project_answer(MaterialReader(cast(Any, None)), None, "chat", "```skaz-canvas\n" + raw + "\n```")
    assert isinstance(part, BlockPart) and part.state == "broken"
