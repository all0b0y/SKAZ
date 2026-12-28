# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
from __future__ import annotations

from typing import Any

import httpx
import pytest

from .test_evidence_evidence import client, fields, material, post  # noqa: F401


@pytest.mark.parametrize("question", [
    "Это полностью опровергает мою гипотезу?",
    "Is the entire theory wrong?",
    "Я читал это целиком, напомни главный вывод.",
])
async def test_ordinary_word_does_not_block_a_long_source(client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
                                                         question: str) -> None:
    mid = material(kb_app.state.runtime.kb, "Книга", [f"Абзац {i} " + "слово " * 60 for i in range(600)])
    f = fields()
    await post(client, "bind", {**f, "scope": {"kind": "all"}, "model": "x/y"})
    given = {"text": question, "mentions": [{"type": "material", "id": mid, "title": "Книга"}]}
    got = await post(client, "compose", {**f, "input": given})
    assert got.status_code == 200, got.text
