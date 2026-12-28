"""Only explicit setup actions belong to the tool settings flow."""
from __future__ import annotations

import re
from typing import Literal

from ..quoted_words import REPORTED_BEFORE, quoted_words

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
           r"настроить|(?:установ|постав|подключ|настро)и(?:шь|те)|подсоедини(?:те|ть)?|"
           r"install|set up|connect|configure|hook up)")
#: Words with many other meanings. They need a skill or a connection as their object.
_WEAK = (r"(?:добавь(?:те)?|добавить|скачай(?:те)?|скачать|загрузи(?:те|ть)?|подтяни|"
         r"добав(?:ишь|ите)|add|download)")
#: What is installed or connected. Also found inside a link, as in github.com/acme/notes-mcp-server.
_THING = (r"(?:skills?|скилл?\w*|навык\w*|mcp\w*|мсп|плагин\w*|plug-?ins?|коннектор\w*|connectors?|"
          r"интеграци\w+|integrations?|add-?ons?|подключени[ея])")
#: The library's own words: "add this article about MCP" is not a setup.
_LIBRARY = (r"(?:материал\w*|стать\w+|стат(?:ей|ьи)|книг\w*|документ\w*|страниц\w*|вики|конспект\w*|"
            r"заметк\w*|лекци\w*|видео|тест\w*|карточк\w*|вопрос\w*|раздел\w*|абзац\w*|таблиц\w*|пример\w*|схем\w*|"
            r"materials?|articles?|papers?|books?|pages?|wiki|notes? (?:about|on)|tests?|flashcards?|quiz\w*|"
            r"sections?|paragraphs?|tables?|examples?|glossar\w*|reports?|headings?|terms?|"
            r"sentences?|words?|dictionar\w*|definitions?|словар\w*|слов[оауе]|определени\w*|"
            r"отч[её]т\w*|оглавлени\w*|глоссари\w*|спис\w*|термин\w*|заголов\w*)")
_URL = r"(?:https?://|(?<![\w.])(?:www\.)?github\.com/)\S+"
_ACTION = re.compile(rf"(?<![\w-])(?P<verb>{_STRONG}|{_WEAK})(?![\w-])", re.I)
_STRONG_WORD = re.compile(_STRONG, re.I)
_THING_WORD = re.compile(rf"(?<![^\W_]){_THING}(?![^\W_])", re.I)
#: "Connect my notes through MCP": the library's word is what gets connected.
_THROUGH = re.compile(rf"(?<!\w)(?:через|по|via|through|over|using)\s+(?:\w+\s+)?{_THING}(?![^\W_])", re.I)
_LIBRARY_WORD = re.compile(rf"(?<!\w){_LIBRARY}(?!\w)", re.I)
_LINK = re.compile(_URL, re.I)
_NOT_ASKED = re.compile(
    r"(?<!\w)(?:не(?! мог(?:ли|ла)? бы)|как|зачем|почему|можно ли|стоит ли|нужно ли|что будет,? если|когда|"
    r"do not|before i|if i|(?:can|could|may|would|should|shall|must) i|"
    r"don['’]?t|never|"
    r"(?:is|would|could|will|should) it(?: be)?|is there|how|why|where|whether|what happens (?:if|when)|when|"
    r"возможно ли|безопасно ли|где|(?<!можешь )(?<!можете )(?<!сможешь )(?<!сможете )ли)"
    r"(?:\s+\w+){0,3}\s*$", re.I)
#: A message that is only this link is a request too: there is nothing else to do with it.
_ONLY_SOURCE = re.compile(r"https?://\S+?(?:/SKILL\.md|/mcp/?)(?:\?\S*)?", re.I)
#: "Установи причину" asks to find something out.
_FIND_OUT = re.compile(r"\s+(?:\w+\s+)?(?:причин|соответств|связ|поряд|значени|факт|дат[уы]|автор|источник|"
                       r"срок|кто|что|где|когда|почему|какой|какая|какие)", re.I)
#: "… и установи его": the object stands before the verb.
_NOTHING_AFTER = re.compile(r"\W*(?:(?:его|её|ее|их|это|этот|эту|мне|себе|пожалуйста|пж|плиз|сюда|it|"
                            r"this|them|please|here|now|for me)\W*)*", re.I)
_META = re.compile(
    r"\b(?:перевед\w*|перевести|перевод\w*|объясн\w*|исправ\w*|перефраз\w*|отредактир\w*|"
    r"формулиров\w*|предложени\w*|фраз\w*|орфограф\w*|опечат\w*|цитат\w*|"
    r"translat\w*|explain|edit|copyedit|rephrase|rewrite|proofread|sentence|phrase|wording|quote)\b", re.I)
_WANT = re.compile(r"\b(?:get|(?:could|can|would|will) you have|i(?:['’]d| would)? (?:like|need|want)|"
                   r"мне нужно|хочу)\b", re.I)
_PASSIVE = re.compile(r"\b(?:installed|connected|configured|set up)\b", re.I)
_VIA = re.compile(r"\b(?:через|посредством|об|про|из|about|through|via|using|from|of|on)\b", re.I)
_IN_USE = re.compile(
    r"\b(?:через|с помощью|посредством|via|through|using|with)\s+(?:\w+\s+){0,3}"
    r"(?:подключ[её]нн\w*|установленн\w*|настроенн\w*|connected|installed|configured|existing)\b", re.I)
_TOPIC = re.compile(
    # A document's subject can itself contain a preposition. Match it before a possible location.
    r"\b(?:article|document|paragraph|chapter|essay|note|report|presentation|slide|list|guide|tutorial|"
    r"текст\w*|глав\w*|доклад\w*|реферат\w*|слайд\w*|презентаци\w*|инструкци\w*)"
    r"(?:s?\s+on|\s+(?:of|for|по))\b|"
    r"\b\w+\s+(?:about|(?P<on>on)|regarding|concerning|про|о(?:бо?)?|насч[её]т)\b", re.I)
# In "on <place> via/to <target>" the target has its own preposition. A question clause
# or gerund after "on" can contain the same prepositions within the topic.
_PLACE = re.compile(
    r"\s+(?!(?:how|what|where|when|why|whether|which|\w+ing)\b)"
    r"(?:\S+\s+)+(?:via|through|over|using|to|with|as|into|from)\b", re.I)
_SINGLE_QUOTE = re.compile(r"(?<!\w)['‘][^'’\n]*['’](?!\w)")
_EDGE = 600
_AFTER = 120


def _asks(text: str, has_file: bool) -> bool:
    # Ignore quoted actions, leaving the verb outside a quoted name intact.
    links = list(_LINK.finditer(text))
    excluded = [*links, *_SINGLE_QUOTE.finditer(text)]

    def quoted(at: int) -> bool:
        return bool(quoted_words(text, at)) or any(span.start() <= at < span.end() for span in excluded)

    def indirect(prefix: str, offset: int, *, weak: bool = False) -> bool:
        # A colon can end an explanation only before the name, and outside quotes.
        start = max((m.end() for m in re.finditer(":", prefix) if not quoted(offset + m.start())), default=0)
        if weak and _VIA.search(prefix, start):
            return True
        return any(
            not quoted(offset + m.start()) and not (m["on"] and _PLACE.match(prefix, m.end()))
            for m in _TOPIC.finditer(prefix, start)
        )

    for action in _ACTION.finditer(text):
        if quoted(action.start()):
            continue
        before = text[max(0, action.start() - 2 * _AFTER):action.start()]
        clause = re.split(r"[.!?;\n](?:\s|$)", before)[-1]
        if _NOT_ASKED.search(clause) or _META.search(clause) or REPORTED_BEFORE.search(clause):
            continue
        strong = _STRONG_WORD.fullmatch(action["verb"]) is not None
        if strong and _FIND_OUT.match(text, action.end()):
            continue
        rest = re.split(r"[.!?\n](?=\s|$)", text[action.end():action.end() + 4 * _AFTER], maxsplit=1)[0]
        link = _LINK.search(rest)
        words = rest[:link.start()] if link else rest[:_AFTER]
        thing = _THING_WORD.search(words + (" " + link[0] if link else ""))
        other = next((m for m in _LIBRARY_WORD.finditer(words) if not quoted(action.end() + m.start())), None)
        prefix = words[:thing.start()] if thing else words
        if _IN_USE.search(clause + words) or indirect(prefix, action.end(), weak=not strong):
            continue
        if strong and _THROUGH.search(words):
            return True
        if strong and link and _THING_WORD.search(link[0]) and not _VIA.search(words):
            return True
        if other and (not thing or other.start() < thing.start()
                      or re.search(r"\b(?:в|во|к|на|into|to|in)\s+(?:\w+\s+){0,2}$",
                                   words[:other.start()], re.I)):
            continue
        if thing:
            return True
        if strong and (link or has_file or _LINK.search(before) or
                       (_NOTHING_AFTER.fullmatch(rest) and _THING_WORD.search(before))):
            return True
    # A desired end state can express a request without an imperative.
    for want in _WANT.finditer(text):
        if (quoted(want.start()) or _META.search(text[:want.start()])
                or _NOT_ASKED.search(text[:want.start()])):
            continue
        tail = re.split(r"[.!?\n](?=\s|$)", text[want.end():], maxsplit=1)[0]
        if re.search(r"\b(?:use|using|from|via|through|already)\b", tail, re.I):
            continue
        if (thing := _THING_WORD.search(tail)) and indirect(tail[:thing.start()], want.end()):
            continue
        if ((state := _PASSIVE.search(tail)) and not re.search(r"\b(?:not|already|не|уже)\b", tail, re.I)
                and (has_file or links or _THING_WORD.search(tail[:state.start()]))):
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
    return any(_asks(part, has_file) for part in parts)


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
