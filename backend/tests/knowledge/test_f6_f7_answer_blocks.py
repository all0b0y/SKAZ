"""A self-check is one checked item. Each gap stands on its own."""
from __future__ import annotations

from typing import Any

import pytest

from skaz.knowledge.answer_blocks import gaps, self_check
from skaz.knowledge.answer_blocks.base import BlockError, Items
from skaz.knowledge.answer_blocks.md import AGENT_LABEL, Refs
from tests.knowledge.test_p1_answer_blocks import FakeChecker


def test_self_check_preserves_answer_index_and_checked_explanation() -> None:
    data = {"type": "self_check", "question": " Pick   the sum of 2 and 3. ",
            "options": ["4", " 5\u200b", "6"], "answer": 1,
            "why": " Count from 2. ⟦m:mat-doc:1⟧"}
    items = Items(FakeChecker())
    block = self_check.build(data, items)
    assert block.question == "Pick the sum of 2 and 3." and block.options == ["4", "5", "6"]
    assert block.answer == 1 and block.why == "Count from 2."
    assert block.src == [0] and not block.agent and (items.shown, items.hidden) == (1, 0)
    copied = "\n".join(self_check.markdown(block, Refs(["[Source]"])))
    assert "B. 5" in copied and "Count from 2. [Source]" in copied
    assert "⟦" not in copied
    own = self_check.build({**data, "why": "Count from 2.", "answer": 0}, Items(FakeChecker()))
    assert own.agent and not own.src and own.answer == 0


@pytest.mark.parametrize("change", [
    {"answer": -1}, {"answer": 3}, {"answer": True}, {"answer": "1"},
    {"options": ["One"]}, {"options": ["One", "\u200b"]}, {"options": ["One", " One "]},
    {"why": "\u200b"}, {"question": "⟦m:mat-doc:1⟧"}, {"cite": "p:missing"},
    {"cite": "p:pg-real", "basis": "agent"}, {"options": ["One", "Two ⟦p:missing⟧"]},
])
def test_self_check_rejects_invalid_question_without_shifting_answers(change: dict[str, Any]) -> None:
    data = {"type": "self_check", "question": "Which?", "options": ["One", "Two", "Three"],
            "answer": 1, "why": "An explanation."}
    with pytest.raises(BlockError):
        self_check.build({**data, **change}, Items(FakeChecker()))


def test_gaps_are_searchable_without_claiming_a_source_and_bad_rows_are_hidden() -> None:
    items = Items(FakeChecker())
    block = gaps.build({"type": "gaps", "items": [
        {"id": "topic", "text": "  Practice  time", "query": "practice\n duration"},
        {"id": "topic", "text": "Which groups?", "query": "sample size", "cite": "p:pg-real"},
        {"text": "Lost", "query": "missing", "cite": "p:missing"},
        {"text": "Empty", "query": "\u200b"}, {"text": "Too long", "query": "x" * 301},
    ]}, items)
    assert (items.shown, items.hidden) == (2, 3)
    first, second = block.items
    assert first.agent and first.src == [] and first.text == "Practice time"
    assert first.query == "practice duration" and first.id == "topic"
    assert not second.agent and second.src == [0] and second.id == "topic-2"
    copied = "\n".join(gaps.markdown(block, Refs(["[Source]"])))
    assert "Practice time" in copied and "practice duration" in copied and AGENT_LABEL in copied
    assert "sample size" in copied and "[Source]" in copied and "missing" not in copied


def test_new_study_examples_follow_their_schemas() -> None:
    for spec in (self_check.SPEC, gaps.SPEC):
        spec.schema.model_validate(spec.example)
        assert 4 <= len(spec.when.split()) <= 22
        items = Items(FakeChecker())
        assert spec.build(spec.example, items).model_dump()["kind"] == spec.name
        assert items.shown and items.hidden == 0
