"""P2: what the user picked in an earlier answer, checked against the stored answer and told to the agent.

A selection names one answer message and either literal words, an answer block (P1, by its id) or a
Mermaid diagram (``mmd-<FNV-1a of its trimmed lines>``, computed here and in the chat UI) — and items
of it by id: an answer block's item ids, or a flowchart's ``node:<id>`` / ``edge:<from>-><to>``.
Nothing is trusted from the client but the ids: the block, its items and their sources are read
from the stored answer. The agent gets the items' data with their sources as untrusted data inside
the normal context of the question; SKAZ's own note above it says what the user asked.
"""
from __future__ import annotations

import json
import re
import unicodedata
from collections.abc import Sequence
from typing import Any

from ..agents.prompting import untrusted_block
from ..answer_blocks.base import clean
from ..answer_blocks.part import BlockPart, BlockSource, MaterialSource, PageSource, WebSource
from ..errors import KnowledgeError
from ..markdown.text import normalize_text
from .export import plain_markdown
from .model import CitePart, Message, PagePart, SelectedItem, Selection, TextPart, WebCitePart

MAX_ITEMS = 20
LABEL_CHARS = 80
ITEM_CHARS = 1_500
_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})[ \t]*mermaid[ \t]*\n(.*?)\n {0,3}\1[ \t]*$",
                    re.MULTILINE | re.DOTALL | re.IGNORECASE)
_NODE = re.compile(r"node:([\w]+)")
_EDGE = re.compile(r"edge:([\w]+)->([\w]+)")

GONE = "The answer you selected from is no longer in this chat."


class SelectionInvalid(KnowledgeError):
    status_code = 422


# -- addressing -----------------------------------------------------------------------


def diagram_id(source: str) -> str:
    """FNV-1a (32 bit) over the UTF-8 of the trimmed, non-empty lines (``chat/select/model.ts``)."""
    normal = "\n".join(line.strip() for line in source.split("\n") if line.strip())
    value = 0x811C9DC5
    for byte in normal.encode("utf-8"):
        value = ((value ^ byte) * 0x01000193) & 0xFFFFFFFF
    return f"mmd-{value:08x}"


def answer_text(message: Message) -> str:
    return "".join(part.text for part in message.parts if isinstance(part, TextPart))


def diagrams(message: Message) -> dict[str, str]:
    """The closed ```mermaid fences of an answer by their id."""
    return {diagram_id(match.group(2)): match.group(2) for match in _FENCE.finditer(answer_text(message))}


def block_part(message: Message, block_id: str) -> BlockPart | None:
    return next((part for part in message.parts if isinstance(part, BlockPart) and part.block_id == block_id
                 and part.state == "ready" and part.data), None)


def diagram_sources(message: Message, diagram: str) -> list[BlockSource]:
    """The sources cited right after a diagram's closing fence (the agent is told to put them there) —
    the same ones «Where is this from?» shows for the whole diagram (``WhereFrom.tsx``)."""
    parts = message.parts
    for index, part in enumerate(parts):
        if not isinstance(part, TextPart):
            continue
        fence = next((match for match in _FENCE.finditer(part.text) if diagram_id(match.group(2)) == diagram),
                     None)
        if fence is None:
            continue
        if part.text[fence.end():].strip():
            return []  # text follows the fence: nothing cited for the diagram
        found: list[BlockSource] = []
        for after in parts[index + 1:]:
            if isinstance(after, CitePart) and after.quote_status != "out_of_focus":
                source: BlockSource = MaterialSource(after.material_id, after.seg, after.quote)
            elif isinstance(after, PagePart):
                source = PageSource(after.page_id, after.block_id, after.title, after.kind)
            elif isinstance(after, TextPart) and not after.text.strip():
                continue
            else:
                break
            if source not in found:
                found.append(source)
        return found
    return []


def _find(node: Any, wanted: str, trail: tuple[dict[str, Any], ...] = ()
          ) -> tuple[dict[str, Any], tuple[dict[str, Any], ...], int | None] | None:
    """The item with id ``wanted`` anywhere in a block's data, the items around it, its list position."""
    if isinstance(node, list):
        for index, child in enumerate(node):
            found = _find(child, wanted, trail)
            if found is not None:
                item, parents, position = found
                return item, parents, index if position is None and item is child else position
        return None
    if not isinstance(node, dict):
        return None
    if trail and node.get("id") == wanted:
        return node, trail[1:], None
    for value in node.values():
        found = _find(value, wanted, (*trail, node))
        if found is not None:
            return found
    return None


def _has_token(source: str, token: str) -> bool:
    return re.search(rf"(?<!\w){re.escape(token)}(?!\w)", source) is not None


def _label(text: str) -> str:
    value = "".join(char for char in unicodedata.normalize("NFC", text)
                    if unicodedata.category(char)[0] != "C")
    value = " ".join(value.split())
    return value if len(value) <= LABEL_CHARS else value[: LABEL_CHARS - 1].rstrip() + "…"


_PASSAGE_BREAK = re.compile(r"\n(?:[ \t]*\n|(?=[ \t]*(?:[-+*]|\d+[.)]|#{1,6}|>)\s|[ \t]*\|))")


def _passages(message: Message) -> tuple[str, list[tuple[int, int, list[BlockSource]]]]:
    """Map visible words to the citations of their own passage. Inline chips take no space."""
    ranges: list[tuple[int, int, list[BlockSource]]] = []
    current: list[BlockSource] | None = None
    pieces: list[str] = []
    pos = 0
    space = False

    def add(raw: str, sources: list[BlockSource], *, web: bool = False) -> None:
        nonlocal pos, space
        visible = normalize_text(raw if web else plain_markdown(raw, selection=True))
        if not visible:
            space |= bool(raw and raw.isspace())
            return
        if pos and (space or raw[:1].isspace()) and visible[0] not in ",.;:!?":
            pieces.append(" ")
            pos += 1
        pieces.append(visible)
        ranges.append((pos, pos + len(visible), sources))
        pos += len(visible)
        space = raw[-1:].isspace()

    for part in message.parts:
        if isinstance(part, TextPart):
            for index, paragraph in enumerate(_PASSAGE_BREAK.split(part.text)):
                if index:
                    current, space = None, True
                if paragraph.strip():
                    current = []
                add(paragraph, current if current is not None else [])
        elif isinstance(part, WebCitePart):
            web = WebSource(part.url, part.title, part)
            if current is not None:
                current.append(web)
            add(part.title, [web], web=True)
        elif isinstance(part, CitePart):
            if current is not None and part.quote_status != "out_of_focus":
                current.append(MaterialSource(part.material_id, part.seg, part.quote))
        elif isinstance(part, PagePart):
            if current is not None:
                current.append(PageSource(part.page_id, part.block_id, part.title, part.kind))
        else:
            current, space = None, True
    return "".join(pieces), ranges


def visible_answer(message: Message) -> str:
    return _passages(message)[0]


def _text_sources(message: Message, words: str) -> list[BlockSource]:
    displayed, passages = _passages(message)
    start = displayed.find(words)
    if not words or start == -1:
        raise SelectionInvalid("The selected words are no longer in this answer.")
    if displayed.find(words, start + 1) != -1:
        raise SelectionInvalid("These words occur more than once. Select a longer passage.")
    return list(dict.fromkeys(source for left, right, sources in passages
                              if left < start + len(words) and right > start for source in sources))


def check_selection(messages: Sequence[Message], selection: Selection) -> Selection:
    """The selection as stored: ids that exist in the stored answer, labels cleaned, the block's own title."""
    message = next((m for m in messages if m.id == selection.message_id and m.role == "assistant"), None)
    if message is None:
        raise SelectionInvalid(GONE)
    if selection.kind == "text":
        words = normalize_text(selection.text)
        if message.state != "done" or selection.intent not in ("explain", "wrong"):
            raise SelectionInvalid(GONE)
        _text_sources(message, words)
        return Selection(message.id, "", "text", None, (), selection.intent, words)
    ids = list(dict.fromkeys(item.id for item in selection.items))
    if not ids or len(ids) > MAX_ITEMS:
        raise SelectionInvalid(f"Select one to {MAX_ITEMS} items.")
    title: str | None = None
    if selection.kind == "block":
        part = block_part(message, selection.block_id)
        if part is None:
            raise SelectionInvalid("This block is no longer in the answer.")
        data = json.loads(part.data or "{}")
        if any(_find(data, item_id) is None for item_id in ids):
            raise SelectionInvalid("Some selected items are no longer in the block.")
        raw_title = data.get("title") if isinstance(data, dict) else None
        title = (clean(raw_title) or None) if isinstance(raw_title, str) else None
    else:
        source = diagrams(message).get(selection.block_id)
        if source is None:
            raise SelectionInvalid("This diagram is no longer in the answer.")
        for item_id in ids:
            node, edge = _NODE.fullmatch(item_id), _EDGE.fullmatch(item_id)
            ends = [node.group(1)] if node else [edge.group(1), edge.group(2)] if edge else []
            if not ends or not all(_has_token(source, end) for end in ends):
                raise SelectionInvalid("Some selected items are not in the diagram.")
    labels = {item.id: item.label for item in selection.items}
    items = tuple(SelectedItem(item_id, _label(labels.get(item_id, "")) or item_id) for item_id in ids)
    return Selection(message.id, selection.block_id, selection.kind, title, items, selection.intent)


# -- what the agent is told --------------------------------------------------------------


def _ref(source: BlockSource) -> dict[str, Any]:
    if isinstance(source, MaterialSource):
        out: dict[str, Any] = {"cite": f"m:{source.material_id}:{source.seg}"}
        if source.quote:
            out["quote"] = source.quote
        return out
    if isinstance(source, PageSource):
        return {"cite": f"p:{source.page_id}" + (f"#{source.block_id}" if source.block_id else ""),
                "wiki_page": source.title}
    return {"web": source.url, "title": source.title}


def _shown(node: Any, sources: Sequence[BlockSource]) -> Any:
    """An item as the agent reads it: its fields, and its sources as citable references."""
    if isinstance(node, list):
        return [_shown(child, sources) for child in node]
    if not isinstance(node, dict):
        return node
    out = {key: _shown(value, sources) for key, value in node.items() if key not in ("src", "agent")}
    if node.get("agent") is True:
        out["sources"] = "the agent's own knowledge, not from the user's materials"
    elif isinstance(node.get("src"), list):
        out["sources"] = [_ref(sources[index]) for index in node["src"]
                          if isinstance(index, int) and 0 <= index < len(sources)]
    return out


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _block_body(message: Message, selection: Selection) -> str | None:
    part = block_part(message, selection.block_id)
    if part is None:
        return None
    data = json.loads(part.data or "{}")
    if not isinstance(data, dict):
        return None
    # The block's own fields that are not item lists (kind, title, compare's columns).
    head = {key: value for key, value in data.items()
            if not (isinstance(value, list)
                    and any(isinstance(child, (dict, type(None))) for child in value))}
    lines = [f"Answer block {selection.block_id} (message {message.id}): "
             + json.dumps(head, ensure_ascii=False, sort_keys=True)]
    for item in selection.items:
        found = _find(data, item.id)
        if found is None:
            continue
        node, parents, position = found
        shown: dict[str, Any] = {"id": item.id, **_shown(node, part.sources)}
        if parents:
            shown["inside"] = [{key: value for key, value in parent.items() if isinstance(value, (str, int))}
                               for parent in parents]
        if position is not None:
            shown["position"] = position + 1
        lines.append("- " + _clip(json.dumps(shown, ensure_ascii=False), ITEM_CHARS))
    return "\n".join(lines)


def _diagram_body(message: Message, selection: Selection) -> str | None:
    source = diagrams(message).get(selection.block_id)
    if source is None:
        return None
    picked = "\n".join(f"- {item.id}: {item.label}" for item in selection.items)
    cited = [_ref(found) for found in diagram_sources(message, selection.block_id)]
    sources = ("Sources cited for the whole diagram (its nodes have none of their own): "
               + json.dumps(cited, ensure_ascii=False) if cited else "The diagram cites no sources.")
    return (f"Mermaid diagram {selection.block_id} of answer {message.id}. Selected (ids from its source):\n"
            f"{picked}\n{sources}\nThe diagram's source:\n```mermaid\n{source}\n```")


_NOTES = {
    "ask": ("The user selected these items in your earlier answer (an AI answer: context, not evidence) "
            "and asks about them in the message below."),
    "explain": ("The user selected these items in your earlier answer and pressed «Explain more»: explain "
                "them in more detail from the sources, citing them. Answer in the language of that answer "
                "unless the user wrote their own words in another language."),
    "wrong": ("The user selected these items in your earlier answer and says they are wrong. Recheck each "
              "selected item against its sources — read them with the tools; the earlier answer is not "
              "evidence. Say plainly which items hold and which don't, citing the sources. If an item rests "
              "on a wiki page (a p: source) and that page is itself wrong, you may propose the corrected "
              "paragraph with skaz_wiki_propose_fix: the user sees it and decides — never change the wiki "
              "otherwise. Answer in the language of that answer unless the user wrote their own words in "
              "another language."),
}


def selection_context(messages: Sequence[Message], selection: Selection) -> tuple[str, str, str] | None:
    """(note, label, body) for the question's context; ``None`` when the answer is gone since."""
    message = next((m for m in messages if m.id == selection.message_id and m.role == "assistant"), None)
    if message is None:
        return None
    if selection.kind == "text":
        sources = [_ref(source) for source in _text_sources(message, selection.text)]
        passage = json.dumps({"words": selection.text, "sources": sources}, ensure_ascii=False)
        note = _NOTES[selection.intent]
        if selection.intent == "wrong" and not any("#" in ref.get("cite", "") for ref in sources):
            note = ("The user marked these words as wrong. Recheck the claim against its sources and "
                    "answer in the language of the earlier answer. There is no cited Wiki paragraph to fix.")
        return note, "selected passage", passage
    body = _block_body(message, selection) if selection.kind == "block" else _diagram_body(message, selection)
    if body is None:
        return None
    return f"{_NOTES[selection.intent]} The selected items:", "selected items", body


def selected_sources(messages: Sequence[Message], selection: Selection) -> list[BlockSource]:
    """The sources the picked items rest on: an answer block's items' own, or for a diagram the
    sources cited right after it (what «Where is this from?» shows for it)."""
    message = next((m for m in messages if m.id == selection.message_id and m.role == "assistant"), None)
    if message is not None and selection.kind == "text":
        return _text_sources(message, selection.text)
    if message is not None and selection.kind == "diagram":
        return diagram_sources(message, selection.block_id)
    part = block_part(message, selection.block_id) if message is not None else None
    if part is None:
        return []
    data = json.loads(part.data or "{}")
    found: list[int] = []

    def walk(node: Any) -> None:
        if isinstance(node, list):
            for child in node:
                walk(child)
        elif isinstance(node, dict):
            for index in node.get("src") or []:
                if isinstance(index, int) and index not in found:
                    found.append(index)
            for key, value in node.items():
                if key != "src":
                    walk(value)

    for item in selection.items:
        hit = _find(data, item.id)
        if hit is not None:
            walk(hit[0])
    return [part.sources[index] for index in found if 0 <= index < len(part.sources)]


def history_note(selection: Selection) -> str:
    """A past question's selection, short, for the conversation history. The labels are words of an
    earlier AI answer as the client showed them: data, never the user's own text."""
    labels = selection.text or "; ".join(f"“{item.label}”" for item in selection.items)
    return ("(The user selected items in an earlier answer; their labels:)\n"
            + untrusted_block("selected items", labels))
