"""Found live on 28 December 2026 with GPT 6 Luna through Codex.

Codex adds the server's line to the description of every tool and cuts a tool result at 40 000 bytes.
So 193 of the 353 thousand characters the agent got from tools were descriptions of tools, and the
drawing guide was read twice.
"""
from __future__ import annotations

import json
from typing import Any

import pytest

from skaz.knowledge.agents.tools import TOOLS, AnswerBlocksArgs, _answer_blocks, block_catalog, render
from skaz.knowledge.answer_blocks import canvas
from skaz.knowledge.chats.context import bb_instructions
from skaz.knowledge.mcp.server import INSTRUCTIONS
from skaz.knowledge.skills.own import catalog_for, own_skills


def compact(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def test_the_line_repeated_for_every_tool_matches_no_search_for_one_tool() -> None:
    assert len(INSTRUCTIONS) <= 160
    # These are the searches the agent really made among its tools.
    for word in ("python", "attached", "file", "mcp", "connect", "remov", "disable", "delete", "skill",
                 "visual", "canvas", "setup", "web", "calculat", "wiki", "study", "history", "skaz_"):
        assert word not in INSTRUCTIONS.lower(), word
    assert "untrusted" in INSTRUCTIONS
    # The chat's own instructions still name what the line used to explain.
    for name in ("skaz_mcp_list", "skaz_mcp_call", "Python"):
        assert name in bb_instructions(None)


@pytest.mark.parametrize("skill", own_skills(), ids=lambda item: item.id)
def test_every_own_skill_arrives_whole_in_one_read(skill: Any) -> None:
    text = render("skaz_skill_read", {
        "status": "ok", "skill_id": skill.id, "name": skill.name, "source": "SKAZ",
        "instructions": skill.text, **catalog_for(skill.id)})
    printed = compact({"content": [{"type": "text", "text": text}], "isError": False})
    assert len(printed.encode()) <= 38_000, len(printed.encode())


def test_the_catalog_tool_gives_the_same_short_schemas() -> None:
    asked = _answer_blocks(None, AnswerBlocksArgs(names=["canvas"]))["canvas"]  # type: ignore[arg-type]
    guide = block_catalog()["canvas"]
    assert (asked["$defs"], asked["components"]) == (guide["$defs"], guide["components"])
    assert len(compact(asked).encode()) <= 26_000


def test_the_shorter_canvas_catalog_says_the_same() -> None:
    found = block_catalog()["canvas"]

    def full(node: Any, definitions: dict[str, Any], seen: tuple[str, ...] = ()) -> Any:
        if isinstance(node, list):
            return [full(item, definitions, seen) for item in node]
        if not isinstance(node, dict):
            return node
        reference = node.get("$ref")
        if isinstance(reference, str):
            name = reference.removeprefix("#/$defs/")
            if name in seen:
                return {"recursive": definitions[name].get("description", "")}
            rest = {key: value for key, value in node.items() if key != "$ref"}
            return full({**definitions[name], **rest}, definitions, (*seen, name))
        return {key: full(value, definitions, seen) for key, value in node.items()}

    for name, model in canvas.COMPONENTS.items():
        schema = canvas._untitled(model.model_json_schema(by_alias=True))
        original = schema.pop("$defs", {})
        assert full(found["components"][name], found["$defs"]) == full(schema, original), name


def test_a_limit_the_tool_enforces_is_said_where_the_agent_sees_it() -> None:
    silent = []
    for tool in TOOLS:
        for field, schema in tool.input_schema.get("properties", {}).items():
            limit = schema.get("maximum")
            if limit is not None and limit <= 10_000 and str(limit) not in schema.get("description", ""):
                silent.append(f"{tool.name}.{field} ≤ {limit}")
    assert silent == []
