"""The chat prompt is versioned: its full text per version is kept next to the code, with a changelog."""
from __future__ import annotations

import re
from pathlib import Path

from skaz.knowledge.chats import context
from skaz.knowledge.chats.context import (
    BB_REPLY_CHECK,
    PROMPT_VERSION,
    REPLY_CHECK,
    VERSION_MARKER,
    bb_instructions,
    instructions,
)

PROMPTS = Path(context.__file__).parent / "prompts"


def test_the_prompt_matches_the_snapshot_of_its_version() -> None:
    saved = (PROMPTS / f"{PROMPT_VERSION}.md").read_text(encoding="utf-8")
    assert saved == context.prompt_snapshot(), (
        "The chat prompt changed: raise PROMPT_VERSION in chats/context.py, save prompt_snapshot() as "
        "chats/prompts/<new version>.md and describe the change in chats/prompts/CHANGELOG.md.")


def test_every_version_has_its_text_and_a_changelog_entry() -> None:
    number = int(PROMPT_VERSION.removeprefix("chat-v"))
    changelog = (PROMPTS / "CHANGELOG.md").read_text(encoding="utf-8")
    for n in range(1, number + 1):
        assert (PROMPTS / f"chat-v{n}.md").read_text(encoding="utf-8").startswith(f"# chat-v{n}\n")
        assert re.search(rf"^## chat-v{n} ", changelog, re.M), n
    assert not (PROMPTS / f"chat-v{number + 1}.md").exists()


def test_both_prompts_carry_the_version_marker_first() -> None:
    assert bb_instructions(None).startswith(VERSION_MARKER + "\n\n<role>")
    assert instructions(None).startswith(VERSION_MARKER + "\n\n<role>")


def test_both_prompts_forbid_searching_for_an_expected_answer() -> None:
    """Current chats use the compact BB rules. A rule added only to the older prompt never reaches them."""
    for rules in (bb_instructions(None), instructions(None)):
        assert "Look things up before estimating." in rules
        assert "One sufficient source is enough." in rules
        assert "{found_evidence}" not in rules


def test_the_agent_never_talks_about_its_tools() -> None:
    for rules in (bb_instructions(None), instructions(None)):
        assert rules.count("<plain_words>") == 1 and "{plain_words}" not in rules
        assert "Never name SKAZ's tools, their parameters, internal ids" in rules
    # The reminder goes with every message, so it also reaches chats that keep an older version.
    for reminder in (BB_REPLY_CHECK, REPLY_CHECK):
        assert "Never name SKAZ's tools or describe calls to them" in reminder
