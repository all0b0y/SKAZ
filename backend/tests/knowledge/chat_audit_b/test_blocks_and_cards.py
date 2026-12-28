"""Блоки ответа: копия и выгрузка говорят то же, что окно; у частей ответа свои номера."""
from __future__ import annotations

import json
import pathlib
from typing import Any

import httpx
import pytest

from skaz.knowledge.answer_blocks import canvas, canvas_expr, chart
from skaz.knowledge.answer_blocks.base import BlockError
from skaz.knowledge.answer_blocks.md import Refs
from skaz.knowledge.answer_blocks.part import BlockPart
from skaz.knowledge.answer_blocks.registry import BLOCKS, build_block
from skaz.knowledge.answer_blocks.text import block_markdown, block_plain
from skaz.knowledge.chats.parsing import BlockData, StreamParser, TextOut
from tests.knowledge.test_bb_chat_mcp import _binding, _control, _tuple, client

__all__ = ["client"]
ROOT = pathlib.Path(__file__).resolve().parents[4]


def _lines(*components: dict[str, Any], data: dict[str, Any] | None = None) -> str:
    out = [] if data is None else [json.dumps({"updateDataModel": {"path": "/", "value": data}})]
    return "\n".join(
        [*out, json.dumps({"updateComponents": {"components": list(components)}}, ensure_ascii=False)]
    )


def _copy(payload: str) -> str:
    block, _ = canvas.build(payload)
    return "\n".join(canvas.markdown(block))


TEXT = {"id": "root", "component": "Text", "text": "x"}


class _Checker:
    def source(self, _ref: str) -> int:
        return 0

    def timed(self, _index: int) -> bool:
        return True


def _read(answer: str, size: int = 10_000) -> tuple[str, list[Any]]:
    parser = StreamParser()
    out = [item for at in range(0, len(answer), size) for item in parser.feed(answer[at:at + size])]
    out += parser.finish()
    return "".join(item.text for item in out if isinstance(item, TextOut)), [
        item for item in out if isinstance(item, BlockData)
    ]


@pytest.mark.parametrize(
    ("expression", "result"), [("-7 % 3", -1), ("7 % -3", 1), ("7 % 3", 1), ("-7.5 % 2", -1.5)]
)
def test_remainder_matches_the_window(expression: str, result: float) -> None:
    assert canvas_expr.eval_expr(expression, {}) == pytest.approx(result)


@pytest.mark.parametrize(("n", "shown"), [(0, "пусто"), (4, "много"), (-1, "пусто")])
def test_a_condition_that_cannot_be_counted_is_false(n: int, shown: str) -> None:
    value = {"@call": "when", "args": {"cond": "1 / n > 0", "then": "много", "else": "пусто"}}
    assert canvas_expr.eval_dynamic(value, {"n": n}) == shown


def test_the_copy_of_a_choice_has_its_label() -> None:
    options = [{"label": "Обычный", "value": "m1"}, {"label": "Сбой", "value": "m2"}]
    text = _copy(
        _lines(
            {
                "id": "root",
                "component": "Choice",
                "label": "Режим",
                "value": {"@path": "/m"},
                "options": options,
            },
            data={"m": "m2"},
        )
    )
    assert "Сбой" in text and "m2" not in text
    other = _copy(
        _lines(
            {
                "id": "root",
                "component": "Choice",
                "label": "Режим",
                "value": {"@path": "/m"},
                "options": options,
            },
            data={"m": "свой"},
        )
    )
    assert "свой" in other


def test_an_unknown_name_in_a_formula_is_reported() -> None:
    def issues(expression: str, data: dict[str, Any] | None = None) -> bool:
        found: list[Any] = []
        _, hidden = canvas.build(
            _lines(
                {"id": "root", "component": "Column", "children": ["t", "c"]},
                {**TEXT, "id": "t"},
                {
                    "id": "c",
                    "component": "Chart",
                    "xRange": [0, 1],
                    "series": [{"name": "y", "expr": expression}],
                },
                data=data,
            ),
            found,
        )
        return bool(found or hidden)

    assert issues("k*x")
    assert not issues("k*x", {"k": 2})
    assert not issues("2*x + sin(pi*x)")


@pytest.mark.parametrize("size", [1, 7, 10_000])
def test_a_source_after_the_closing_fence_does_not_swallow_the_answer(size: int) -> None:
    text, blocks = _read(
        "```skaz-canvas\n" + _lines(TEXT) + "\n``` ⟦m:mat-1:2⟧\n\nЭтот абзац идёт после схемы.\n", size
    )
    assert len(blocks) == 1 and "после схемы" in text and "updateComponents" not in text


@pytest.mark.parametrize("size", [1, 7, 10_000])
@pytest.mark.parametrize("fence", ["skaz-canvas", "skaz-block"])
def test_a_block_in_a_quotation_or_in_tildes_is_a_block(fence: str, size: int) -> None:
    body = (
        _lines(TEXT)
        if fence == "skaz-canvas"
        else json.dumps(BLOCKS["self_check"].example, ensure_ascii=False)
    )
    quoted = (
        f"До.\n\n> ```{fence}\n" + "".join(f"> {line}\n" for line in body.split("\n")) + "> ```\n\nПосле.\n"
    )
    for answer in (quoted, f"До.\n\n~~~{fence}\n{body}\n~~~\n\nПосле.\n"):
        text, blocks = _read(answer, size)
        assert len(blocks) == 1, answer
        assert "До." in text and "После." in text and body[:20] not in text


@pytest.mark.parametrize(
    "answer",
    [
        "> Обычная цитата\n> из двух строк\n",
        "~~~python\nprint('```')\n~~~\n",
        "```\nplain\n```\n",
        "``` это не закрытие\nтекст\n",
    ],
)
def test_ordinary_quotations_and_code_stay_as_written(answer: str) -> None:
    text, blocks = _read(answer)
    assert not blocks and text == answer


def test_the_copy_of_a_formula_is_a_formula() -> None:
    built = build_block(json.dumps(BLOCKS["formula"].example), _Checker())
    text = block_markdown(BlockPart("b", "ready", "formula", built.data), Refs(["[L]"]))
    assert text.count("$$") >= 2


def test_the_words_of_a_block_have_no_inner_ids() -> None:
    data = {"kind": "moment", "title": None, "material_id": "mat-1a2b3c", "start_ms": 0, "end_ms": 1000,
            "text": "Слова из лекции", "id": "source", "src": [0], "agent": False}
    words = block_plain(BlockPart("b", "ready", "moment", json.dumps(data)))
    assert "mat-1a2b3c" not in words and "Слова из лекции" in words


def test_a_moment_of_a_recording_on_a_timeline_has_its_time() -> None:
    built = build_block(
        json.dumps({"type": "timeline", "events": [{"title": "Raft", "cite": "m:mat-1:1"}]}), _Checker()
    )
    part = BlockPart("b", "ready", "timeline", built.data)
    assert "12:05" in block_markdown(part, Refs(["[L]"], ["12:05"]))


@pytest.mark.parametrize(
    ("value", "shown"),
    [
        (0.000021, "0.000021"),
        (0.00004, "0.00004"),
        (0.5, "0.5"),
        (1234.5678, "1234.5678"),
        (-0.0000071, "-0.0000071"),
        (1200, "1200"),
        (0, "0"),
        (8.4, "8.4"),
        (1 / 3, "0.3333"),
    ],
)
def test_a_small_value_of_a_chart_is_not_zero(value: float, shown: str) -> None:
    assert chart.number(value) == shown


async def test_blocks_of_one_answer_have_different_ids(client: httpx.AsyncClient) -> None:
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    body = "```skaz-canvas\n" + _lines(TEXT) + "\n```"
    answers = [{"id": "bb-turn:t:0", "text": f"{body}\n\nа\n\n{body}"}, {"id": "bb-turn:t:1", "text": body}]

    async def ids() -> list[str]:
        shown = await _control(client, "project-answer-parts", {**fields, "answers": answers})
        assert shown.status_code == 200, shown.text
        return [
            part["id"]
            for row in shown.json()["answers"]
            for part in row["parts"]
            if part["type"] == "answer_block"
        ]

    first = await ids()
    assert len(first) == 3 and len(set(first)) == 3
    assert await ids() == first, "the id is the same each time the answer is shown"


def test_the_server_still_reads_canvases_as_the_window_expects() -> None:
    cases = json.loads((ROOT / "paper/src/chatAudit/parity.json").read_text("utf-8"))
    for name, case in cases.items():
        try:
            block, _ = canvas.build(case["body"])
        except BlockError:
            assert case.get("error"), name
            continue
        assert not case.get("error"), name
        assert sorted(item.id for item in block.components) == sorted(case["ids"]), name
