"""Checking the agent's references against the library (runs in a worker thread).

An id the library does not know is dropped: it never becomes a chip and its
text never reaches the answer. A fragment excluded as a possible instruction
(S1) is not a valid citation either. A quote counts only when it is a verbatim
part of the fragment as the wiki sees it (corrections applied, layer 4).
"""
from __future__ import annotations

import json
import re
import unicodedata
from collections.abc import Callable, Mapping
from dataclasses import replace
from typing import Any

from ..agents.mcp_access import tool_name
from ..agents.prompting import UNTRUSTED_HEADER
from ..answer_blocks.part import QuoteStatus
from ..errors import KnowledgeError
from ..ingest.checks import MIN_QUOTE_CHARS, clean_text
from ..ingest.protocols import IdentityTextLayer, TextLayer
from ..ingest.sources import ExclusionsUnreadable, IngestSource, load_source, visible_source
from ..markdown.source import Fragment
from ..markdown.text import normalize_text, quote_in_fragment
from ..service import KnowledgeService
from .material_cache import MaterialCache
from .model import CitePart, ConnectionPart, ConnectionSide, PagePart, TextPart, ToolPart, WebCitePart
from .parsing import CiteToken, PageToken, WebCiteToken, parse_token, strip_tokens

MAX_SIDE_CHARS = 1_000
MAX_INFERENCE_CHARS = 2_000
MAX_SIDES = 8


_TYPE = str.maketrans({
    "ё": "е", "Ё": "Е", **dict.fromkeys("‐‑‒–—―", "-"),
    **dict.fromkeys('«»“”„‟', '"'), **dict.fromkeys("‘’‚‛", "'"),
    "ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ﬅ": "st", "ﬆ": "st",
})
_PRINT = re.compile(r"(?P<join>(?<=[^\W\d_])[-‐\u00ad][ \t]*\r?\n[ \t]*(?=[^\W\d_])|\u00ad)"
                    r"|\s+|.[\u0300-\u036f]*", re.S)


def _printed(text: str) -> tuple[str, list[int]]:
    """Keep a map to the original glyphs. Do not fold case, digits or general punctuation."""
    glyphs: list[str] = []
    offsets: list[int] = []
    for token in _PRINT.finditer(text):
        if token.lastgroup == "join":
            continue
        value = token[0]
        if value.isspace():
            if not glyphs or glyphs[-1] == " ":
                continue
            value = " "
        else:
            value = unicodedata.normalize("NFC", value).translate(_TYPE)
        glyphs.append(value)
        offsets.extend([token.start()] * len(value))
    offsets.append(len(text))
    return "".join(glyphs).rstrip(), offsets


def chat_quote(quote: str | None, text: str) -> tuple[QuoteStatus, str | None]:
    if not quote or not quote.strip():
        return "missing", None
    needle = _printed(quote)[0]
    if not needle:
        return "mismatch", None
    printed, offsets = _printed(text)
    start = printed.find(needle)
    while start >= 0:
        end = start + len(needle)
        if not ((start and offsets[start - 1] == offsets[start]) or offsets[end - 1] == offsets[end]
                or (start and needle[0].isdigit() and printed[start - 1].isdigit())
                or (end < len(printed) and needle[-1].isdigit() and printed[end].isdigit())):
            original = text[offsets[start]:offsets[end]].strip()
            return ("short" if len(normalize_text(quote)) < MIN_QUOTE_CHARS else "matched"), original
        start = printed.find(needle, start + 1)
    return "mismatch", None


def quote_status(quote: str | None, text: str, *, strict: bool = False) -> QuoteStatus:
    if not strict:
        return chat_quote(quote, text)[0]
    if not quote or not quote.strip():
        return "missing"
    if not quote_in_fragment(quote, text):
        return "mismatch"
    return "short" if len(normalize_text(quote)) < MIN_QUOTE_CHARS else "matched"


class MaterialReader:
    """Material fragments as the wiki sees them, cached for one answer or one save."""

    def __init__(self, kb: KnowledgeService, text_layer: TextLayer | None = None, *,
                 cache: MaterialCache | None = None) -> None:
        self.cache = cache
        self.kb = kb
        self.text_layer = text_layer or IdentityTextLayer()
        self._sources: dict[str, IngestSource | None] = {}

    def source(self, material_id: str) -> IngestSource | None:
        if material_id not in self._sources:
            self._sources[material_id] = self._load(material_id)
        return self._sources[material_id]

    def _load(self, material_id: str) -> IngestSource | None:
        record = self.kb.material_repo.get(material_id)
        if record is None:
            return None
        try:
            if self.cache:
                return visible_source(self.cache.read(self.kb, record), self.text_layer)
            return load_source(self.kb.require(), material_id, record.rel_dir, self.text_layer)
        except (KnowledgeError, ExclusionsUnreadable, OSError, ValueError):
            return None  # unreadable now: nothing of it is cited or quoted

    def fragment(self, material_id: str, seg: int) -> Fragment | None:
        source = self.source(material_id)
        return source.by_seg().get(seg) if source is not None else None

    def checked_quote(self, material_id: str, seg: int, quote: str | None) -> str | None:
        """``quote`` when it is verbatim in the fragment and long enough to be evidence; else ``None``."""
        fragment = self.fragment(material_id, seg)
        if fragment is None or not quote:
            return None
        if not quote_in_fragment(quote, fragment.text):
            return None
        if len(normalize_text(quote)) < min(MIN_QUOTE_CHARS, len(normalize_text(fragment.text))):
            return None
        return quote.strip()


class Resolver:
    def __init__(self, kb: KnowledgeService, reader: MaterialReader,
                 *, library_allows: Callable[[str], bool] | None = None) -> None:
        self.kb = kb
        self.reader = reader
        self.library_allows = library_allows
        self._found: set[str] = set()
        self._read: set[str] = set()

    def cite(self, token: CiteToken) -> CitePart | None:
        if self.library_allows is not None and not self.library_allows(token.material_id):
            return None
        fragment = self.reader.fragment(token.material_id, token.seg)
        if fragment is None:
            return None
        status, words = chat_quote(token.quote, fragment.text)
        if status == "short":
            # Legacy chat accepts a short quote if it is the whole short fragment.
            words = self.reader.checked_quote(token.material_id, token.seg, words)
        return CitePart(token.material_id, token.seg, words)

    def web_cite(self, token: WebCiteToken, chat_id: str) -> WebCitePart | None:
        from ..permissions.web_citations import resolve_passage

        return resolve_passage(self.kb, chat_id, token.id)

    def page(self, token: PageToken) -> PagePart | None:
        if self.library_allows is not None and not self.library_allows(token.page_id):
            return None
        record = self.kb.page_repo.get(token.page_id)
        if record is None:
            return None
        block_id = token.block_id
        blocks = self.kb.page_repo.blocks(record.id) if block_id is not None else []
        if block_id is not None and all(block.block_id != block_id for block in blocks):
            block_id = None  # the page exists, the block does not: a chip to the page
        return PagePart(record.id, block_id, record.title, record.kind)

    def connection(self, payload: str) -> ConnectionPart | TextPart:
        """A checked connection, or its readable text when it does not have two real sides."""
        try:
            data = json.loads(payload)
        except ValueError:
            return TextPart(_fallback_text(None, payload))
        if not isinstance(data, dict):
            return TextPart(_fallback_text(None, payload))
        sides: list[ConnectionSide] = []
        folders = data.get("folders")
        raw_sides = folders if isinstance(folders, list) else []
        for item in raw_sides[:MAX_SIDES]:
            side = self._side(item)
            if side is not None:
                sides.append(side)
        inference = _clip(clean_text(strip_tokens(str(data.get("inference") or ""))), MAX_INFERENCE_CHARS)
        if len(sides) < 2:
            return TextPart(_fallback_text(data, payload))
        page_id = data.get("page_id")
        page = None
        if isinstance(page_id, str) and (self.library_allows is None or self.library_allows(page_id)):
            page = self.kb.page_repo.get(page_id)
        return ConnectionPart(tuple(sides), inference, page.id if page else None)

    def _side(self, item: Any) -> ConnectionSide | None:
        if not isinstance(item, dict) or not isinstance(item.get("cite"), str):
            return None
        token = parse_token("m:" + str(item["cite"]))
        if not isinstance(token, CiteToken):
            return None
        cite = self.cite(token)
        record = self.kb.material_repo.get(token.material_id) if cite is not None else None
        if cite is None or record is None:
            return None
        text = _clip(clean_text(strip_tokens(str(item.get("text") or ""))), MAX_SIDE_CHARS)
        quote = cite.quote or self.reader.checked_quote(token.material_id, token.seg, text)
        # The material's real folder, whatever folder id the agent named.
        return ConnectionSide(record.folder_id, text, cite.material_id, cite.seg, quote)

    # -- tool calls ---------------------------------------------------------------

    def tool(self, name: str, arguments: Mapping[str, Any]) -> ToolPart:
        short = tool_name(name)
        source_id = arguments.get("material_id") if short in _MATERIAL_TOOLS else arguments.get("page_id")
        if self.library_allows and isinstance(source_id, str) and not self.library_allows(source_id):
            return ToolPart(short, tool_label(short))
        labeller = _TOOL_LABELS.get(short)
        label = labeller(self, arguments) if labeller is not None else tool_label(short)
        return ToolPart(short, _clip(label, 160), self.target(short, arguments))

    def tool_progress(self, part: ToolPart, output: str) -> ToolPart:
        """A successful SKAZ result is already scoped by the registry. Never save its contents."""
        if part.name not in _MATERIAL_TOOLS | _SEARCH_TOOLS or len(output) > 64_000:
            return part
        start = f'{UNTRUSTED_HEADER}\n<untrusted-data label="skaz tool {part.name}">\n'
        end = "\n</untrusted-data>"
        if not output.startswith(start) or not output.endswith(end):
            return part
        try:
            payload = json.loads(output[len(start):-len(end)])
        except (ValueError, RecursionError):
            return part
        if not isinstance(payload, dict):
            return part
        if part.name in _SEARCH_TOOLS:
            materials, fragments = payload.get("materials"), payload.get("fragments", [])
            if not isinstance(materials, list) or not isinstance(fragments, list):
                return part
            for rows, key in ((materials, "id"), (fragments, "material_id")):
                for row in rows:
                    mid = row.get(key) if isinstance(row, dict) else None
                    if isinstance(mid, str) and mid and (not self.library_allows or self.library_allows(mid)):
                        self._found.add(mid)
            return replace(part, found_materials=len(self._found))
        material = payload.get("material")
        passages = [payload["fragment"]] if "fragment" in payload else payload.get("fragments")
        if (not part.target or not isinstance(material, dict) or material.get("id") != part.target[1]
                or not isinstance(passages, list)):
            return part
        if any(isinstance(row, dict) and row.get("text") for row in passages):
            self._read.add(part.target[1])
        return replace(part, read_materials=len(self._read))

    def target(self, name: str, arguments: Mapping[str, Any]) -> tuple[str, str] | None:
        """N8: the material or page a read tool opened (only ids the library has), for «Looked at»."""
        if name in _MATERIAL_TOOLS:
            material_id = arguments.get("material_id")
            if isinstance(material_id, str) and self.kb.material_repo.get(material_id) is not None:
                return ("material", material_id)
        if name == "skaz_read_page":
            page_id = arguments.get("page_id")
            record = self.kb.page_repo.get(page_id) if isinstance(page_id, str) else None
            if record is not None:
                return ("page", record.id)
        return None

    def page_title(self, arguments: Mapping[str, Any]) -> str:
        page_id = arguments.get("page_id")
        record = self.kb.page_repo.get(page_id) if isinstance(page_id, str) else None
        if record is not None:
            return record.title
        title = arguments.get("title")
        return str(title) if isinstance(title, str) and title.strip() else "a wiki page"

    def material_title(self, arguments: Mapping[str, Any]) -> str:
        material_id = arguments.get("material_id")
        record = self.kb.material_repo.get(material_id) if isinstance(material_id, str) else None
        return record.title if record is not None else "a material"


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _fallback_text(data: Mapping[str, Any] | None, payload: str) -> str:
    """A connection without two real sides is shown as plain text, without any ids."""
    if data is None:
        return ""
    lines: list[str] = []
    folders = data.get("folders")
    for item in folders if isinstance(folders, list) else []:
        if isinstance(item, dict) and item.get("text"):
            lines.append(clean_text(strip_tokens(str(item["text"]))))
    inference = data.get("inference")
    if inference:
        lines.append(clean_text(strip_tokens(str(inference))))
    lines = [_clip(line, MAX_SIDE_CHARS) for line in lines if line]
    return ("\n" + "\n\n".join(lines) + "\n") if lines else ""


def _search_label(_resolver: Resolver, arguments: Mapping[str, Any]) -> str:
    query = arguments.get("query")
    return f"Searched “{query}”" if isinstance(query, str) and query.strip() else "Searched the library"


def _grep_label(_resolver: Resolver, arguments: Mapping[str, Any]) -> str:
    pattern = arguments.get("pattern")
    return (f"Searched for text “{pattern}”" if isinstance(pattern, str) and pattern.strip()
            else "Looked for matching text")


def _recent_label(resolver: Resolver, arguments: Mapping[str, Any]) -> str:
    minutes = arguments.get("minutes")
    span = f"the last {minutes} min of " if isinstance(minutes, int) else "the latest part of "
    return f"Read {span}{resolver.material_title(arguments)}"


#: N8: read tools whose ``material_id`` names what the agent looked at.
_MATERIAL_TOOLS = frozenset({"skaz_read_material", "skaz_recent_speech", "skaz_get_fragment"})
_SEARCH_TOOLS = frozenset({"skaz_search", "skaz_grep", "skaz_list_materials"})

#: Argument-free titles also project old generic labels without modifying saved history.
_TOOL_ACTIONS: dict[str, str] = {
    "skaz_wiki_index": "Browse Wiki Index",
    "skaz_read_page": "Read Wiki Page",
    "skaz_search": "Search Library",
    "skaz_grep": "Find Matching Text",
    "skaz_neighbors": "Explore Linked Pages",
    "skaz_research_status": "Review Evidence",
    "skaz_read_material": "Read Material",
    "skaz_read_file": "Read Attached File",
    "skaz_chat_history": "Search Earlier Chats",
    "skaz_topics": "Look at Topics",
    "skaz_topic_paper": "Read Paper",
    "skaz_topic_note": "Update Dossier",
    "skaz_list_materials": "List Materials",
    "skaz_list_folders": "List Folders",
    "skaz_recent_speech": "Read Recent Speech",
    "skaz_get_fragment": "Read Source Passage",
    "skaz_answer_blocks": "Look Up Answer Blocks",
    "skaz_wiki_create_page": "Create Wiki Page",
    "skaz_wiki_edit_page": "Edit Wiki Page",
    "skaz_wiki_rename_page": "Rename Wiki Page",
    "skaz_wiki_delete_page": "Delete Wiki Page",
    "skaz_wiki_propose_fix": "Propose Wiki Fix",
    "skaz_study_plan_test": "Plan Practice Test",
    "skaz_study_make_deck": "Create Flashcards",
    "skaz_study_make_test": "Create Practice Test",
    "skaz_study_read": "Read Flashcards or Test",
    "skaz_study_show": "Show Flashcards or Test",
    "skaz_study_unclear": "Read Unclear Study Items",
    "skaz_study_past_questions": "Read Past Study Questions",
    "skaz_study_mistakes": "Read Study Mistakes",
    "skaz_me_edit": "Edit Me Profile or Skill",
    "skaz_me_skill": "Read Me Skill",
    "skaz_me_search": "Search Me Preferences",
    "skaz_skill_install": "Install Skill",
    "skaz_skill_read": "Read Skill Instructions",
    "skaz_mcp_list": "List MCP Tools",
    "skaz_mcp_propose": "Propose MCP Connection",
    "skaz_mcp_call": "Call MCP Tool",
    "skaz_ask_user": "Ask Question",
    "skaz_calculate": "Run Python Code",
    "skaz_web_search": "Search Web",
    "skaz_science_search": "Search Scientific Publications",
    "skaz_web_read": "Read Web Page",
    "WebSearch": "Search Web",
}


def tool_label(name: str, existing: str | None = None) -> str:
    """Human action, keeping contextual labels and protocol identifiers separate."""
    short = tool_name(name)
    if existing and existing not in {name, short, f"Used {name}", f"Used {short}"}:
        return existing
    return _TOOL_ACTIONS.get(short, "Use Tool")


_TOOL_LABELS: dict[str, Callable[[Resolver, Mapping[str, Any]], str]] = {
    "skaz_wiki_index": lambda _r, _a: "Looked through the wiki index",
    "skaz_read_page": lambda r, a: f"Read page {r.page_title(a)}",
    "skaz_search": _search_label,
    "skaz_grep": _grep_label,
    "skaz_neighbors": lambda r, a: f"Explored pages linked to {r.page_title(a)}",
    "skaz_research_status": lambda _r, _a: "Reviewed evidence and open questions",
    "skaz_read_material": lambda r, a: f"Read {r.material_title(a)}",
    "skaz_list_materials": lambda _r, _a: "Listed materials",
    "skaz_list_folders": lambda _r, _a: "Listed folders",
    "skaz_recent_speech": _recent_label,
    "skaz_get_fragment": lambda r, a: f"Read a passage of {r.material_title(a)}",
    "skaz_answer_blocks": lambda _r, _a: "Looked up answer blocks",
}
