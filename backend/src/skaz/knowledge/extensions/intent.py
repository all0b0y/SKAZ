"""Only explicit setup actions belong to the tool settings flow."""
from __future__ import annotations

import re
from typing import Literal

_SETUP = re.compile(
    r"^(?:(?:please|пожалуйста)[, ]+)?(?:turn (?:on|off)|enable|disable|switch (?:on|off)|"
    r"включи|выключи|отключи|активируй|деактивируй|установи|добавь|подключи|удали|"
    r"install|add|connect|remove)\b", re.I,
)

_ADDS = re.compile(
    r"^(?:(?:please|пожалуйста)[, ]+)?(?:установи|добавь|подключи|install|add|connect)\b", re.I)
#: The tool that can do it in the chat, after the user's decision on its card.
SETUP_TOOLS = {"skill": "skaz_skill_install", "mcp": "skaz_mcp_propose"}


def setup_tool(text: str) -> str | None:
    """Adding a skill or a connection works in the chat. Switching off and removing stay in Settings."""
    return SETUP_TOOLS.get(tool_settings_intent(text) or "") if _ADDS.match(text.strip()) else None


def tool_settings_intent(text: str) -> Literal["humanizer", "skill", "mcp"] | None:
    if not _SETUP.match(text.strip()):
        return None
    if re.search(r"\bhumanizer\b", text, re.I):
        return "humanizer"
    if re.search(r"\bmcp\b", text, re.I):
        return "mcp"
    if re.search(r"\b(?:skills?|навык\w*|скилл?\w*)\b", text, re.I):
        return "skill"
    return None
