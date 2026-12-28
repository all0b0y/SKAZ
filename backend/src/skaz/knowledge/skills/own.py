"""SKAZ's own skills: rules for one kind of work, read by the agent when it needs them.

They ship with the app, are always on and never appear in Settings. The chat prompt lists them with the
moment to read each one, so the rules of a test or a canvas do not travel with every question. The text
arrives as a tool result at the end of the conversation and never changes the cached beginning of a chat.
"""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from typing import Any

from . import SKILLS_DIR

VISUALS, STUDY, WIKI, FILES, SETUP = "visuals", "study", "wiki", "files", "setup"
_IDS = (VISUALS, STUDY, WIKI, FILES, SETUP)


@dataclass(frozen=True)
class OwnSkill:
    id: str
    name: str
    #: When to read it, as the chat prompt says it.
    when: str
    text: str


def _values() -> dict[str, str]:
    from ..chats.canvas_rules import canvas_rules
    from ..ingest.checks import MIN_QUOTE_CHARS
    from ..study.wording import RULE

    return {
        "canvas": canvas_rules(
            "The component, function and self_check schemas are in `catalog` of this result."),
        "wording": RULE.strip(),
        "min_quote": str(MIN_QUOTE_CHARS),
    }


def _load(skill_id: str, values: dict[str, str]) -> OwnSkill:
    raw = (SKILLS_DIR / "own" / skill_id / "SKILL.md").read_text(encoding="utf-8")
    _, front, text = raw.split("---\n", 2)
    fields = dict(line.split(": ", 1) for line in front.splitlines())
    for key, value in values.items():
        text = text.replace("{{" + key + "}}", value)
    return OwnSkill(skill_id, fields["name"], fields["description"], text.strip())


@lru_cache(maxsize=1)
def own_skills() -> tuple[OwnSkill, ...]:
    values = _values()
    return tuple(_load(skill_id, values) for skill_id in _IDS)


def own_skill(skill_id: str) -> OwnSkill | None:
    return next((item for item in own_skills() if item.id == skill_id), None)


def catalog_for(skill_id: str) -> dict[str, Any]:
    """Schemas a skill needs right away, so that reading it is the only call before the work."""
    if skill_id != VISUALS:
        return {}
    from ..agents.tools import block_catalog

    return {"catalog": block_catalog()}


def index(*, wiki_edits: bool) -> str:
    """The list in the chat prompt. A chat without wiki tools does not hear about their rules."""
    return "\n".join(f"- {item.id}: {item.when}" for item in own_skills()
                     if wiki_edits or item.id != WIKI)
