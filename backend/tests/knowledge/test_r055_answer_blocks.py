"""Loose answer-block fences must survive BB projection and streamed chat in the same way."""
from __future__ import annotations

import re
from typing import Any

import httpx

from skaz.knowledge.chats.context import BB_REPLY_CHECK
from skaz.knowledge.chats.parsing import BlockData, BlockStart, Output, StreamParser
from skaz.knowledge.skills.own import own_skill

from .chat_support import all_text, chips, text
from .test_bb_chat_mcp import _control, client  # noqa: F401
from .test_bb_product_controls import _activate
from .test_p1_answer_blocks import Env, env  # noqa: F401

DEFINITION = '{"type":"definition","term":"Epoch","definition":{"text":"A logical clock.","basis":"agent"}}'
STEPS = ('{"type":"steps","title":"Election","steps":'
         '[{"title":"Start","basis":"agent"},{"title":"Vote","basis":"agent"}]}')
VALID = (f"```json\n{DEFINITION}\n```\n"
         f"1. ```\r\n   {STEPS}\r\n   ```\r\n"
         f"    ```skaz-block\n    {DEFINITION}\n    ```\n")
CODE = ('- ```json\n  {"type":"steps","steps":[]}\n  ```\n'
        '```\n{"type":"other"}\n```\n'
        '```json\n{"type":"steps","steps":[{"title":"Missing","cite":"p:pg-missing"}]}\n```\n'
        f"```python\n{DEFINITION}\n```\n"
        f"```json\n{STEPS}")


def test_json_candidates_show_a_placeholder_before_any_data_is_released() -> None:
    for size in (1, 2, 3, 7, len(VALID)):
        parser = StreamParser()
        outputs: list[Output] = []
        for start in range(0, len(VALID), size):
            outputs.extend(parser.feed(VALID[start:start + size]))
        outputs.extend(parser.finish())
        assert [type(item) for item in outputs] == [BlockStart, BlockData] * 3, size
    parser = StreamParser()
    assert parser.feed('  - ```JSON\n  {"type":"de') == [BlockStart()]


def _check(message: dict[str, Any]) -> None:
    blocks = chips(message, "answer_block")
    assert [part["state"] for part in blocks] == ["ready"] * 3
    assert [part["block"]["kind"] for part in blocks] == ["definition", "steps", "definition"]
    assert all_text(message) == CODE


async def test_streamed_blocks_validate_and_restore_unrecognized_code(env: Env) -> None:  # noqa: F811
    env.agents.scripts["codex"] = lambda _turn: text(VALID[:13], VALID[13:], CODE[:10], CODE[10:])
    _, message = await env.answered("Explain an election in blocks.")
    _check(message)


async def test_bb_projects_only_closed_valid_blocks(client: httpx.AsyncClient) -> None:  # noqa: F811
    fields, _, _ = await _activate(client, "fences")
    response = await _control(client, "project-answer-parts", {
        **fields, "answers": [{"id": "answer-1", "text": VALID + CODE}],
    })
    assert response.status_code == 200
    _check(response.json()["answers"][0])


def test_bb_rules_pair_questions_with_blocks_and_show_one_complete_example() -> None:
    from skaz.knowledge.answer_blocks import canvas

    rules = own_skill("visuals").text  # type: ignore[union-attr]
    assert "Spatial relationships" in rules and "Quantitative relationships" in rules
    assert "a test, an exam or a quiz" in own_skill("study").text  # type: ignore[union-attr]
    [example] = re.findall(r"^```skaz-canvas\n(.*?)\n```$", rules, re.M | re.S)
    assert canvas.build(example)[1] == 0
    assert "as data" in BB_REPLY_CHECK and "```skaz-canvas" in BB_REPLY_CHECK
    assert "self_check with ```skaz-block" in BB_REPLY_CHECK
