# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Audit probes: each test states the correct behaviour, so a failure reproduces a finding."""
import json

from skaz.knowledge.answer_blocks import canvas, canvas_expr
from skaz.knowledge.answer_blocks.md import Refs
from skaz.knowledge.answer_blocks.part import BlockPart
from skaz.knowledge.answer_blocks.registry import BLOCKS, build_block
from skaz.knowledge.answer_blocks.text import block_plain
from skaz.knowledge.chats.parsing import BlockData, StreamParser, TextOut


def lines(*components, data=None):
    out = [] if data is None else [json.dumps({"updateDataModel": {"path": "/", "value": data}})]
    out.append(json.dumps({"updateComponents": {"components": list(components)}}, ensure_ascii=False))
    return "\n".join(out)


def shown(payload):
    block, hidden = canvas.build(payload)
    return "\n".join(canvas.markdown(block)), hidden


class Checker:
    def source(self, ref):
        return 0

    def timed(self, index):
        return True


def test_remainder_matches_window():
    # JavaScript: -7 % 3 == -1
    assert canvas_expr.eval_expr("-7 % 3", {}) == -1


def test_when_with_failed_condition_matches_window():
    # window: a failed expression is falsy -> "else"
    value = {"@call": "when", "args": {"cond": "1 / n > 0", "then": "много", "else": "пусто"}}
    assert canvas_expr.eval_dynamic(value, {"n": 0}) == "пусто"


def test_choice_copy_shows_the_label():
    text, _ = shown(lines({"id": "root", "component": "Choice", "label": "Режим", "value": {"@path": "/m"},
                           "options": [{"label": "Обычный", "value": "m1"}, {"label": "Сбой", "value": "m2"}]},
                          data={"m": "m2"}))
    assert "m2" not in text


def test_closing_fence_followed_by_citation():
    parser = StreamParser()
    answer = ('```skaz-canvas\n' + lines({"id": "root", "component": "Text", "text": "x"})
              + '\n``` ⟦m:mat-1:2⟧\n\nЭтот абзац идёт после схемы.\n')
    out = [*parser.feed(answer), *parser.finish()]
    assert any(isinstance(item, TextOut) and "после схемы" in item.text for item in out)


def test_block_inside_quote_is_drawn():
    parser = StreamParser()
    body = lines({"id": "root", "component": "Text", "text": "x"})
    answer = "> ```skaz-canvas\n" + "".join(f"> {line}\n" for line in body.split("\n")) + "> ```\n"
    out = [*parser.feed(answer), *parser.finish()]
    assert any(isinstance(item, BlockData) for item in out), out


def test_formula_copy_keeps_math_delimiters():
    built = build_block(json.dumps(BLOCKS["formula"].example), Checker())
    text = "\n".join(BLOCKS["formula"].markdown(
        __import__("skaz.knowledge.answer_blocks.formula", fromlist=["x"]).KbFormulaBlock.model_validate_json(built.data),
        Refs(["[L]"])))
    assert "$" in text


def test_preview_has_no_internal_ids():
    data = {"kind": "moment", "title": None, "material_id": "mat-1a2b3c", "start_ms": 0, "end_ms": 1000,
            "text": "Слова из лекции", "id": "source", "src": [0], "agent": False}
    part = BlockPart("b", "ready", "moment", json.dumps(data))
    assert "mat-1a2b3c" not in block_plain(part)
