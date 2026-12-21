"""Only explicit setup actions belong to the tool settings flow."""
from __future__ import annotations

import re
from typing import Literal

_SETUP = re.compile(
    r"^(?:(?:please|пожалуйста)[, ]+)?(?:turn (?:on|off)|enable|disable|switch (?:on|off)|"
    r"включи|выключи|отключи|активируй|деактивируй|установи|добавь|подключи|удали|"
    r"install|add|connect|remove)\b", re.I,
)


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
