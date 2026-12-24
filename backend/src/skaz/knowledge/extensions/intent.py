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

# -- a message that asks to install or to connect --------------------------------------

#: Words that mean a setup by themselves when a link stands next to them.
_STRONG = (r"(?:установ(?:и|ите|ить|им)|поставь(?:те)?|поставить|подключи(?:те|ть|м)?|настрой(?:те)?|"
           r"настроить|подсоедини(?:те|ть)?|install|set ?up|connect|configure|hook up)")
#: Words with many other meanings. They need a skill or a connection as their object.
_WEAK = (r"(?:добавь(?:те)?|добавить|скачай(?:те)?|скачать|загрузи(?:те|ть)?|возьми(?:те)?|подтяни|"
         r"включи(?:те|ть)?|сделай(?:те)?|add|download|get|fetch|enable|use)")
#: What is installed or connected. Also found inside a link, as in github.com/acme/notes-mcp-server.
_THING = (r"(?:skills?|скилл?\w*|навык\w*|mcp\w*|мсп|плагин\w*|plug-?ins?|коннектор\w*|connectors?|"
          r"интеграци\w+|integrations?)")
#: The library's own words: "add this article about MCP" is not a setup.
_LIBRARY = (r"(?:материал\w*|стать\w+|стат(?:ей|ьи)|книг\w*|документ\w*|страниц\w*|вики|конспект\w*|"
            r"заметк\w*|лекци\w*|видео|тест\w*|карточк\w*|вопрос\w*|раздел\w*|абзац\w*|таблиц\w*|пример\w*|схем\w*|"
            r"materials?|articles?|papers?|books?|pages?|wiki|notes? (?:about|on)|tests?|flashcards?|quiz\w*|"
            r"sections?|paragraphs?|tables?|examples?)")
_URL = r"(?:https?://|(?<![\w.])(?:www\.)?github\.com/)\S+"
_ACTION = re.compile(rf"(?<![\w-])(?P<verb>{_STRONG}|{_WEAK})(?![\w-])", re.I)
_STRONG_WORD = re.compile(_STRONG, re.I)
_THING_WORD = re.compile(rf"(?<![^\W_]){_THING}(?![^\W_])", re.I)
#: "Connect my notes through MCP": the library's word is what gets connected.
_THROUGH = re.compile(rf"(?<!\w)(?:через|по|via|through|over|using)\s+(?:\w+\s+)?{_THING}(?![^\W_])", re.I)
_LIBRARY_WORD = re.compile(rf"(?<!\w){_LIBRARY}(?!\w)", re.I)
_LINK = re.compile(_URL, re.I)
_NOT_ASKED = re.compile(
    r"(?<!\w)(?:не|как|зачем|почему|можно ли|стоит ли|нужно ли|что будет,? если|когда|"
    r"do not|don['’]?t|never|how (?:to|do|can|does)|why|should i|what happens (?:if|when)|when)"
    r"(?:\s+\w+){0,3}\s*$", re.I)
#: A message that is only this link is a request too: there is nothing else to do with it.
_ONLY_SOURCE = re.compile(r"https?://\S+?(?:/SKILL\.md|/mcp/?)(?:\?\S*)?", re.I)
#: "Установи причину" asks to find something out.
_FIND_OUT = re.compile(r"\s+(?:\w+\s+)?(?:причин|соответств|связ|поряд|значени|факт|дат[уы]|автор|источник|"
                       r"срок|кто|что|где|когда|почему|какой|какая|какие)", re.I)
#: "… и установи его": the object stands before the verb.
_NOTHING_AFTER = re.compile(r"\W*(?:(?:его|её|ее|их|это|этот|эту|мне|себе|пожалуйста|пж|плиз|сюда|it|"
                            r"this|them|please|here|now|for me)\W*)*", re.I)
_EDGE = 600
_AFTER = 120


def _asks(text: str) -> bool:
    for action in _ACTION.finditer(text):
        if _NOT_ASKED.search(text[max(0, action.start() - 40):action.start()]):
            continue
        strong = _STRONG_WORD.fullmatch(action["verb"]) is not None
        if strong and _FIND_OUT.match(text, action.end()):
            continue
        rest = re.split(r"[.!?\n](?=\s|$)", text[action.end():action.end() + 4 * _AFTER], maxsplit=1)[0]
        link = _LINK.search(rest)
        words = rest[:link.start()] if link else rest[:_AFTER]
        thing = _THING_WORD.search(rest[:_AFTER] if link is None else words + " " + link[0])
        other = _LIBRARY_WORD.search(words)
        if thing and not (other and other.start() < thing.start()):
            return True
        if strong and _THROUGH.search(words):
            return True
        if strong and link and (not other or _THING_WORD.search(link[0])):
            return True
        before = text[max(0, action.start() - 2 * _AFTER):action.start()]
        if strong and _NOTHING_AFTER.fullmatch(rest) and (_LINK.search(before) or _THING_WORD.search(before)):
            return True
    return False


def setup_request(text: str, *, has_file: bool = False) -> bool:
    """Whether the message asks to install a skill or to set up a connection.

    A miss is not a leak: the first call of a setup tool turns the same mode on. A false alarm costs the user
    one answer without the library, so a question about MCP or a material on it must not match.
    """
    stripped = text.strip()
    if _ONLY_SOURCE.fullmatch(stripped):
        return True
    # A pasted manual can have "install" anywhere. The request itself stands before or after it.
    parts = [stripped] if len(stripped) <= 2 * _EDGE else [stripped[:_EDGE], stripped[-_EDGE:]]
    if any(_asks(part) for part in parts):
        return True
    return has_file and len(stripped) < 200 and re.search(
        rf"(?:{_STRONG})(?:\s+\w+){{0,3}}\s*[.!]?$|^{_THING}[.!]?$", stripped, re.I) is not None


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
