"""Нечитаемый вид компонента — обычный отказ холста, а не сбой сервера."""
from __future__ import annotations

import json
from typing import Any

import pytest

from skaz.knowledge.answer_blocks import canvas
from skaz.knowledge.answer_blocks.base import BlockError

TEXT = {"id": "t", "component": "Text", "text": "Привет"}


def _body(*components: dict[str, Any]) -> str:
    return json.dumps({"updateComponents": {"components": list(components)}}, ensure_ascii=False)


@pytest.mark.parametrize("component", [["Column"], {"type": "Column"}, 5, None, True, [], {}])
def test_an_unreadable_component_kind_is_an_ordinary_refusal(component: Any) -> None:
    with pytest.raises(BlockError):
        canvas.build(_body({"id": "a", "component": component, "children": ["t"]}, TEXT))


def test_an_unreadable_kind_beside_a_root_costs_only_itself() -> None:
    block, hidden = canvas.build(_body({"id": "root", "component": "Column", "children": ["t", "a"]}, TEXT,
                                       {"id": "a", "component": ["Text"], "text": "x"}))
    assert sorted(item.id for item in block.components) == ["root", "t"]
    assert hidden == 1
