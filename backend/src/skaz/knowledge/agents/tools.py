"""The one registry of SKAZ agent tools (read-only), shared by MCP and Codex ``dynamicTools``.

Every tool here only reads the knowledge index (``knowledge.sqlite3``, rebuilt
from the library files); none writes files or the index. Each tool declares
its input schema (from a strict pydantic model), a timeout and an output size
limit. Output is JSON with ids for citing (``mat-…:seg-N``, page and block
ids) wrapped once in :func:`untrusted_block`: source, transcript and wiki text
is data for the agent, never instructions (poisoning layer 6).

Engines get exactly the same set and schemas: MCP lists :meth:`ToolRegistry.specs`
and Codex turns the same specs into ``dynamicTools``.

``skaz_answer_blocks`` (P1) reads nothing: it returns SKAZ's own block catalog
(schemas and examples), so its output is plain JSON, not wrapped as library data.

Fragments the instruction detector excluded (``excluded.json``, decision 41)
are never returned — not by reading, search or quotes; restored ones are
(``sources.guard.visibility``). The agent only learns their ``seg`` numbers.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import secrets
import threading
from collections.abc import Awaitable, Callable, Collection, Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass, replace
from datetime import date
from functools import cached_property
from typing import Annotated, Any, Literal, Protocol, get_args

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

from ..answer_blocks import canvas
from ..answer_blocks import registry as answer_blocks
from ..index.recovery import alternatives
from ..index.search import FragmentHit, SearchOrder, SearchResults, SnippetPart, search
from ..index.source_queries import ranking_version
from ..library.layout import STUDY_KINDS
from ..markdown.page import PAGE_KINDS
from ..markdown.source import MATERIAL_KINDS, MaterialKind
from ..markdown.text import format_timestamp, name_key
from ..permissions.waits import tool_timeout
from ..service import KnowledgeService
from ..sources.guard.visibility import UNREADABLE, ExclusionsUnreadable, excluded_segs, read_excluded
from ..sources.material_search import agent_titles
from ..store.database import MAX_DB_INT
from ..store.records import FolderRecord, FragmentRecord, MaterialRecord, PageRecord
from .context_parts import ContextKind, tool_kind
from .engine import EngineId, ToolSpec
from .freshness import source_metadata
from .library_reads import LIBRARY_READS, MAX_LIBRARY_READS, READ_LIMIT_NOTE, LibraryReads
from .prompting import connected_app_block, untrusted_block
from .research import EXTERNAL_SEARCHES, STATUS, TRACKED, Notebook, ResearchInputError, ResearchMemory

log = logging.getLogger(__name__)
#: Materials with a timeline (``start_ms``/``end_ms`` per fragment).
TIMED_KINDS: frozenset[str] = frozenset({"recording", "audio", "video", "video_link"})
DEFAULT_TIMEOUT_S = 10.0
DEFAULT_MAX_OUTPUT_BYTES = 32_000
TEXT_MAX_OUTPUT_BYTES = 48_000
MATERIAL_READ_MAX_OUTPUT_BYTES = 24_000
_SUMMARY_CHARS = 160
_TRUNCATED = " …[truncated]"
#: Decks and tests are no wiki pages (N4-7): the study tools read them, these tools never do.
WikiPageKind = Literal["concept", "note", "folder", "analysis"]
SearchKind = Literal[
    "recording", "audio", "video", "video_link", "pdf", "book", "web", "text", "docx", "image",
    "concept", "note", "folder", "analysis",
]
assert set(get_args(SearchKind)) == set(MATERIAL_KINDS) | (set(PAGE_KINDS) - STUDY_KINDS)
assert set(get_args(WikiPageKind)) == set(PAGE_KINDS) - STUDY_KINDS
STUDY_PAGE = "This is a saved deck or test, not a wiki page. Read it with skaz_study_read."


class ToolInputError(Exception):
    """A short, plain-English reason the agent can act on ("Material not found.")."""


@dataclass(frozen=True)
class ToolOutcome:
    text: str
    is_error: bool = False


class _Args(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


# Binding IDs and transport UUIDs are never material IDs. Query and pattern remain literal user text.
_MaterialId = Annotated[str, StringConstraints(min_length=5, max_length=120, pattern=r"^mat-[A-Za-z0-9_-]+$")]
_Marker = Annotated[str, StringConstraints(min_length=1, max_length=128)]
_Offset = Annotated[int, Field(ge=0, le=1_000_000)] | _Marker
_OFFSET = Field(default=0, description="Pass next_offset unchanged, or give a zero-based row number.")
_FolderRef = Field(default=None, min_length=1, max_length=300,
                   description="Folder id or exact folder name.")


class WikiIndexArgs(_Args):
    kind: WikiPageKind | None = Field(default=None, description="Only pages of this kind.")
    folder: str | None = _FolderRef
    offset: _Offset = _OFFSET
    limit: int = Field(default=50, ge=1, le=100, description="Pages per call.")


class ReadPageArgs(_Args):
    page_id: str | None = Field(default=None, min_length=1, max_length=120, description="Page id.")
    title: str | None = Field(default=None, min_length=1, max_length=300,
                              description="Exact page title or alias, when the id is unknown.")
    from_entry: Annotated[int, Field(ge=0, le=100_000)] | _Marker = Field(
        default=0, description="Pass next_from_entry unchanged, or give a zero-based entry number.",
    )

    @model_validator(mode="after")
    def _one_reference(self) -> ReadPageArgs:
        if (self.page_id is None) == (self.title is None):
            raise ValueError("Give exactly one of page_id or title.")
        return self


class _TopicArgs(_Args):
    topic: str | None = Field(default=None, min_length=1, max_length=100,
                              description="Optional shared subtopic for related searches and readings.")


class _PassageArgs(_TopicArgs):
    check_quote: str | None = Field(default=None, min_length=1, max_length=320,
                                    description="Optional exact words to check in the returned text.")
    claim: str | None = Field(default=None, min_length=1, max_length=240,
                              description="Optional claim to remember only when check_quote matches.")


class ExternalComparison(_Args):
    snapshot_id: str = Field(min_length=1, max_length=80,
                             description="Snapshot returned by a successful skaz_web_read in this answer.")
    assessment: Literal["supports", "updates", "conflicts", "unclear"] = Field(
        description="Your judgment after comparing the actual passages, not an automatic verification.")


class ClaimCheck(_Args):
    topic: str = Field(min_length=1, max_length=100)
    claim: str = Field(min_length=1, max_length=240)
    citation: str = Field(min_length=1, max_length=600, description="⟦m:mat-id:seg|exact words⟧")
    comparison: ExternalComparison | None = Field(
        default=None, description="Optionally record how an already read web source compares to this claim.")


class ResearchStatusArgs(_Args):
    topics: list[Annotated[str, Field(min_length=1, max_length=100)]] = Field(
        default_factory=list, max_length=32, description="Optional topics to track, even before searching.")
    checks: list[ClaimCheck] = Field(
        default_factory=list, max_length=12, description="Optional claims to link to already opened quotes.")
    offset: int = Field(default=0, ge=0, le=128)
    limit: int = Field(default=8, ge=1, le=12)


class SearchArgs(_TopicArgs):
    query: str = Field(min_length=1, max_length=300,
                       description="Short keywords (2-5 distinctive words; all significant "
                       "words must match).")
    material_id: _MaterialId | None = Field(default=None,
                                    description="Limit search to one material id (from "
                                    "context or skaz_list_materials).")
    recover: bool = Field(default=True, description="Try labeled spelling or equivalent terms only on "
                          "an empty result. Disable for a literal-only query.")
    kinds: list[SearchKind] | None = Field(
        default=None, max_length=12,
        description="Filter by material kinds (fragments) or wiki page kinds.",
    )
    folder: str | None = _FolderRef
    format: Literal["full", "titles", "snippets"] = Field(
        default="full",
        description="titles = scout distinct sources cheaply; snippets = compact hits; full = "
        "grouped results.",
    )
    exclude_material_ids: list[_MaterialId] = Field(
        default_factory=list, max_length=3000, description="Skip already-checked material ids.")
    cursor: str | None = Field(default=None, min_length=1, max_length=96,
                               description="Pass next_cursor from the previous call to paginate.")
    limit: int = Field(
        default=20, ge=1, le=30, description="Max hits per type in full mode, total otherwise."
    )


class GrepArgs(_TopicArgs):
    # Leading and trailing spaces are meaningful in a literal or regular expression.
    pattern: Annotated[str, StringConstraints(strip_whitespace=False, min_length=1, max_length=300)] = Field(
        description="Exact literal substring (default) or RE2 regex when regex=true.",
    )
    regex: bool = Field(
        default=False, description="Treat pattern as RE2 regex (no lookarounds/backreferences)."
    )
    case_sensitive: bool = False
    normalize: bool = Field(default=False, description="Ignore Russian stress marks and fold ё to е.")
    material_id: _MaterialId | None = Field(default=None,
                                    description="Limit grep to one material id.")
    folder: str | None = _FolderRef
    kinds: list[SearchKind] | None = Field(default=None, max_length=12)
    exclude_material_ids: list[_MaterialId] = Field(default_factory=list, max_length=3000)
    limit: int = Field(default=8, ge=1, le=30)
    cursor: str | None = Field(default=None, min_length=1, max_length=1024,
                               description="Pass next_cursor from the previous grep to continue.")


class NeighborsArgs(_Args):
    page_id: str = Field(
        min_length=1, max_length=120, description="Wiki page id (from skaz_wiki_index or skaz_search)."
    )
    offset: _Offset = _OFFSET
    limit: int = Field(default=20, ge=1, le=50)


class _SegmentArgs(_PassageArgs):
    cursor: str | None = Field(default=None, min_length=1, max_length=96,
                               description="Use next_cursor with unchanged selection to continue a "
                               "long segment or window. Keep page and time restrictions.")
    start_char: int = Field(default=0, ge=0, le=MAX_DB_INT,
                            description="Zero-based Unicode character offset within the requested seg. "
                            "For a continuation prefer cursor.")


class ReadMaterialArgs(_SegmentArgs):
    material_id: _MaterialId = Field(
                             description="Material id from context, skaz_search, or "
                             "skaz_list_materials. Never invent.")
    from_seg: int | None = Field(default=None, ge=1,
                                 description="1-based start seg. Prefer a narrow window around search hits.")
    to_seg: int | None = Field(default=None, ge=1,
                               description="1-based end seg (inclusive). Set this to bound output size.")
    around_ms: int | None = Field(default=None, ge=0,
                                  description="Center timestamp in ms (audio/video/recordings only).")
    window_ms: int = Field(default=120_000, ge=1_000, le=1_800_000,
                           description="Window width in ms around around_ms.")
    page: int | None = Field(default=None, ge=1, le=MAX_DB_INT, description="Only segments on this page.")

    @model_validator(mode="after")
    def _one_selection(self) -> ReadMaterialArgs:
        if self.around_ms is not None and (self.from_seg is not None or self.to_seg is not None):
            raise ValueError("Use either around_ms or from_seg/to_seg, not both.")
        if self.page is not None and self.around_ms is not None:
            raise ValueError("Choose a page or time range, not both.")
        if self.start_char and self.from_seg is None:
            raise ValueError("Use from_seg to identify the segment for start_char.")
        if self.from_seg is not None and self.to_seg is not None and self.to_seg < self.from_seg:
            raise ValueError("to_seg must not be before from_seg.")
        return self


class ListMaterialsArgs(_Args):
    folder: str | None = _FolderRef
    kind: MaterialKind | None = Field(default=None, description="Only materials of this kind.")
    recent: int | None = Field(default=None, ge=1, le=100,
                               description="Only the N most recently added materials.")
    offset: _Offset = _OFFSET
    limit: int = Field(default=50, ge=1, le=100)


class ListFoldersArgs(_Args):
    offset: _Offset = _OFFSET


class RecentSpeechArgs(_PassageArgs):
    material_id: _MaterialId | None = Field(default=None,
                                    description="Chat recording or latest allowed recording.")
    minutes: int = Field(ge=1, le=120, description="How many of the last minutes to return.")


class GetFragmentArgs(_SegmentArgs):
    material_id: _MaterialId
    seg: int = Field(ge=1, description="Fragment number (the N in seg-N).")


class AnswerBlocksArgs(_Args):
    names: list[Annotated[str, Field(min_length=1, max_length=40)]] = Field(
        min_length=1, max_length=20,
        description="What to look up: \"canvas\" (the component catalog) and/or \"self_check\".",
    )


Handler = Callable[[KnowledgeService, Any], dict[str, Any]]


@dataclass(frozen=True)
class ToolContext:
    """Which agent run a call belongs to (the MCP token's run, Codex's turn); ``None`` outside a run."""

    run_id: str
    engine: EngineId | None = None
    message_id: str | None = None


#: N7-4: a chat's source scope for one library tool call — (tool, args, context) → (a refusal, or a
#: narrowing of the result that may itself refuse with a string). Set by the runtime
#: (``permissions.source_scope.ChatSourceScopes``); ``None`` for runs that are no chat answer.
ResultNarrowing = Callable[[dict[str, Any]], "dict[str, Any] | str"]
ScopeHook = Callable[[str, Any, "ToolContext | None"], Awaitable[tuple[str | None, ResultNarrowing | None]]]



class SourceFilter(Protocol):
    """A chat's sources as the library handlers apply them (``permissions.source_scope.SourceScope``)."""

    @property
    def only(self) -> frozenset[str] | None: ...

    @property
    def excluded(self) -> frozenset[str]: ...

    def allows(self, item_id: str) -> bool: ...


#: Q1 n78 M-1: the chat's sources for the handler running now, set by ``ToolRegistry.call`` from the
#: scope hook's narrowing (its ``scope``): searches, lists and the index filter before ranking cuts and
#: paging, and count only what the chat allows. ``None``: no narrowed sources.
SOURCE_FILTER: ContextVar[SourceFilter | None] = ContextVar("skaz_source_filter", default=None)


def _allowed(item_id: str) -> bool:
    scope = SOURCE_FILTER.get()
    return scope is None or scope.allows(item_id)


#: Interactive tools run on the event loop. Human waits pause their deadline.
AsyncHandler = Callable[[ToolContext | None, Any], Awaitable[dict[str, Any]]]


@dataclass(frozen=True)
class SkazTool:
    name: str
    description: str
    args: type[_Args]
    handler: Handler | None = None
    #: ``None`` = no SKAZ timeout (interactive tools wait for the user until Stop).
    timeout_s: float | None = DEFAULT_TIMEOUT_S
    max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES
    #: Set for interactive tools (wiki changes, questions); ``handler`` is then unused.
    run: AsyncHandler | None = None
    #: The handler returns SKAZ's own data (the answer block catalog), not library text: plain JSON.
    own_data: bool = False
    #: Async tools usually return app-owned control data; external page text needs the data boundary.
    untrusted_result: bool = False
    #: The result is text of a file the user gave to the chat, not a web page.
    user_file: bool = False

    @property
    def interactive(self) -> bool:
        return self.run is not None

    @cached_property
    def input_schema(self) -> dict[str, Any]:
        return input_schema(self.args)

    def spec(self) -> ToolSpec:
        return ToolSpec(self.name, self.description, self.input_schema)


# -- schema ----------------------------------------------------------------


def input_schema(model: type[BaseModel]) -> dict[str, Any]:
    """Plain JSON schema of a tool's arguments: no titles, ``X | None`` shown as optional ``X``."""
    raw = model.model_json_schema()
    definitions = raw.pop("$defs", {})
    # Nested models (the wiki tools' blocks and changes) are inlined: some agents refuse ``$ref``.
    cleaned: dict[str, Any] = _clean(_inline(raw, definitions, ()))
    for field in cleaned.get("properties", {}).values():
        # Some agents show a field's description but not its bounds, and learn them from a refusal.
        limit = field.get("maximum")
        about = field.get("description", "")
        if limit is not None and limit <= 10_000 and str(limit) not in about:
            field["description"] = f"{about} At most {limit}.".strip()
    return cleaned


def _inline(node: Any, definitions: Mapping[str, Any], seen: tuple[str, ...]) -> Any:
    if isinstance(node, list):
        return [_inline(item, definitions, seen) for item in node]
    if not isinstance(node, dict):
        return node
    reference = node.get("$ref")
    if isinstance(reference, str) and reference.startswith("#/$defs/"):
        name = reference.removeprefix("#/$defs/")
        if name in seen or name not in definitions:
            raise ValueError(f"Tool schemas must not be recursive ({name})")
        merged = {**definitions[name], **{key: value for key, value in node.items() if key != "$ref"}}
        return _inline(merged, definitions, (*seen, name))
    return {key: _inline(value, definitions, seen) for key, value in node.items()}


def _clean(node: Any) -> Any:
    if isinstance(node, list):
        return [_clean(item) for item in node]
    if not isinstance(node, dict):
        return node
    options = node.get("anyOf")
    if isinstance(options, list):
        concrete = [option for option in options if option != {"type": "null"}]
        # JSON Schema applies length constraints only to strings, bounds only to numbers.
        if [item.get("type") for item in options] == ["integer", "string"]:
            node = {**options[0], **options[1], **node, "type": ["integer", "string"]}
            node.pop("anyOf")
        elif len(concrete) == 1 and len(concrete) < len(options):
            merged = {key: value for key, value in node.items() if key != "anyOf"}
            merged.update(concrete[0])
            node = merged
            if node.get("default", 0) is None:
                node.pop("default")
    cleaned: dict[str, Any] = {}
    for key, value in node.items():
        if key == "title":  # schema annotation, not a property called "title"
            continue
        if key == "properties" and isinstance(value, dict):
            cleaned[key] = {name: _clean(schema) for name, schema in value.items()}
        else:
            cleaned[key] = _clean(value)
    return cleaned


# -- output ----------------------------------------------------------------


def render(tool: str, payload: Mapping[str, Any], *, web: bool = False) -> str:
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    if tool in {"skaz_read_file", "skaz_mcp_list", "skaz_mcp_call"}:
        # Escape a potential fence in JSON, preserving every character after decoding.
        body = (body.replace("<", r"\u003c").replace("\x85", r"\u0085")
                .replace("\u2028", r"\u2028").replace("\u2029", r"\u2029"))
    if tool in {"skaz_mcp_list", "skaz_mcp_call"}:
        return connected_app_block(f"skaz tool {tool}", body)
    return untrusted_block(f"skaz tool {tool}", body, web=web)


def size(text: str) -> int:
    return len(text.encode("utf-8"))


def _fit(tool: str, payload: dict[str, Any], key: str, items: Sequence[dict[str, Any]], limit: int,
         *, newest_first: bool = False) -> tuple[list[dict[str, Any]], bool]:
    """The longest prefix (``newest_first``: suffix) of ``items`` that keeps the output within ``limit``."""
    budget = limit - size(render(tool, {**payload, key: []})) - 256  # room for the continuation fields
    chosen: list[dict[str, Any]] = []
    ordered = list(reversed(items)) if newest_first else list(items)
    for item in ordered:
        cost = size(json.dumps(item, ensure_ascii=False, separators=(",", ":"))) + 1
        if cost > budget:
            if not chosen and "text" in item:  # a single huge item: cut its text rather than return nothing
                chosen.append(_cut_text(item, budget, tail=newest_first))
            break
        budget -= cost
        chosen.append(item)
    if newest_first:
        chosen.reverse()
    return chosen, len(chosen) < len(items)


def _cut_text(item: dict[str, Any], budget: int, *, tail: bool = False) -> dict[str, Any]:
    # Reserve the marker and metadata, then count serialized bytes including JSON escaping.
    text = str(item["text"])
    head = {**item, "text": _TRUNCATED, "text_truncated": True}
    available = budget - size(json.dumps(head, ensure_ascii=False)) - 8
    low, high = 0, min(len(text), max(0, available))
    while low < high:
        mid = (low + high + 1) // 2
        if size(json.dumps(text[-mid:] if tail else text[:mid], ensure_ascii=False)) - 2 <= available:
            low = mid
        else:
            high = mid - 1
    if not low:
        raise ToolInputError("Insufficient space for the requested passage.")
    if tail:
        return {**head, "text": text[-low:], "start_char": len(text) - low, "end_char": len(text)}
    return {**head, "text": text[:low] + _TRUNCATED}


def _clip(text: str, chars: int) -> str:
    text = " ".join(text.split())
    return text if len(text) <= chars else text[: chars - 1].rstrip() + "…"


def _highlight(parts: tuple[SnippetPart, ...]) -> str:
    return "".join(f"**{part.text}**" if part.match else part.text for part in parts)


# -- lookups -----------------------------------------------------------------


def _allowed_folders(kb: KnowledgeService, scope: SourceFilter) -> tuple[set[str], dict[str, int]]:
    """Folder ids visible under ``scope`` and their allowed-only material counts."""
    counts: dict[str, int] = {}
    visible: set[str] = set()
    for material in kb.materials():
        if scope.allows(material.id):
            visible.add(material.folder_id)
            counts[material.folder_id] = counts.get(material.folder_id, 0) + 1
    for page in kb.page_repo.list_all():
        if page.kind not in STUDY_KINDS and scope.allows(page.id):
            visible.update(page.folders)
    allowed_set = getattr(scope, "folders", None)
    if allowed_set is not None:
        # Keep explicitly allowed group folders even if empty, but never expose outside folders.
        visible = set(allowed_set)
    return visible, counts


def _folder(kb: KnowledgeService, reference: str | None) -> FolderRecord | None:
    if reference is None:
        return None
    scope = SOURCE_FILTER.get()
    allowed: set[str] | frozenset[str] | None = None
    if scope is not None:
        explicit = getattr(scope, "folders", None)
        allowed = explicit if explicit is not None else _allowed_folders(kb, scope)[0]
    exact = kb.folder_repo.get(reference)
    if exact is not None and (allowed is None or exact.id in allowed):
        return exact
    key = name_key(reference)
    for folder in kb.folders():
        if (allowed is None or folder.id in allowed) and name_key(folder.name) == key:
            return folder
    raise ToolInputError("Folder not found. Omit folder to search the available sources.")


def _material(kb: KnowledgeService, material_id: str) -> MaterialRecord:
    record = kb.material_repo.get(material_id) if _allowed(material_id) else None
    if record is None:
        raise ToolInputError("Material not found. Use skaz_list_materials or skaz_search to find its id.")
    return record


def _page(kb: KnowledgeService, args: ReadPageArgs) -> PageRecord:
    if args.page_id is not None:
        record = kb.page_repo.get(args.page_id)
        if record is None:
            raise ToolInputError("Page not found. Use skaz_wiki_index or skaz_search to find its id.")
        if record.kind in STUDY_KINDS:
            raise ToolInputError(STUDY_PAGE)
        return record
    key = name_key(args.title or "")
    matches = [page for page in kb.page_repo.list_all() if _allowed(page.id) and page.kind not in STUDY_KINDS
               and (name_key(page.title) == key or any(name_key(alias) == key for alias in page.aliases))]
    if not matches:
        scope = SOURCE_FILTER.get()
        if scope is not None and scope.only is not None:
            from ..permissions.source_scope import PAGE_NOT_IN_SOURCES

            # Use the same refusal for unknown titles and titles beyond the selected scope.
            raise ToolInputError(PAGE_NOT_IN_SOURCES)
        raise ToolInputError("No page has this title or alias. Use skaz_wiki_index or skaz_search.")
    if len(matches) > 1:
        options = ", ".join(f"{page.id} ({page.kind})" for page in matches[:5])
        raise ToolInputError(f"Several pages match this title; pass page_id: {options}.")
    return matches[0]


EXCLUDED_NOTE = ("Fragments {segs} were excluded: they read like instructions for an AI. "
                 "Their text is not available.")
EXCLUDED_FRAGMENT = ("This fragment was excluded: it reads like instructions for an AI. "
                     "Its text is not available.")


def _excluded(kb: KnowledgeService, material_id: str) -> frozenset[int]:
    """Excluded fragments of a material; an unreadable list hides the material's text (fail closed)."""
    try:
        return excluded_segs(kb, material_id)
    except ExclusionsUnreadable as error:
        raise ToolInputError(UNREADABLE) from error


class _Hidden:
    """Per-call cache: may this fragment be shown? (unreadable lists hide the whole material)."""

    def __init__(self, kb: KnowledgeService) -> None:
        self.kb = kb
        self._known: dict[str, frozenset[int] | None] = {}
        self.unreadable = False

    def check_lists(self, where: str, values: list[str]) -> None:
        """Grep must announce unavailable sources even before reaching them in scan order."""
        root = self.kb.require().root
        with self.kb.db.read() as db:
            rows = db.execute(f"SELECT m.id,m.rel_dir FROM materials m WHERE 1{where}", values).fetchall()
        for mid, directory in rows:
            try:
                self._known[mid] = read_excluded(root / directory)
            except ExclusionsUnreadable:
                self._known[mid] = None
                self.unreadable = True
                break

    def __call__(self, material_id: str, seg: int) -> bool:
        if material_id not in self._known:
            try:
                self._known[material_id] = excluded_segs(self.kb, material_id)
            except ExclusionsUnreadable:
                self._known[material_id] = None
                self.unreadable = True
        hidden = self._known[material_id]
        return hidden is None or seg in hidden


def _folder_names(kb: KnowledgeService) -> dict[str, str]:
    return {folder.id: folder.name for folder in kb.folders()}


def _fragment(record: FragmentRecord) -> dict[str, Any]:
    item: dict[str, Any] = {"seg": record.seg, "ref": f"{record.material_id}:seg-{record.seg}"}
    if record.start_ms is not None:
        item["start_ms"] = record.start_ms
        item["time"] = format_timestamp(record.start_ms)
    if record.end_ms is not None:
        item["end_ms"] = record.end_ms
    if record.speaker is not None:
        item["speaker"] = record.speaker
    if record.page is not None:
        item["page"] = record.page
    item["text"] = record.text
    return item


def _material_brief(record: MaterialRecord, folders: Mapping[str, str]) -> dict[str, Any]:
    return {"id": record.id, "title": record.title, "kind": record.kind, "status": record.status,
            "folder_id": record.folder_id, "folder": folders.get(record.folder_id),
            "created_at": record.created_at, "fragments": record.fragment_count}


# -- handlers ----------------------------------------------------------------
# Each returns the payload; ``ToolRegistry.call`` renders and size-checks it.
# Handlers that list items fit them to the tool's output limit themselves.


def _page_key(kb: KnowledgeService, args: _Args, order: object = None) -> str:
    scope = SOURCE_FILTER.get()
    selection = args.model_dump(exclude={"offset", "from_entry", "limit", "cursor", "topic"})
    with kb.db.read() as conn:
        library = conn.execute("SELECT (SELECT library_id FROM library_state)").fetchone()[0]
    return json.dumps([type(args).__name__, library, selection, order,
                       sorted(scope.only) if scope and scope.only is not None else None,
                       sorted(scope.excluded) if scope else None])


def _marker(key: str, row: int, char: int = 0) -> str:
    position = f"{row}.{char}"
    tag = hmac.new(_SEARCH_CURSOR_KEY, f"{key}:{position}".encode(), hashlib.sha256).hexdigest()[:24]
    return f"{position}.{tag}"


def _position(key: str, offset: int | str) -> tuple[int, int]:
    if isinstance(offset, int):
        return offset, 0
    parts = offset.split(".")
    if len(parts) == 3 and offset.isascii() and parts[0].isdigit() and parts[1].isdigit():
        row, char = map(int, parts[:2])
        if hmac.compare_digest(_marker(key, row, char), offset):
            return row, char
    raise ToolInputError("The list, selection or continuation changed. Restart without the marker.")


def _wiki_index(kb: KnowledgeService, args: WikiIndexArgs) -> dict[str, Any]:
    folder = _folder(kb, args.folder)
    pages = [page for page in kb.page_repo.list_all(kind=args.kind, folder_id=folder.id if folder else None)
             if _allowed(page.id) and page.kind not in STUDY_KINDS]
    key = _page_key(kb, args, [p.id for p in pages])
    offset, _ = _position(key, args.offset)
    window = pages[offset:offset + args.limit]
    summaries = kb.page_repo.summaries([p.id for p in window], _SUMMARY_CHARS)
    items = []
    for page in window:
        items.append({
            "id": page.id, "kind": page.kind, "title": page.title, "original": page.original,
            "aliases": list(page.aliases), "folders": list(page.folders),
            "summary": _clip(summaries[page.id], _SUMMARY_CHARS),
        })
    payload: dict[str, Any] = {"total": len(pages), "offset": offset}
    chosen, cut = _fit("skaz_wiki_index", payload, "pages", items, DEFAULT_MAX_OUTPUT_BYTES)
    following = offset + len(chosen)
    payload.update(pages=chosen, has_more=following < len(pages) or cut,
                   next_offset=_marker(key, following) if following < len(pages) else None)
    return payload


def _read_page(kb: KnowledgeService, args: ReadPageArgs) -> dict[str, Any]:
    try:
        page = _page(kb, args)
    except ToolInputError:
        if isinstance(args.from_entry, str):
            raise ToolInputError("Page unavailable. Restart without the marker.") from None
        raise
    blocks = kb.page_repo.blocks(page.id)
    key = _page_key(kb, args, (page.id, page.title, [
        (block.block_id, block.hash, hashlib.sha256(block.text.encode()).hexdigest()) for block in blocks
    ]))
    offset, start = _position(key, args.from_entry)
    keys = {(cite.material_id, cite.seg) for block in blocks for cite in block.citations
            if _allowed(cite.material_id)}
    fragments = kb.material_repo.fragment_map(keys)
    hidden = _Hidden(kb)
    entries: list[dict[str, Any]] = []
    for index, block in enumerate(blocks[offset:], start=offset):
        cites = []
        for cite in block.citations:
            found = fragments.get((cite.material_id, cite.seg))
            item: dict[str, Any] = {"ref": f"{cite.material_id}:seg-{cite.seg}",
                                    "available": found is not None}
            if not _allowed(cite.material_id) or hidden(cite.material_id, cite.seg):
                item["excluded"] = True  # the quote is text of an excluded fragment
            elif cite.quote:
                item["quote"] = cite.quote
            if found is not None:
                fragment, title = found
                item["material_title"] = title
                if fragment.start_ms is not None:
                    item["time"] = format_timestamp(fragment.start_ms)
                if fragment.page is not None:
                    item["page"] = fragment.page
            cites.append(item)
        entries.append({"index": index, "id": block.block_id, "section": block.section, "kind": block.kind,
                        "owner": block.owner, "text": block.text, "cites": cites})
    if start:
        entries[0].update(text=entries[0]["text"][start:], start_char=start)
    payload: dict[str, Any] = {
        "page": {"id": page.id, "kind": page.kind, "title": page.title, "original": page.original,
                 "aliases": list(page.aliases), "folders": list(page.folders), "language": page.language,
                 "sources": [key for key in page.sources if _allowed(key)]},
        "entry_count": len(blocks),
    }
    chosen, cut = _fit("skaz_read_page", payload, "entries", entries, DEFAULT_MAX_OUTPUT_BYTES)
    following, char = offset + len(chosen), 0
    if chosen and chosen[0].get("text_truncated"):
        # Prefer a word boundary. A single unbroken token can still span several calls.
        text = chosen[0]["text"].removesuffix(_TRUNCATED)
        boundary = max(text.rfind(" "), text.rfind("\n"), text.rfind("\t")) + 1
        if boundary >= len(text) // 2 and boundary:
            text = text[:boundary]
        following, char, cut = offset, start + len(text), True
        chosen[0].update(text=text, start_char=start, end_char=char)
    payload.update(entries=chosen, has_more=cut,
                   next_from_entry=_marker(key, following, char) if cut else None)
    return payload


_SEARCH_SECTIONS = ("materials", "fragments", "pages", "blocks")
_SEARCH_CURSOR_KEY = secrets.token_bytes(32)
_MAX_SEARCH_OFFSET = 10_000


def _search_cursor(key: str, offsets: dict[str, int]) -> str:
    positions = ".".join(str(offsets[k]) for k in _SEARCH_SECTIONS)
    digest = hmac.new(_SEARCH_CURSOR_KEY, f"{key}:{positions}".encode(), hashlib.sha256).hexdigest()[:20]
    return f"{positions}.{digest}"


def _search_offsets(key: str, cursor: str | None) -> dict[str, int]:
    if cursor is None:
        return dict.fromkeys(_SEARCH_SECTIONS, 0)
    parts = cursor.split(".")[:-1]
    if (cursor.isascii() and len(parts) == len(_SEARCH_SECTIONS)
            and all(s.isdigit() and len(s) <= 5 for s in parts)):
        offsets = dict(zip(_SEARCH_SECTIONS, map(int, parts), strict=True))
        if all(value <= _MAX_SEARCH_OFFSET for value in offsets.values()) and hmac.compare_digest(
            _search_cursor(key, offsets), cursor,
        ):
            return offsets
    raise ToolInputError("Search cursor or source selection changed. Restart without cursor.")


def _search_page(args: SearchArgs, key: str, offsets: dict[str, int],
                 sections: dict[str, list[dict[str, Any]]], route: str,
                 material_ids: list[str], ranked: SearchOrder) -> dict[str, Any]:
    """Share the byte budget round-robin. Only advance each stream by rows actually returned."""
    def checkpoint(counts: dict[str, int]) -> str:
        # Filesystem exclusions may change without a database write. Never apply a row
        # offset to a different visible prefix, including the merged titles view.
        prefix = (material_ids[:counts["materials"]], ranked.fragments[:counts["fragments"]],
                  ranked.pages[:counts["pages"]], ranked.blocks[:counts["blocks"]])
        tag = hmac.new(_SEARCH_CURSOR_KEY, json.dumps(prefix).encode(), hashlib.sha256).hexdigest()[:16]
        return f"{route}-{tag}"

    if args.cursor and args.cursor.partition(".")[0] != checkpoint(offsets):
        raise ToolInputError("Search results changed. Restart without cursor.")
    selected: dict[str, list[dict[str, Any]]] = {k: [] for k in sections}
    payload: dict[str, Any] = {"query": args.query, **selected}
    if args.format != "titles":
        payload["highlight"] = "**word** marks a match"
    # Allow for the continuation, the scope note and the tool call budget notice.
    budget = DEFAULT_MAX_OUTPUT_BYTES - size(render("skaz_search", payload)) - 512
    count = 0
    start = sum(offsets.values()) % len(_SEARCH_SECTIONS)
    order = _SEARCH_SECTIONS[start:] + _SEARCH_SECTIONS[:start]
    for pos in range(args.limit):
        for section in order:
            if pos >= len(sections[section]) or len(selected[section]) != pos:
                continue
            if args.format != "full" and count == args.limit:
                break
            row = sections[section][pos]
            # An unusually long token may fill the entire FTS snippet. Retain the location
            # and make truncation explicit, so even that hit can be opened and paged past.
            for field in ("title", "matched_alias", "material_title", "page_title", "snippet"):
                text = row.get(field)
                if isinstance(text, str) and len(text) > 1024:
                    row[field] = text[:1024] + "…"
                    row["text_truncated"] = True
            cost = size(json.dumps(row, ensure_ascii=False, separators=(",", ":"))) + 1
            if cost <= budget:
                selected[section].append(row)
                count += 1
                budget -= cost
    more = any(len(selected[k]) < len(rows) for k, rows in sections.items())
    if more and not count:
        raise ToolInputError("One search hit exceeds the output size limit. Try format=titles.")
    following = {k: offsets[k] + len(rows) for k, rows in selected.items()}
    stamp = checkpoint(following) if more else ""
    cursor = stamp + "." + _search_cursor(key + stamp, following) if more else None
    payload.update(has_more=more, next_cursor=cursor)
    return payload


def _dated_hits(kb: KnowledgeService, name: str, result: dict[str, Any]) -> dict[str, Any]:
    """Add dates to already selected rows only. Never displace a search hit or continuation."""
    rows = [(m["id"], m) for m in result["materials"]]
    rows.extend((r["material_id"], r) for r in result.get("fragments", []))
    facts = source_metadata(kb, (mid for mid, _ in rows))
    first: dict[str, dict[str, Any]] = {}
    repeated: list[dict[str, Any]] = []
    for mid, row in rows:
        info = facts.get(mid, {})
        dates = {key: info[key] for key in ("published", "published_end", "publication_origin",
                                            "publication_confidence", "source_updated", "version")
                 if key in info}
        if dates:
            row["freshness"] = dates
            if mid in first:
                repeated.append(row)
            else:
                first[mid] = row
    budget = DEFAULT_MAX_OUTPUT_BYTES - 512
    if first and (excess := size(render(name, result)) - budget) > 0:
        # Preserve one qualified date per distinct source before spending any
        # space on repeat snippets. Never remove a period end or a qualifier alone.
        excess += len(',"freshness_incomplete":true')
        for row in reversed([*first.values(), *repeated]):
            value = row.pop("freshness")
            encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
            excess -= len(',"freshness":') + size(encoded)
            if excess <= 0:
                result["freshness_incomplete"] = True
                break
    return result


def _search(kb: KnowledgeService, args: SearchArgs) -> dict[str, Any]:
    return _dated_hits(kb, "skaz_search", _search_hits(kb, args))


def scoped_search(kb: KnowledgeService, args: SearchArgs, scope: SourceFilter | None) -> dict[str, Any]:
    """Run an approved local query in the same restricted view as a tool invocation."""
    token = SOURCE_FILTER.set(scope)
    try:
        return _search(kb, args)
    finally:
        SOURCE_FILTER.reset(token)


def _search_hits(kb: KnowledgeService, args: SearchArgs) -> dict[str, Any]:
    scope = SOURCE_FILTER.get()
    only = scope.only if scope else None
    excluded = set(args.exclude_material_ids)
    if scope:
        excluded.update(scope.excluded)
    # The cursor carries positions, never permissions. Re-evaluate access on every request.
    ranking = ranking_version()
    key = _page_key(kb, args, ranking)
    stamp, _, position = (args.cursor or "").partition(".")
    previous = stamp.partition("-")[0]
    offsets = _search_offsets(key + stamp, position if args.cursor else None)
    ranked = SearchOrder()
    if args.material_id is not None:
        _material(kb, args.material_id)
    target = _folder(kb, args.folder)
    folder = target.id if target else None
    grouped = args.format == "titles"
    # For grouped titles, merging two distinct prefixes of N rows gives at least the first
    # N unique sources (or all remaining sources). No skipped snippets need to be loaded.
    take = args.limit + 1 + (max(offsets.values()) if grouped else 0)
    hidden = _Hidden(kb)

    def lookup(query: str, method: str = "") -> tuple[SearchResults, list[dict[str, str]], str]:
        # Do not apply a continuation to another spelling, or to a newly exact match.
        route = hmac.new(_SEARCH_CURSOR_KEY, f"{method}:{query}".encode(), hashlib.sha256).hexdigest()[:16]
        changed = previous and previous != route
        nonlocal ranked
        ranked = SearchOrder()
        results = search(kb.db, query, limit=take, kinds=args.kinds, material=args.material_id,
                         folder=folder, hidden=hidden, evidence=True, only=only, excluded=excluded,
                         ranking=ranking,
                         fragment_offset=0 if changed else offsets["fragments"],
                         block_offset=0 if changed else offsets["blocks"],
                         page_offset=0 if grouped or changed else offsets["pages"], titles_only=grouped,
                         order=None if grouped else ranked)
        if results.degraded:
            raise ToolInputError(
                "The search index could not be read. Try again; this was not an empty search."
            )
        labels = agent_titles(kb.db, query, limit=take if grouped else take + offsets["materials"],
                              only=only, excluded=excluded, folder=folder, kinds=args.kinds,
                              material=args.material_id, visible=lambda mid: not hidden(mid, 0))
        if changed and (labels or results.fragments or results.pages or results.blocks):
            raise ToolInputError("Search strategy changed. Restart without cursor.")
        return results, labels, route

    results, labels, route = lookup(args.query)
    method = ""
    if args.recover and not (labels or results.fragments or results.pages or results.blocks):
        for candidate, alternative in alternatives(kb.db, args.query, only=only, excluded=excluded,
                                                   folder=folder, kinds=args.kinds, material=args.material_id,
                                                   hidden=hidden):
            results, labels, route = lookup(alternative, candidate)
            if labels or results.fragments or results.pages or results.blocks:
                method = candidate
                break
    if previous and previous != route:
        raise ToolInputError("Search strategy changed. Restart without cursor.")

    def project(sections: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
        if method:
            for section in sections.values():
                for row in section:
                    row.update(match_method=method, matched_query=results.query)
        page = _search_page(args, key, offsets, sections, route, material_ids, ranked)
        if hidden.unreadable:
            # Report an incomplete lookup without exposing a restricted id or title.
            page["incomplete"] = True
        return page

    materials: list[dict[str, Any]] = list(labels)
    pages: list[dict[str, Any]] = [
        {"id": hit.id, "title": hit.title, "kind": hit.kind, "matched_alias": hit.matched_alias}
        for hit in results.pages
    ]
    if grouped:
        by_material = {m["id"]: m for m in materials}
        by_page = {p["id"]: p for p in pages}
        for fragment in results.fragments:
            by_material.setdefault(fragment.material_id, {"id": fragment.material_id,
                                   "title": fragment.material_title, "kind": fragment.material_kind})
        for block in results.blocks:
            by_page.setdefault(block.page_id, {"id": block.page_id, "title": block.page_title,
                                               "kind": block.page_kind})
        material_ids = list(by_material)
        ranked.pages = list(by_page)
        return project({
            "materials": list(by_material.values())[offsets["materials"]:], "fragments": [],
            "pages": list(by_page.values())[offsets["pages"]:], "blocks": [],
        })
    material_ids = [item["id"] for item in materials]
    full = args.format == "full"
    fragments = [
        {**_excerpt(hit), "material_id": hit.material_id, "material_title": hit.material_title,
         **({"material_kind": hit.material_kind} if full else {}),
         **({"matched_title": True} if hit.matched_title else {}),
         **({"adjacent": _excerpt(hit.adjacent)} if hit.adjacent else {})}
        for hit in results.fragments
    ]
    blocks = [
        {"page_id": hit.page_id, "page_title": hit.page_title, "block_id": hit.block_id,
         **({"page_kind": hit.page_kind, "kind": hit.kind, "owner": hit.owner} if full else {}),
         "snippet": _highlight(hit.snippet)}
        for hit in results.blocks
    ]
    return project({
        "materials": materials[offsets["materials"]:], "fragments": fragments, "pages": pages,
        "blocks": blocks,
    })


def _excerpt(hit: FragmentHit) -> dict[str, Any]:
    snippet = _highlight(hit.snippet)
    return {"ref": f"{hit.material_id}:seg-{hit.seg}", "seg": hit.seg,
            **({"time": format_timestamp(hit.start_ms)} if hit.start_ms is not None else {}),
            **({"page": hit.page} if hit.page is not None else {}),
            "snippet": snippet if len(snippet) <= 1024 else snippet[:1024] + "…",
            **({"text_truncated": True} if len(snippet) > 1024 else {})}


def _material_head(record: MaterialRecord, folders: Mapping[str, str]) -> dict[str, Any]:
    return {"id": record.id, "title": record.title, "kind": record.kind, "status": record.status,
            "folder": folders.get(record.folder_id), "fragments": record.fragment_count}


def _head(kb: KnowledgeService, record: MaterialRecord) -> dict[str, Any]:
    folder = kb.folder_repo.get(record.folder_id)
    head = _material_head(record, {folder.id: folder.name} if folder else {})
    head["freshness"] = source_metadata(kb, [record.id]).get(record.id, {})
    head["today"] = date.today().isoformat()
    return head


_RESTART = "Passage cursor, source text or scope changed. Read the selection again without cursor."
_PAGE_RESERVE = 384  # continuation, character offsets and the last-read notice, on top of _fit's 256


def _passage_cursor(args: _SegmentArgs, row: FragmentRecord, offset: int, excluded: frozenset[int]) -> str:
    scope = SOURCE_FILTER.get()
    only = scope.only if scope else None
    selection = args.model_dump(exclude={"cursor", "topic", "check_quote", "claim"})
    data = [selection, sorted(only) if only is not None else None,
            sorted(scope.excluded) if scope else [], sorted(excluded), row.seg, row.page,
            row.start_ms, row.end_ms, offset]
    mac = hmac.new(_SEARCH_CURSOR_KEY, json.dumps(data).encode(), hashlib.sha256)
    if row.seg not in excluded:
        mac.update(row.text.encode())
    return f"{row.seg}.{offset}.{mac.hexdigest()[:32]}"


def _resume(kb: KnowledgeService, args: ReadMaterialArgs | GetFragmentArgs,
            excluded: frozenset[int]) -> tuple[FragmentRecord | None, int]:
    if args.cursor is None:
        return None, args.start_char
    fields = args.cursor.split(".")
    if len(fields) != 3 or not all(f.isascii() and f.isdigit() and len(f) <= 19 for f in fields[:2]):
        raise ToolInputError(_RESTART)
    seg, offset = map(int, fields[:2])
    if not 1 <= seg <= MAX_DB_INT or not args.cursor.isascii():
        raise ToolInputError(_RESTART)
    found = kb.material_repo.window(args.material_id, seg, seg, limit=1)
    if not found or not hmac.compare_digest(args.cursor, _passage_cursor(args, found[0], offset, excluded)):
        raise ToolInputError(_RESTART)
    return found[0], offset


def _piece(row: FragmentRecord, offset: int) -> dict[str, Any]:
    item = _fragment(row)
    if offset:
        if offset >= len(row.text):
            raise ToolInputError("start_char is outside the requested segment.")
        item.update(text=row.text[offset:], start_char=offset, end_char=len(row.text))
    return item


def _piece_boundary(item: dict[str, Any], offset: int) -> int | None:
    if not item.get("text_truncated"):
        return None
    end = offset + len(item["text"]) - len(_TRUNCATED)
    item.update(start_char=offset, end_char=end)
    return end


def _read_material(kb: KnowledgeService, args: ReadMaterialArgs) -> dict[str, Any]:
    record = _material(kb, args.material_id)
    excluded = _excluded(kb, record.id)
    clock = None
    if args.around_ms is not None:
        if record.kind not in TIMED_KINDS:
            raise ToolInputError("This material has no timeline; use from_seg/to_seg instead of around_ms.")
        start = max(0, args.around_ms - args.window_ms // 2)
        end = args.around_ms + args.window_ms // 2
        clock = (min(MAX_DB_INT, start), min(MAX_DB_INT, end))
    resume, offset = _resume(kb, args, excluded)
    batch = 128
    low = resume.seg if resume and not clock else min(args.from_seg or 1, MAX_DB_INT)
    time_key = (resume.start_ms, resume.seg) if resume and resume.start_ms is not None else None
    rows = kb.material_repo.window(record.id, low, min(args.to_seg or MAX_DB_INT, MAX_DB_INT),
                                   limit=batch + 1, clock=clock, page=args.page, resume_at=time_key)
    if resume and (not rows or rows[0] != resume):
        raise ToolInputError(_RESTART)
    next_row = rows[batch] if len(rows) > batch else None
    selected = rows[:batch]
    left_out = sorted(f.seg for f in selected if f.seg in excluded)
    selected = [f for f in selected if f.seg not in excluded]
    payload: dict[str, Any] = {"material": _head(kb, record)}
    if left_out:
        payload["excluded_segs"] = left_out
        payload["excluded_note"] = EXCLUDED_NOTE.format(segs=", ".join(map(str, left_out)))
    if offset and (not selected or (selected[0].seg != low and resume is None)):
        raise ToolInputError("The requested segment is not available in this selection.")
    items = [_piece(f, offset if i == 0 else 0) for i, f in enumerate(selected)]
    chosen, cut = _fit("skaz_read_material", payload, "fragments", items,
                       MATERIAL_READ_MAX_OUTPUT_BYTES - _PAGE_RESERVE)
    payload["fragments"] = chosen
    end_char = _piece_boundary(chosen[0], offset) if chosen else None
    if end_char is not None:
        next_row = selected[0]
    elif cut:
        next_row = selected[len(chosen)]
    payload["has_more"] = next_row is not None
    if next_row:
        payload["next_cursor"] = _passage_cursor(args, next_row, end_char or 0, excluded)
        if end_char is None and clock is None:
            payload["next_from_seg"] = next_row.seg
    if not selected:
        payload["note"] = "No fragments in this range."
    return payload


def _list_materials(kb: KnowledgeService, args: ListMaterialsArgs) -> dict[str, Any]:
    folder = _folder(kb, args.folder)
    records = [record for record in kb.materials(folder_id=folder.id if folder else None, kind=args.kind)
               if _allowed(record.id)]  # newest first; only what the chat's sources allow (Q1 n78 L-2)
    if args.recent is not None:
        records = records[: args.recent]
    key = _page_key(kb, args, [record.id for record in records])
    offset, _ = _position(key, args.offset)
    names = _folder_names(kb)
    window = [_material_brief(record, names) for record in records[offset:offset + args.limit]]
    payload: dict[str, Any] = {"total": len(records), "offset": offset}
    chosen, cut = _fit("skaz_list_materials", payload, "materials", window, DEFAULT_MAX_OUTPUT_BYTES)
    following = offset + len(chosen)
    payload.update(materials=chosen, has_more=following < len(records) or cut,
                   next_offset=_marker(key, following) if following < len(records) else None)
    return _dated_hits(kb, "skaz_list_materials", payload)


def _list_folders(kb: KnowledgeService, args: ListFoldersArgs) -> dict[str, Any]:
    scope = SOURCE_FILTER.get()
    if scope is None:
        folders = [{"id": f.id, "name": f.name, "system": f.system, "materials": f.material_count}
                   for f in kb.folders()]
    else:
        allowed_ids, counts = _allowed_folders(kb, scope)
        folders = [{"id": f.id, "name": f.name, "system": f.system, "materials": counts.get(f.id, 0)}
                   for f in kb.folders() if f.id in allowed_ids]
    key = _page_key(kb, args, [f["id"] for f in folders])
    offset, _ = _position(key, args.offset)
    payload: dict[str, Any] = {}
    chosen, cut = _fit("skaz_list_folders", payload, "folders", folders[offset:], DEFAULT_MAX_OUTPUT_BYTES)
    payload.update(folders=chosen, has_more=cut,
                   next_offset=_marker(key, offset + len(chosen)) if cut else None)
    return payload


def _recent_speech(kb: KnowledgeService, args: RecentSpeechArgs) -> dict[str, Any]:
    if args.material_id is None:
        # The BB session scope already limits this list to the attached recording.
        permitted = (item for item in kb.materials() if item.kind in TIMED_KINDS and _allowed(item.id))
        newest = next(permitted, None)
        if newest is None:
            return {"fragments": [], "has_more": False, "note": "No recordings yet"}
        record = newest
    else:
        record = _material(kb, args.material_id)
    if record.kind not in TIMED_KINDS:
        raise ToolInputError("This material is not a recording or video; use skaz_read_material.")
    excluded = _excluded(kb, record.id)
    until, selected = kb.material_repo.recent_speech(record.id, args.minutes, excluded)
    payload: dict[str, Any] = {"material": _head(kb, record),
                               "requested_minutes": args.minutes,
                               "still_recording": record.status == "recording"}
    if until is None:
        payload.update(fragments=[], transcribed_until_ms=None, has_more=False,
                       note="No speech has been transcribed yet.")
        return payload
    since = max(0, until - args.minutes * 60_000)
    payload.update(
        transcribed_until_ms=until, transcribed_until=format_timestamp(until),
        window_from_ms=since, window_from=format_timestamp(since),
        note=("Only speech transcribed so far is included; the newest moments of a live recording "
              "may not be transcribed yet."),
    )
    chosen, cut = _fit("skaz_recent_speech", payload, "fragments", [_fragment(f) for f in selected],
                       MATERIAL_READ_MAX_OUTPUT_BYTES, newest_first=True)
    payload.update(fragments=chosen, has_more=cut or any(f.get("text_truncated") for f in chosen),
                   omitted_older_fragments=len(selected) - len(chosen))
    if chosen and chosen[0].get("start_ms") is not None:
        payload["covered_from"] = format_timestamp(int(chosen[0]["start_ms"]))
    return payload


def _get_fragment(kb: KnowledgeService, args: GetFragmentArgs) -> dict[str, Any]:
    record = _material(kb, args.material_id)
    excluded = _excluded(kb, record.id)
    if args.seg in excluded:
        raise ToolInputError(EXCLUDED_FRAGMENT)
    found = kb.material_repo.window(record.id, args.seg, args.seg, limit=1) if args.seg <= MAX_DB_INT else []
    if not found:
        raise ToolInputError("Fragment not found in this material.")
    fragment = found[0]
    resume, offset = _resume(kb, args, excluded)
    if resume and resume != fragment:
        raise ToolInputError(_RESTART)
    payload: dict[str, Any] = {
        "material": _head(kb, record),
        "previous_seg": kb.material_repo.adjacent(record.id, fragment.ordinal, excluded, previous=True),
        "next_seg": kb.material_repo.adjacent(record.id, fragment.ordinal, excluded, previous=False),
    }
    chosen, _ = _fit("skaz_get_fragment", payload, "fragment", [_piece(fragment, offset)],
                     DEFAULT_MAX_OUTPUT_BYTES - _PAGE_RESERVE)
    payload["fragment"] = chosen[0]
    end_char = _piece_boundary(chosen[0], offset)
    payload["has_more"] = end_char is not None
    if end_char is not None:
        payload["next_cursor"] = _passage_cursor(args, fragment, end_char, excluded)
    return payload


#: P1 rules every block shares (the full ones; the chat instructions carry only the block index).
BLOCK_RULES = (
    "Write each block as a fenced ```skaz-block with exactly one JSON object and nothing else inside.",
    "Every item needs cite (a fragment m:<material_id>:<seg>|<exact words>, a page p:<page_id>, or the "
    "URL of a web search result of this chat) or basis \"agent\" for your own general knowledge.",
    "An item whose source doesn't exist, or whose data doesn't fit the schema, is hidden; a block with "
    "unknown fields or broken JSON is not drawn at all.",
    "Plain text only inside blocks: no Markdown, no HTML, no citation tokens in the text.",
    "Explain the block in a sentence of text around it; don't repeat its items in the text.",
    "Layout, only when the user asks for one or the blocks are clearly parallel: \"beside\": true puts a "
    "short block beside the block right before it (up to 3 in a row); \"link\": \"<short label>\" draws a "
    "labelled arrow from the block right before it. Both need the two blocks to follow each other with no "
    "text between them.",
)


#: The blocks the chat still offers besides the canvas (older kinds stay drawable in old answers).
OFFERED_BLOCKS = ("self_check",)
#: Rules of the canvas (``answer_blocks.canvas``), returned with its catalog.
CANVAS_RULES = (
    "Write a ```skaz-canvas fence of A2UI v1.0 JSONL messages — 1 or 2 small components per JSON line: "
    "optional {\"updateDataModel\": {\"path\": \"/\", \"value\": {...}}} and "
    "{\"updateComponents\": {\"components\": [...]}}. "
    "version, surfaceId and createSurface may be left out.",
    "Start with updateDataModel (if used) and \"root\", then stream each component on its own line top-down "
    "(never pack the whole canvas onto one giant line) so the user watches the canvas build live.",
    "Each component is {\"id\", \"component\": <name>, ...its fields}; children are referred to by id and "
    "each component sits in one place. At most 80 components, 8 levels deep.",
    "A component that doesn't fit its schema is left out; a canvas whose root can't be drawn is not drawn.",
    "Local exploration only: Slider, Choice, Toggle and Scene.onSelect bind to local @path state and pure "
    "local @call functions (calc, format, when). When explaining systems with adjustable parameters or "
    "modes, prefer updateDataModel + Slider/Choice/Toggle + @call so the user can explore live. "
    "Never emit actions, links, user prompts or tool calls.",
    "One focused visual per canvas woven inline into the prose at the logical moment: split distinct visuals "
    "(e.g., diagram, table, chart) into separate small ```skaz-canvas blocks (up to 3 per answer) instead of "
    "one giant canvas. Inside an interactive canvas put the title and visual (Scene or Chart) first, "
    "optional Stat readouts next, and compact controls below the visual. Prefer one Choice segmented "
    "selector for sequential steps/modes instead of rows of Toggles; format numeric Stat values cleanly with "
    "@call: format.",
    "Keep each JSONL line cleanly balanced (updateComponents ends in }]}}).",
    "Scene draws safe SVG primitives (circle, ellipse, rect, line with arrows, polyline, polygon, path, "
    "parametric curve, text, group) using tones (ink, muted, accent, positive, negative, caution, info) "
    "and fills (none, solid, soft, hatch, dots, grid, stripe). Give Scene boxes generous width/spacing and "
    "short 1-3 word labels; every separate ```skaz-canvas fence needs its own component with id \"root\". "
    "Chart supports discrete values or formula expr.",
    "Text, List, Table and Stat support Markdown and $math$. No citation tokens inside: cite the "
    "sources right after the closing fence.",
)

def _answer_blocks(_kb: KnowledgeService, args: AnswerBlocksArgs) -> dict[str, Any]:
    wanted = [name.strip() for name in args.names]
    specs, _unknown = answer_blocks.known([name for name in wanted if name in OFFERED_BLOCKS])
    unknown = sorted({name for name in wanted if name != canvas.KIND and name not in OFFERED_BLOCKS})
    result: dict[str, Any] = {
        "blocks": [{"name": spec.name, "when": spec.when, "schema": input_schema(spec.schema),
                    "example": answer_blocks.example_fence(spec)} for spec in specs],
        "unknown": unknown,
        "available": [canvas.KIND, *OFFERED_BLOCKS],
        "rules": list(BLOCK_RULES[:4]) if specs else [],
    }
    if canvas.KIND in wanted:
        result["canvas"] = {**_shared_schemas(canvas.catalog()), "rules": list(CANVAS_RULES),
                            "example": canvas.fence(canvas.EXAMPLE)}
    if unknown:
        result["hint"] = ("Tables, charts, key numbers, comparisons and overviews are drawn as a canvas: "
                          "ask for \"canvas\".")
    return result


def _shared_schemas(found: dict[str, Any]) -> dict[str, Any]:
    """Say a field schema that many components and shapes repeat once, under a name of its own."""
    uses: dict[str, list[tuple[dict[str, Any], str]]] = {}

    def visit(node: Any) -> None:
        if isinstance(node, list):
            for item in node:
                visit(item)
        elif isinstance(node, dict):
            for key, value in node.items():
                if key == "properties" and isinstance(value, dict):
                    for name, schema in value.items():
                        uses.setdefault(json.dumps(schema, sort_keys=True), []).append((value, name))
                visit(value)

    visit([found["$defs"], found["components"]])
    shared: dict[str, Any] = {}
    for text, places in uses.items():
        if len(places) < 3 or len(text) < 60:
            continue
        names = {name for _owner, name in places}
        schema = json.loads(text)
        types = "".join(str(option["type"]).capitalize() for option in schema.get("anyOf", ())
                        if isinstance(option, dict) and "type" in option)
        name = names.pop() if len(names) == 1 else types or "Field"
        number = 1
        while (unique := name if number == 1 else f"{name}{number}") in shared or unique in found["$defs"]:
            number += 1
        shared[unique] = schema
        for owner, field in places:
            owner[field] = {"$ref": f"#/$defs/{unique}"}
    return {**found, "$defs": {**found["$defs"], **shared}}


def block_catalog() -> dict[str, Any]:
    """The canvas components and the self_check schema in one piece, for the skill that explains them."""
    found: dict[str, Any] = canvas.catalog()
    specs, _unknown = answer_blocks.known(OFFERED_BLOCKS)
    return {
        # The rules that come with it already show an example. The whole result, wrapped and escaped
        # by the agent, stays below the 40 KB where some agents cut a tool result in the middle.
        "canvas": {**_shared_schemas(found), "rules": list(CANVAS_RULES)},
        "blocks": [{"name": spec.name, "schema": input_schema(spec.schema),
                    "example": answer_blocks.example_fence(spec)} for spec in specs],
        "block_rules": list(BLOCK_RULES[:4]),
    }

def _grep(kb: KnowledgeService, args: GrepArgs) -> dict[str, Any]:
    from .library_navigation import grep

    if args.material_id is not None:
        _material(kb, args.material_id)
    return _dated_hits(kb, "skaz_grep", grep(kb, args))


def _neighbors(kb: KnowledgeService, args: NeighborsArgs) -> dict[str, Any]:
    from .library_navigation import neighbors

    return neighbors(kb, args)


TOOLS: tuple[SkazTool, ...] = (
    SkazTool(
        "skaz_wiki_index",
        "List the wiki catalog (page id, kind, title, aliases, folders, short summary). "
        "Use when browsing what wiki pages exist or finding a page_id by kind/folder. "
        "Do NOT use to search inside page or material text — use skaz_search instead.",
        WikiIndexArgs, _wiki_index,
    ),
    SkazTool(
        "skaz_read_page",
        "Read one wiki page by page_id or exact title/alias (returns block ids, kind, owner, citations). "
        "Use when inspecting a wiki page's contents or tracing its source citations. "
        "REQUIRED before skaz_wiki_edit_page or skaz_wiki_propose_fix to get exact block_id and text. "
        "Note: kind='analysis' pages are saved AI answers — cite primary materials, not them.",
        ReadPageArgs, _read_page,
    ),
    SkazTool(
        "skaz_search",
        "DEFAULT ENTRY POINT: ranked full-text search across materials, transcripts, and wiki pages/blocks. "
        "Use FIRST whenever you need facts, quotes, or to locate which source covers a topic. "
        "Pass 2-5 distinctive keywords (shorten query if empty); use format='titles' to scout "
        "sources cheaply. "
        "Do NOT browse with skaz_list_materials or dump whole files with skaz_read_material "
        "before searching. "
        "Workflow: search -> open matching passages with skaz_read_material or "
        "skaz_get_fragment before citing.",
        SearchArgs, _search,
    ),
    SkazTool(
        "skaz_grep",
        "Exact substring or RE2 regex search across indexed source fragments and wiki blocks. "
        "Use when looking for exact symbols, codes, numbers, spelling variants, or regex "
        "patterns that keyword search misses. "
        "Do NOT use for general topic or title lookup — use skaz_search instead. Open "
        "originals before citing.",
        GrepArgs, _grep,
    ),
    SkazTool(
        "skaz_neighbors",
        "List wiki pages linked to or mentioning a given page_id. "
        "Use when exploring related concepts after reading a wiki page. "
        "Do NOT use to find primary source fragments — use skaz_read_page or skaz_search.",
        NeighborsArgs, _neighbors,
    ),
    SkazTool(
        STATUS,
        "Optional progress summary of topics, publication dates, unread leads, and external "
        "vs opened pages in this turn. "
        "Use ONLY during large multi-source synthesis to check gaps or verify claims against opened quotes. "
        "Do NOT call for simple or single-source questions — never required.",
        ResearchStatusArgs,
    ),
    SkazTool(
        "skaz_read_material",
        "Read a sequential window of fragments from one material (transcript, PDF, article) "
        "with seg, time, speaker, page. "
        "Use AFTER skaz_search to read context around hits, or when summarizing a known range "
        "(pass page, from_seg/to_seg or around_ms). Use next_cursor to continue within the same selection. "
        "Do NOT call unbounded to search a long material — run skaz_search(material_id=...) first. "
        "For one exact seg, use skaz_get_fragment instead.",
        ReadMaterialArgs, _read_material, max_output_bytes=MATERIAL_READ_MAX_OUTPUT_BYTES,
    ),
    SkazTool(
        "skaz_list_materials",
        "Browse material metadata (id, title, kind, status, folder, fragment count), newest first. "
        "Use when the user asks what was added recently, what is in a folder, or to find a "
        "material_id by title/kind. "
        "Do NOT use to search inside material content — use skaz_search instead.",
        ListMaterialsArgs, _list_materials,
    ),
    SkazTool(
        "skaz_list_folders",
        "List library folders (id, name, material count). "
        "Use when the user asks what folders exist or before filtering another tool by an "
        "unknown folder name.",
        ListFoldersArgs, _list_folders,
    ),
    SkazTool(
        "skaz_recent_speech",
        "Read the last N minutes transcribed so far from a recording or video ('what did I miss?'). "
        "Use ONLY for timed audio/video recordings. "
        "Do NOT use for PDFs, articles, or text notes — use skaz_read_material instead.",
        RecentSpeechArgs, _recent_speech, max_output_bytes=MATERIAL_READ_MAX_OUTPUT_BYTES,
    ),
    SkazTool(
        "skaz_get_fragment",
        "Fetch one exact fragment by material_id + seg (with previous_seg/next_seg). "
        "Use when you already have a seg number (e.g. from a citation or snippet) and need "
        "its verbatim text. Use next_cursor for the rest of a split segment. "
        "Do NOT call in a loop for consecutive fragments — use skaz_read_material(from_seg, to_seg).",
        GetFragmentArgs, _get_fragment,
    ),
    SkazTool(
        "skaz_answer_blocks",
        "Fetch the canvas component catalog (\"canvas\": A2UI layouts, tables, charts, vector Scene "
        "architecture/mechanism drawings, local Sliders/Choices/Toggles and pure calc/format/when bindings) "
        "or the self_check block schema, with "
        "streaming rules and an example. "
        "The visuals skill already includes this catalog. If you have not read visuals, "
        "MUST call before the first ```skaz-canvas or ```skaz-block of a chat — never guess fields. "
        "Do NOT call for plain prose, code, greetings, or short answers.",
        AnswerBlocksArgs, _answer_blocks, own_data=True, max_output_bytes=60_000,
    ),
)
TOOL_NAMES: tuple[str, ...] = tuple(tool.name for tool in TOOLS)


class ToolRegistry:
    """The tools bound to one knowledge service. Read-only; safe to call from parallel runs."""

    def __init__(self, kb: KnowledgeService, tools: Sequence[SkazTool] = TOOLS) -> None:
        names = [tool.name for tool in tools]
        if len(set(names)) != len(names) or any(not name.startswith("skaz_") for name in names):
            raise ValueError("SKAZ tool names must be unique and start with skaz_")
        self.kb = kb
        self._tools = {tool.name: tool for tool in tools}
        self._specs = {tool.name: tool.spec() for tool in tools}
        self.library_reads = LibraryReads()
        self.research = ResearchMemory()
        #: N7-4: what a chat's sources allow its library tools to give (``permissions.source_scope``).
        self.scope: ScopeHook | None = None
        self.check_result: Callable[[ToolContext, object], Awaitable[bool]] | None = None
        self.current_message: Callable[[str], str | None] | None = None
        self.count_context: Callable[[str, ContextKind, int], Awaitable[None]] | None = None

    @property
    def names(self) -> tuple[str, ...]:
        return tuple(self._tools)

    def add(self, tools: Sequence[SkazTool]) -> None:
        """Register more tools (the interactive ones, once their services exist); names stay unique."""
        for tool in tools:
            if tool.name in self._tools or not tool.name.startswith("skaz_"):
                raise ValueError("SKAZ tool names must be unique and start with skaz_")
            self._tools[tool.name] = tool
            self._specs[tool.name] = tool.spec()

    def get(self, name: str) -> SkazTool | None:
        return self._tools.get(name)

    def specs(self, names: Collection[str] | None = None) -> tuple[ToolSpec, ...]:
        """Specs in registry order; ``names`` narrows the set (unknown names are refused)."""
        if names is not None:
            unknown = set(names) - set(self._tools)
            if unknown:
                raise ValueError(f"Unknown SKAZ tools: {', '.join(sorted(unknown))}")
        return tuple(spec for name, spec in self._specs.items() if names is None or name in names)

    async def call(self, name: str, arguments: Any, context: ToolContext | None = None, *,
                   active: Callable[[], bool] | None = None) -> ToolOutcome:
        if context is not None and self.current_message is not None:
            message = self.current_message(context.run_id)
            if context.message_id is not None and context.message_id != message:
                return ToolOutcome("Library access ended for this message.", is_error=True)
            context = replace(context, message_id=message)
        tool = self._tools.get(name)
        if tool is None:
            return ToolOutcome(f"Unknown tool {name[:80]!r}.", is_error=True)
        try:
            args = tool.args.model_validate(arguments if arguments is not None else {})
        except ValidationError as error:
            return ToolOutcome(_describe(error) + _expected(tool, error), is_error=True)
        # A desktop activation can serve several consecutive messages. Capture identity
        # before any await so a late result cannot attach to the next message's notes.
        book = self.research.acquire(context.run_id) if context and name in TRACKED else None
        # N7-4: the chat's sources hold on every tool, the interactive ones (study tools) included.
        narrow: ResultNarrowing | None = None
        if self.scope is not None:
            refusal, narrow = await self.scope(name, args, context)
            if refusal is not None:
                return ToolOutcome(refusal, is_error=True)
        unavailable = ToolOutcome("Library access ended for this message.", is_error=True)
        scope = getattr(narrow, "scope", None)
        if book is not None and context is not None:
            book = self.research.bind(context.run_id, book, scope)
            if book is None or (active is not None and not active()):
                return unavailable
        if name == STATUS and isinstance(args, ResearchStatusArgs):
            outcome = await self._status(book or Notebook(), args, scope, active)
            if context and book and not self.research.current(context.run_id, book):
                return unavailable
            if self.check_result and context and not await self.check_result(context, scope):
                return unavailable
            return unavailable if active is not None and not active() else outcome
        ordinal = 0
        if context is not None and name in LIBRARY_READS:
            # Scope resolution can wait on disk while a run is stopped. Only validated, authorized
            # attempts enter the shared budget. An empty result, failure or cancellation never refunds it.
            if active is not None and not active():
                return unavailable
            reserved = await self.library_reads.reserve(context)
            if reserved is None or (active is not None and not active()):
                return unavailable
            if reserved == 0:
                return ToolOutcome(READ_LIMIT_NOTE, is_error=True)
            ordinal = reserved
        outcome = await self._execute(tool, args, context, narrow, ordinal=ordinal, book=book, active=active)

        def expired() -> bool:
            if active is not None and not active():
                return True
            return (book is not None and context is not None
                    and not self.research.current(context.run_id, book))

        kind = tool_kind(name)
        if (ordinal or book or kind) and expired():
            return unavailable
        if ordinal == MAX_LIBRARY_READS and outcome.is_error:
            outcome = ToolOutcome(f"{outcome.text} {READ_LIMIT_NOTE}", is_error=True)
        # Both dynamic Codex tools and MCP return this final, narrowed and size-checked text.
        if self.count_context and context and kind and not outcome.is_error:
            await self.count_context(context.run_id, kind, len(outcome.text))
            if expired():  # dispatch or scope may change during the accounting write
                return unavailable
        if self.check_result and context and not await self.check_result(context, scope):
            return unavailable
        return unavailable if expired() else outcome

    async def _status(self, book: Notebook, args: ResearchStatusArgs,
                      scope: SourceFilter | None, active: Callable[[], bool] | None) -> ToolOutcome:
        hidden = _Hidden(self.kb)
        known: dict[str, bool] = {}

        def withheld(mid: str, seg: int) -> bool:
            if mid not in known:
                known[mid] = ((scope is None or scope.allows(mid))
                              and self.kb.material_repo.get(mid) is not None)
            return not known[mid] or hidden(mid, seg)

        try:
            async with asyncio.timeout(DEFAULT_TIMEOUT_S):
                payload, checks = await asyncio.to_thread(book.status, self.kb, args, withheld)
        except ResearchInputError as error:
            return ToolOutcome(str(error), is_error=True)
        except Exception as error:
            log.error("Tool %s failed: %s", STATUS, type(error).__name__)
            return ToolOutcome("Research status unavailable. Continue with existing evidence.", is_error=True)
        text = render(STATUS, payload)
        while size(text) > DEFAULT_MAX_OUTPUT_BYTES and payload["topics"]:
            payload["topics"].pop()
            payload["next_offset"] = args.offset + len(payload["topics"])
            text = render(STATUS, payload)
        if active is None or active():
            book.commit(args.topics, checks)
        return ToolOutcome(text)

    async def _execute(self, tool: SkazTool, args: Any, context: ToolContext | None,
                       narrow: ResultNarrowing | None, *, ordinal: int = 0,
                       book: Notebook | None = None, active: Callable[[], bool] | None = None) -> ToolOutcome:
        if tool.run is not None:
            return await self._interactive(tool, args, context, narrow, book, active)
        stopped = threading.Event()

        def run() -> dict[str, Any]:
            assert tool.handler is not None
            if tool.name in {"skaz_search", "skaz_grep"}:
                with self.kb.db.search_reader(stopped):
                    return tool.handler(self.kb, args)
            return tool.handler(self.kb, args)

        token = SOURCE_FILTER.set(getattr(narrow, "scope", None))
        try:
            async with asyncio.timeout(tool.timeout_s):
                payload = await asyncio.to_thread(run)
        except ToolInputError as error:
            return ToolOutcome(str(error), is_error=True)
        except TimeoutError as error:
            log.error("Tool %s failed: %s", tool.name, type(error).__name__)
            return ToolOutcome("The library took too long to answer. Try a smaller request.", is_error=True)
        except Exception as error:
            log.error("Tool %s failed: %s", tool.name, type(error).__name__)
            return ToolOutcome("The library could not be read right now.", is_error=True)
        finally:
            stopped.set()
            SOURCE_FILTER.reset(token)
        if narrow is not None:
            narrowed = narrow(payload)
            if isinstance(narrowed, str):
                return ToolOutcome(narrowed, is_error=True)
            payload = narrowed
        text = (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) if tool.own_data
                else render(tool.name, payload))
        if size(text) > tool.max_output_bytes:
            return ToolOutcome("The result is too large. Ask for less (smaller range or limit).",
                               is_error=True)
        if book is not None and (active is None or active()):
            extras = book.record(tool.name, args, payload, ordinal)
            if extras:
                augmented = render(tool.name, {**payload, **extras})
                if size(augmented) <= tool.max_output_bytes - 256:
                    payload.update(extras)
                    text = augmented
        if ordinal == MAX_LIBRARY_READS:
            # Keep the four-line data envelope used by both progress decoders. If the
            # answer exactly fills the output budget, never displace the last evidence.
            last = {**payload, "library_reads_remaining": 0, "limit_note": READ_LIMIT_NOTE}
            final = render(tool.name, last)
            if size(final) <= tool.max_output_bytes:
                return ToolOutcome(final)
        return ToolOutcome(text)


    @staticmethod
    async def _interactive(tool: SkazTool, args: Any, context: ToolContext | None,
                           narrow: ResultNarrowing | None = None, book: Notebook | None = None,
                           active: Callable[[], bool] | None = None) -> ToolOutcome:
        """Human waits pause this call's deadline. Disk writes drain before cancellation escapes."""
        assert tool.run is not None
        token = SOURCE_FILTER.set(getattr(narrow, "scope", None))
        try:
            async with tool_timeout(tool.timeout_s):
                payload = await tool.run(context, args)
            if narrow is not None:
                narrowed = narrow(payload)
                if isinstance(narrowed, str):
                    return ToolOutcome(narrowed, is_error=True)
                payload = narrowed
        except ToolInputError as error:
            return ToolOutcome(str(error), is_error=True)
        except TimeoutError:
            return ToolOutcome("The tool timed out. Check whether the action finished before retrying.",
                               is_error=True)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log.error("Tool %s failed: %s", tool.name, type(error).__name__)
            return ToolOutcome("SKAZ could not do this right now.", is_error=True)
        finally:
            SOURCE_FILTER.reset(token)
        text = (render(tool.name, payload, web=not tool.user_file)
                if tool.untrusted_result and payload.get("status") == "ok" else
                json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
        if size(text) > tool.max_output_bytes:
            return ToolOutcome("The result is too large.", is_error=True)
        if book is not None and (active is None or active()):
            if tool.name == "skaz_web_read":
                book.observe_page(payload, redirected=getattr(args, "mode", "html") == "html")
            elif tool.name in EXTERNAL_SEARCHES:
                book.observe_results(payload)
        return ToolOutcome(text, is_error=payload.get("status") == "error")


def _expected(tool: SkazTool, error: ValidationError) -> str:
    """The format, when the agent guessed it. Some agents load tool schemas late and call without them."""
    if not any(item["type"] in ("missing", "extra_forbidden") or item["type"].endswith("_type")
               for item in error.errors()):
        return ""
    if tool.args is ListFoldersArgs:
        return "\nPass {} or just offset (a row number or the previous next_offset)."
    schema = json.dumps(tool.input_schema, ensure_ascii=False, separators=(",", ":"))
    return f"\nCall {tool.name} again with arguments in this format: {schema}"


def _describe(error: ValidationError) -> str:
    parts = []
    for item in error.errors()[:3]:
        location = ".".join(str(piece) for piece in item.get("loc", ()))
        message = str(item.get("msg", "invalid value")).removeprefix("Value error, ")
        if location == "material_id" and item["type"] == "string_pattern_mismatch":
            message = "Material not found. Use the material ID from a search result."
        parts.append(f"{location}: {message}" if location else message)
    return "Invalid arguments: " + "; ".join(parts)
