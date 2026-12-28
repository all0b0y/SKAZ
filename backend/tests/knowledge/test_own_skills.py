"""SKAZ's own skills: the prompt names them, the agent reads them whole, Settings never shows them."""
from __future__ import annotations

import json
import re

from skaz.knowledge.agents.tools import TOOL_NAMES
from skaz.knowledge.answer_blocks import canvas
from skaz.knowledge.chats.context import bb_instructions
from skaz.knowledge.skills.own import SETUP, STUDY, VISUALS, WIKI, own_skill, own_skills

from .test_bb_chat_mcp import MAIN, _mcp, client  # noqa: F401
from .test_bb_setup import Chat, chat  # noqa: F401
from .test_tools_files041 import TOOLS

#: Some agents cut a longer tool result in the middle.
SAFE_RESULT = 40_000


def test_the_prompt_says_that_skills_exist_and_when_to_read_each() -> None:
    prompt = bb_instructions(None)
    [section] = re.findall(r"^<skills>\n(.*?)\n</skills>$", prompt, re.M | re.S)
    assert "skaz_skill_read" in section and "SKAZ has skills" in section
    for item in own_skills():
        assert f"- {item.id}: {item.when}" in section
        assert item.text not in prompt
    # A folder chat has no wiki tools, so nothing points at their rules.
    assert "- wiki:" not in bb_instructions(None, allow_wiki_edits=False)
    assert "{own_skills}" not in prompt


def test_the_rules_that_left_the_prompt_are_in_the_skills() -> None:
    prompt = bb_instructions(None)
    for skill_id, words in ((VISUALS, "```mermaid"), (STUDY, "skaz_study_make_test"), (WIKI, "Allow or Deny"),
                            (SETUP, "skaz_mcp_propose")):
        item = own_skill(skill_id)
        assert item is not None and words in item.text and "{{" not in item.text
    visuals = own_skill(VISUALS)
    assert visuals is not None and canvas.PROMPT_EXAMPLE in visuals.text
    assert canvas.PROMPT_EXAMPLE not in prompt and "LaTeX" in prompt


def test_a_skill_names_only_tools_that_exist() -> None:
    from skaz.knowledge.mcp.bb_setup_mode import OPEN_TOOLS
    from skaz.knowledge.permissions.wiki_tools import WIKI_TOOL_NAMES
    from skaz.knowledge.study.tools import BB_STUDY_TOOL_NAMES

    known = {*TOOL_NAMES, *OPEN_TOOLS, *WIKI_TOOL_NAMES, *BB_STUDY_TOOL_NAMES, "skaz_calculate"}
    for item in own_skills():
        assert set(re.findall(r"skaz_[a-z_]+", item.text)) <= known, item.id


def test_the_formats_in_the_study_skill_are_the_real_ones() -> None:
    """Some agents load a tool's schema late and call it from this text alone."""
    from skaz.knowledge.study.plan import PlanTestArgs
    from skaz.knowledge.study.tools import MakeDeckArgs, MakeTestArgs

    item = own_skill(STUDY)
    assert item is not None
    shown = dict(re.findall(r"^- (skaz_study_\w+): (\{.*\})$", item.text, re.M))
    for name, model in (("skaz_study_plan_test", PlanTestArgs), ("skaz_study_make_deck", MakeDeckArgs),
                        ("skaz_study_make_test", MakeTestArgs)):
        model.model_validate(json.loads(shown.pop(name)))
    assert not shown


async def test_a_guessed_format_is_answered_with_the_real_one(chat: Chat) -> None:  # noqa: F811
    await chat.says("one", "Нужны карточки")
    guessed = await chat.call("skaz_study_make_deck", title="Deck", cards=[{"front": "Q", "back": "A"}])
    told = guessed["content"][0]["text"]
    assert guessed["isError"] and "cards.0.question: Field required" in told
    schema = json.loads(told.partition("in this format: ")[2])
    assert {"question", "answer", "citations"} <= set(schema["properties"]["cards"]["items"]["properties"])
    # A wrong value in the right format needs no format.
    empty = await chat.call("skaz_study_make_deck", title="", cards=[{"question": "Q", "answer": "A"}])
    assert empty["isError"] and "in this format" not in empty["content"][0]["text"]


async def test_the_agent_reads_a_whole_skill_in_one_call(chat: Chat) -> None:  # noqa: F811
    await chat.says("one", "Нарисуй схему, как работает TCP")
    listed = await chat.data("skaz_skill_read")
    assert [row["id"] for row in listed["skills"]] == [item.id for item in own_skills()]
    for item in own_skills():
        result = await chat.call("skaz_skill_read", skill_id=item.id)
        text = result["content"][0]["text"]
        assert not result.get("isError") and len(text.encode()) < SAFE_RESULT, (item.id, len(text.encode()))
        read = json.loads(text)
        assert read["instructions"] == item.text and read["source"] == "SKAZ"
        assert ("catalog" in read) == (item.id == VISUALS)
    catalog = (await chat.data("skaz_skill_read", skill_id=VISUALS))["catalog"]
    assert {"Chart", "Table"} <= set(catalog["canvas"]["components"])
    assert [block["name"] for block in catalog["blocks"]] == ["self_check"]
    settings = (await chat.client.get(TOOLS, headers=MAIN)).json()["skills"]
    assert not {row["id"] for row in settings} & {item.id for item in own_skills()}
