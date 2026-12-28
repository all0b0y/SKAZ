"""The four wiki tools of chat agents (decisions P1, P2, P4; contract of phase P).

``skaz_wiki_create_page``, ``skaz_wiki_edit_page``, ``skaz_wiki_rename_page`` and
``skaz_wiki_delete_page`` take page ids and block ids — never paths — so nothing
outside ``Wiki/`` can be named (``Materials/`` and ``.skaz/`` are out of reach by
construction). Each call:

1. is checked before the user is asked: the page exists and is not ``index``/``log``;
   the user's own notes (``user``, ``user_edited``, unmarked paragraphs, blocks edited
   outside SKAZ) are never changed or removed; every citation is checked mechanically
   like ingest's layer 4 (the fragment exists, is not excluded, and holds the quote
   verbatim, at least ``MIN_QUOTE_CHARS`` long) — a block with an unchecked citation is
   refused with the reason; text that reads like instructions to an AI is refused
   (layer 5); model text is made inert for the page format (only resolved page links, no ``%%``);
2. waits for the user through :class:`~.broker.PermissionBroker` (no timeout);
3. is applied by SKAZ's own writer under the library write lock (markers, ``owner=agent``,
   block hashes, B3), re-checked against the file as it is then; the files it touches
   are kept as they were before, so Undo can put them back while nobody changed them.

The agent gets ``{"status": "applied" | "denied" | "cancelled", "reason"?, "page_id"?}``.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import re
import sqlite3
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

from pydantic import Field, model_validator

from ...native_io import disk_call, drain_on_cancel
from ..agents.tools import SkazTool, ToolContext, ToolInputError, _Args
from ..chats.resolve import MaterialReader
from ..errors import KnowledgeError, NameTaken, NotFound, storage_failure
from ..ids import new_id
from ..ingest.checks import MIN_QUOTE_CHARS, clean_text, clean_title
from ..ingest.merged import merged_of, with_merged
from ..ingest.pages import SourceRef, insert_into_section, spaced
from ..ingest.protocols import IdentityTextLayer, TextLayer
from ..library.fsio import write_atomic
from ..library.layout import STUDY_KINDS
from ..library.names import FORBIDDEN_CHARACTERS, validate_name
from ..markdown.page import Block, BlockKind, Cite, PageDocument, PageMeta, Part, parse_page
from ..markdown.text import name_key
from ..service import KnowledgeService
from ..sources.guard.detector import detect_instruction
from ..wiki import recovery
from ..wiki.edit import insert_after, readable_text
from ..wiki.graph import NAV_IDS
from ..wiki.links import LinkResolver
from ..wiki.nav import folders_of, refresh_concept_nav
from ..wiki.page_ops import _linking_pages
from ..wiki.pages_io import PageChanging, forget_page, is_user_part, page_path, reindex, rewrite, user_parts
from ..wiki.service import WikiService
from .broker import PermissionBroker, PermissionConflict, Verdict
from .store import PermissionKind, PermissionRecord, RunRef

log = logging.getLogger(__name__)

AgentBlockKind = Literal["from_source", "connection", "explanation"]
NewPageKind = Literal["concept", "note", "analysis"]
WIKI_TOOL_NAMES = (
    "skaz_wiki_create_page", "skaz_wiki_edit_page", "skaz_wiki_rename_page", "skaz_wiki_delete_page",
)
SERVICE_FILES = frozenset({"Wiki/index.md", "Wiki/log.md"})
MAX_BLOCK_CHARS = 4_000
MAX_CHANGES = 50
LABELS = {"add": "Added", "replace": "Changed", "remove": "Removed"}

NOT_IN_CHAT = "Wiki changes are only possible in a chat with the user."
INDEX_LOG = "Wiki/index.md and Wiki/log.md are written by SKAZ; agents can't change them."
STUDY_PAGES = "Saved decks and tests aren't wiki pages; agents can't change them with the wiki tools."
USER_NOTE = "Block {block} is the user's own note: it stays untouched. Add a new block instead."
NAVIGATION = "Block {block} is navigation SKAZ writes itself; leave it."
INSTRUCTIONS = "{label}: the text reads like instructions to an AI, so SKAZ won't put it in the wiki."
CHANGED = ("“{title}” changed after the preview was shown. Nothing was applied. "
           "Read the page again.")
UNDO_CHANGED = "“{title}” changed after the agent's change, so SKAZ can't undo it any more."
NOT_UNDOABLE = "Only an applied change can be undone."
DENIED = "The user declined this change."
CANCELLED = "The request was cancelled."


# -- arguments ------------------------------------------------------------------------------------


class CitationIn(_Args):
    material_id: str = Field(min_length=1, max_length=120, description="Material id (mat-…).")
    seg: int = Field(ge=1, le=10_000_000, description="Fragment number (the N in seg-N).")
    quote: str = Field(min_length=1, max_length=2_000,
                       description="The exact words of that fragment the block relies on, copied verbatim.")


class BlockIn(_Args):
    text: str = Field(min_length=1, max_length=MAX_BLOCK_CHARS,
                      description="One paragraph of plain Markdown; citations go in `citations`.")
    kind: AgentBlockKind | None = Field(
        default=None, description="from_source = stated in a cited source (default when cited); connection = "
                                  "your inference between two cited fragments; explanation = your own words, "
                                  "no citations (default when nothing is cited).")
    citations: list[CitationIn] = Field(default_factory=list, max_length=8)


class CreatePageArgs(_Args):
    title: str = Field(min_length=1, max_length=120, description="Human page title (also the file name).")
    kind: NewPageKind = Field(description="concept (a term), note (notes on a material) or analysis.")
    blocks: list[BlockIn] = Field(min_length=1, max_length=MAX_CHANGES)


class ChangeIn(_Args):
    op: Literal["add", "replace", "remove"]
    block_id: str | None = Field(default=None, min_length=1, max_length=120,
                                 description="The block to replace or remove (c-… from skaz_read_page).")
    after_block_id: str | None = Field(default=None, min_length=1, max_length=120,
                                       description="add: put the new block right after this one "
                                                   "(else at the end of its section).")
    text: str | None = Field(default=None, min_length=1, max_length=MAX_BLOCK_CHARS)
    kind: AgentBlockKind | None = None
    citations: list[CitationIn] | None = Field(default=None, max_length=8)

    @model_validator(mode="after")
    def _shape(self) -> ChangeIn:
        if self.op in ("replace", "remove") and self.block_id is None:
            raise ValueError(f"{self.op} needs block_id.")
        if self.op in ("add", "replace") and self.text is None:
            raise ValueError(f"{self.op} needs text.")
        if self.op == "remove" and (self.text is not None or self.citations):
            raise ValueError("remove takes only block_id.")
        if self.op != "add" and self.after_block_id is not None:
            raise ValueError("after_block_id is only for add.")
        return self


class EditPageArgs(_Args):
    page_id: str = Field(min_length=1, max_length=120)
    changes: list[ChangeIn] = Field(min_length=1, max_length=MAX_CHANGES)


class RenamePageArgs(_Args):
    page_id: str = Field(min_length=1, max_length=120)
    title: str = Field(min_length=1, max_length=120)


class DeletePageArgs(_Args):
    page_id: str = Field(min_length=1, max_length=120)


# -- plans ------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class FileState:
    """One file an applied change touched: its bytes before (``None`` = absent) and its hash after."""

    rel: str
    before: bytes | None
    after_sha: str | None

    def to_json(self) -> dict[str, Any]:
        return {"rel": self.rel, "after_sha": self.after_sha,
                "before": base64.b64encode(self.before).decode("ascii") if self.before is not None else None}

    @classmethod
    def from_json(cls, data: dict[str, Any]) -> FileState:
        raw = data.get("before")
        return cls(str(data["rel"]), base64.b64decode(raw) if isinstance(raw, str) else None,
                   data.get("after_sha") if isinstance(data.get("after_sha"), str) else None)


@dataclass
class Plan:
    kind: PermissionKind
    page_id: str | None
    title: str
    preview: dict[str, Any]
    #: Applies the change (worker thread, under the write lock); returns the page id.
    apply: Callable[[], str]
    #: Files the change may touch (absolute), snapshotted right before ``apply``.
    touched: Callable[[], list[Path]] = field(default=lambda: [])
    recovery_id: str | None = None


def _sha(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except FileNotFoundError:
        return None


def _read(path: Path) -> bytes | None:
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def _change(op: str, before: Block | None, after: Block | None) -> dict[str, Any]:
    block = after or before
    assert block is not None
    return {"op": op, "block_id": block.id, "label": LABELS[op], "block_kind": block.kind,
            "before": readable_text(before.body) if before else None,
            "after": readable_text(after.body) if after else None,
            "citations_before": len(before.cites) if before else 0,
            "citations_after": len(after.cites) if after else 0}


def _summary(changes: Sequence[dict[str, Any]]) -> dict[str, Any]:
    count = {op: sum(1 for change in changes if change["op"] == op) for op in LABELS}
    return {"added": count["add"], "changed": count["replace"], "removed": count["remove"],
            "user_notes_untouched": True}


_STRUCTURE = re.compile(
    r"^\s*(?:(?:[-+*]|\d+[.)]|#{1,6})(?:\s|$)|`{3,}|~{3,}|\|.+\||:?-{2,}:?\s*\||={3,}\s*$)"
)
_PAGE_LINK = re.compile(r"(?<!\[)\[\[([^\[\]|\r\n]+)(?:\|([^\[\]|\r\n]+))?\]\](?!\])")


def _page_targets(kb: KnowledgeService, blocks: Sequence[BlockIn | ChangeIn]) -> dict[str, str]:
    """Only unambiguous wiki titles, never model-supplied paths or anchors."""
    names = {m[1].strip() for block in blocks for m in _PAGE_LINK.finditer(block.text or "")}
    names = {n for n in names if n and not FORBIDDEN_CHARACTERS.intersection(n)}
    if not names:
        return {}
    resolver = LinkResolver(kb.db, targets=names)
    targets: dict[str, str] = {}
    for name in names:
        page_id = resolver.resolve(name).page_id
        page = kb.page_repo.get(page_id) if page_id else None
        if not page or page.kind in STUDY_KINDS or name_key(page.title) != name_key(name):
            continue
        path = page.rel_path
        if (path.startswith("Wiki/") and path not in SERVICE_FILES and path.endswith(".md")
                and ".." not in Path(path).parts and "%%" not in path
                and not any(c in path for c in "[]|#\r\n\\")):
            targets[name] = path.removesuffix(".md")
    return targets


def _paragraph(raw: str, label: str, targets: dict[str, str]) -> str:
    if any(_STRUCTURE.match(line) for line in raw.splitlines()):
        raise ToolInputError(f"{label}: one paragraph per block. Send each list item as its own block.")
    # Protect only the links we construct. All other text still goes through clean_text.
    marker = "\ufffc"
    links: list[str] = []

    def resolve(match: re.Match[str]) -> str:
        name = match[1].strip()
        words = clean_text(match[2] or name)
        if not words or name not in targets:
            return words
        links.append(f"[[{targets[name]}|{words}]]")
        return marker

    text = clean_text(_PAGE_LINK.sub(resolve, raw.replace(marker, " ")))
    # clean_text collapses only one pair at a time. Nested brackets must stay inert.
    text = re.sub(r"\[{2,}", "[", text)
    values = iter(links)
    return re.sub(marker, lambda _: next(values), text)


class WikiEditor:
    """The wiki tools' work: checks, the user's decision, the change by SKAZ's writer, Undo."""

    def __init__(self, kb: KnowledgeService, wiki: WikiService, broker: PermissionBroker, *,
                 language: Callable[[], str], text_layer: Callable[[], TextLayer] | None = None) -> None:
        self.kb = kb
        self.wiki = wiki
        self.broker = broker
        self._language = language
        self._text_layer = text_layer or (lambda: IdentityTextLayer())
        #: The chat answer behind a run id; set by the chat service (``ChatService.run_ref``).
        self.runs: Callable[[str], RunRef | None] = lambda _run_id: None

    # -- tools ------------------------------------------------------------------------------------

    def tools(self, *, runs: Callable[[str], RunRef | None] | None = None) -> tuple[SkazTool, ...]:
        return (
            SkazTool(
                "skaz_wiki_create_page",
                "ONLY when the user explicitly asks to create a wiki page (waits for "
                "Allow/Deny) — NEVER proactively. "
                "Workflow: read source fragments first (skaz_search -> "
                "skaz_read_material/skaz_get_fragment) so every "
                "from_source citation quote is verbatim. "
                "One paragraph per block. Link a wiki page with [[Title]].",
                CreatePageArgs, run=self._tool(self.plan_create, runs), timeout_s=None,
            ),
            SkazTool(
                "skaz_wiki_edit_page",
                "ONLY when the user explicitly asks to edit a wiki page (waits for "
                "Allow/Deny) — NEVER proactively. "
                "Workflow: call skaz_read_page first for exact page_id/block_id; user notes "
                "cannot be modified or removed "
                "(add a new block instead). One paragraph per block. Link a wiki page with [[Title]]. "
                "Replacing a block without citations removes its existing citations. "
                "Never retry if denied.",
                EditPageArgs, run=self._tool(self.plan_edit, runs), timeout_s=None,
            ),
            SkazTool(
                "skaz_wiki_rename_page",
                "ONLY when the user explicitly asks to rename a wiki page (waits for "
                "Allow/Deny) — NEVER proactively. "
                "Pass page_id from skaz_wiki_index or skaz_read_page; incoming links update automatically.",
                RenamePageArgs, run=self._tool(self.plan_rename, runs), timeout_s=None,
            ),
            SkazTool(
                "skaz_wiki_delete_page",
                "ONLY when the user explicitly asks to delete a wiki page (always waits for "
                "Allow/Deny) — NEVER proactively. "
                "Pass page_id from skaz_wiki_index or skaz_read_page; unlinks references "
                "while keeping source materials.",
                DeletePageArgs, run=self._tool(self.plan_delete, runs), timeout_s=None,
            ),
        )

    def _tool(self, planner: Callable[[RunRef, Any], Plan],
              runs: Callable[[str], RunRef | None] | None) -> Callable[[ToolContext | None, Any], Any]:
        async def run(context: ToolContext | None, args: Any) -> dict[str, Any]:
            lookup = self.runs if runs is None else runs
            ref = await disk_call(lookup, context.run_id) if context is not None else None
            if ref is None:
                raise ToolInputError(NOT_IN_CHAT)
            plan = await disk_call(planner, ref, args)
            return await self.ask_and_apply(ref, plan, active=runs)

        return run

    async def ask_and_apply(self, ref: RunRef, plan: Plan, *,
                            active: Callable[[str], RunRef | None] | None = None) -> dict[str, Any]:
        try:
            # Leave headroom for the harness to receive a cancelled result and continue.
            async with asyncio.timeout(240 if active is not None else None) as deadline:
                verdict: Verdict = await self.broker.request(
                    ref, plan.kind, page_id=plan.page_id, title=plan.title, preview=plan.preview,
                    deadline=deadline,
                )
        except TimeoutError:
            return {"status": "cancelled", "reason": "This approval expired. Ask the user to try again."}
        record = verdict.permission
        if verdict.status == "denied":
            return {"status": "denied", "reason": record.reason or DENIED}
        if verdict.status != "allowed":
            return {"status": "cancelled", "reason": record.reason or CANCELLED}
        # Cancellation may interrupt waiting for consent, but not separate a write from its Undo.
        return await drain_on_cancel(self._commit(record, plan, ref, active))

    async def _commit(self, record: PermissionRecord, plan: Plan, ref: RunRef,
                      active: Callable[[str], RunRef | None] | None) -> dict[str, Any]:
        try:
            page_id, states = await disk_call(self._apply, plan, ref, active)
        except (KnowledgeError, ToolInputError, OSError, sqlite3.Error, ValueError) as error:
            if isinstance(error, (NameTaken, FileExistsError)):
                reason = "A page with this name already exists. Choose a different name."
            elif isinstance(error, (PageChanging, NotFound, FileNotFoundError)):
                reason = CHANGED.format(title=plan.title)
            elif isinstance(error, (OSError, sqlite3.Error)):
                reason = storage_failure(error)
            elif isinstance(error, ToolInputError):
                reason = str(error)
            else:
                reason = "SKAZ could not apply this wiki change. Read the page again."
            if active is None:
                await self.broker.settle(record.id, status="cancelled", reason=reason)
            else:
                await self.broker.settle(record.id, reason=reason)
            log.info("Permission %s could not be applied (%s)", record.id, type(error).__name__)
            return {"status": "cancelled", "reason": reason}
        undo: dict[str, Any] = {"files": [state.to_json() for state in states]}
        if plan.recovery_id:
            undo["recovery_id"] = plan.recovery_id
        await self.broker.settle(record.id, applied=True, page_id=page_id, undo=undo)
        log.info("Permission %s applied (%s)", record.id, plan.kind)
        return {"status": "applied", "page_id": page_id}

    def _apply(self, plan: Plan, ref: RunRef,
               active: Callable[[str], RunRef | None] | None) -> tuple[str, list[FileState]]:
        library = self.kb.require()
        with self.wiki.write_lock:
            if active is not None and not ref.same_run(active(ref.run_id)):
                raise ToolInputError(CANCELLED)
            touched = list(dict.fromkeys(plan.touched()))
            before = {path: _read(path) for path in touched}
            page_id = plan.apply()
            touched += [path for path in self._paths_of(page_id) if path not in before]
            states = [FileState(library.relative(path), before.get(path), _sha(path)) for path in touched]
        self.wiki.after_change()
        return page_id, states

    def _paths_of(self, page_id: str) -> list[Path]:
        record = self.kb.page_repo.get(page_id)
        return [self.kb.require().root / record.rel_path] if record is not None else []

    # -- checks -----------------------------------------------------------------------------------

    def _page(self, page_id: str) -> tuple[Path, PageDocument, str]:
        record = self.kb.page_repo.get(page_id)
        if record is None:
            raise ToolInputError("Page not found. Use skaz_wiki_index or skaz_search to find its id.")
        if record.kind in STUDY_KINDS:
            raise ToolInputError(STUDY_PAGES)
        if record.rel_path in SERVICE_FILES or not record.rel_path.startswith("Wiki/"):
            raise ToolInputError(INDEX_LOG)
        try:
            _library, path = page_path(self.kb, page_id)
            document = parse_page(path.read_bytes().decode("utf-8"))
        except (NotFound, OSError, UnicodeDecodeError, ValueError) as error:
            raise ToolInputError("This page can't be read right now.") from error
        return path, document, record.rel_path

    def _block(self, spec: BlockIn | ChangeIn, label: str, reader: MaterialReader, block_id: str,
               cited: dict[str, None], targets: dict[str, str]) -> Block:
        text = _paragraph(spec.text or "", label, targets)
        if not text:
            raise ToolInputError(f"{label}: the text is empty.")
        if detect_instruction(text) is not None:
            raise ToolInputError(INSTRUCTIONS.format(label=label))
        citations = list(spec.citations or [])
        kind: BlockKind = spec.kind or ("from_source" if citations else "explanation")
        if kind == "explanation" and citations:
            raise ToolInputError(f"{label}: an explanation carries no citations; use kind from_source.")
        cites: list[Cite] = []
        links: list[str] = []
        for citation in citations:
            ref = f"{citation.material_id}:seg-{citation.seg}"
            source = reader.source(citation.material_id)
            if source is None or reader.fragment(citation.material_id, citation.seg) is None:
                raise ToolInputError(f"{label}: {ref} is not a fragment SKAZ can cite (unknown or excluded).")
            checked = reader.checked_quote(citation.material_id, citation.seg, citation.quote)
            if checked is None:
                raise ToolInputError(
                    f"{label}: the quote for {ref} is not verbatim in that fragment (or is shorter than "
                    f"{MIN_QUOTE_CHARS} characters). Copy the exact words, or drop the citation.")
            cite = Cite(citation.material_id, citation.seg, checked)
            if cite in cites:
                continue
            cites.append(cite)
            cited.setdefault(citation.material_id, None)
            link = SourceRef(material_id=citation.material_id, folder_name=source.folder_name,
                             title=source.title, file_stem=source.files.source_path.stem,
                             start_ms={f.seg: f.start_ms for f in source.fragments},
                             page={f.seg: f.page for f in source.fragments}).link(citation.seg)
            if link not in links:
                links.append(link)
        if kind == "from_source" and not cites:
            raise ToolInputError(f"{label}: a from_source block needs at least one citation.")
        if kind == "connection" and len({(cite.material_id, cite.seg) for cite in cites}) < 2:
            raise ToolInputError(f"{label}: a connection needs two cited fragments (its two sides).")
        body = " ".join([text, *links])
        return Block.create(block_id, kind, body, cites=tuple(cites))

    def _reader(self) -> MaterialReader:
        return MaterialReader(self.kb, self._text_layer())

    # -- create -----------------------------------------------------------------------------------

    def _available(self, title: str, target: Path, *, current: Path | None = None,
                   page_id: str | None = None) -> None:
        key = name_key(title)
        for page in self.kb.page_repo.list_all():
            path = Path(page.rel_path)
            if page.id == page_id or page.kind in STUDY_KINDS:
                continue
            if key in (name_key(path.stem), name_key(page.title)):
                raise ToolInputError(
                    f"A page named “{title}” already exists in {path.parent.name} "
                    f"({page.kind}, page_id {page.id}). Use skaz_wiki_edit_page to edit it.")
        if target.exists() and not (current and name_key(current.name) == name_key(target.name)
                                    and current.samefile(target)):
            raise ToolInputError(f"A page named “{title}” already exists here.")

    def plan_create(self, ref: RunRef, args: CreatePageArgs) -> Plan:
        title = clean_title(args.title)
        try:
            title = validate_name(title)
        except KnowledgeError as error:
            raise ToolInputError(f"This title can't be a page name: {error.message}") from error
        if detect_instruction(title) is not None:
            raise ToolInputError(INSTRUCTIONS.format(label="The title"))
        library = self.kb.require()
        directory = library.page_directory(args.kind)
        target = directory / f"{title}.md"
        self._available(title, target)
        reader = self._reader()
        cited: dict[str, None] = {}
        targets = _page_targets(self.kb, args.blocks)
        blocks = [self._block(spec, f"Block {number}", reader, new_id("c"), cited, targets)
                  for number, spec in enumerate(args.blocks, start=1)]
        language = self._language()
        parts: list[Part] = []
        for block in blocks:
            insert_into_section(parts, block.kind, language, [block])
        folders: dict[str, None] = {}
        for material_id in cited:
            material = self.kb.material_repo.get(material_id)
            if material is not None:
                folders.setdefault(material.folder_id, None)
        meta = PageMeta(skaz_id=new_id("pg"), kind=args.kind, title=title, language=language,
                        folders=tuple(folders), sources=tuple(cited), extra={"skaz_chat": ref.chat_id})
        document = PageDocument(meta=meta, parts=spaced(parts))
        changes = [_change("add", None, block) for block in blocks]
        preview = {"summary": _summary(changes), "changes": changes,
                   "path": f"{library.relative(directory)}/{title}.md"}

        def apply() -> str:
            self._available(title, target)
            self.kb.create_page(document)
            return meta.skaz_id

        return Plan("create", None, title, preview, apply, touched=lambda: [target])

    # -- edit -------------------------------------------------------------------------------------

    def plan_edit(self, ref: RunRef, args: EditPageArgs) -> Plan:
        path, document, rel = self._page(args.page_id)
        reader = self._reader()
        language = document.meta.language or self._language()
        cited: dict[str, None] = {}
        built: list[tuple[ChangeIn, Block | None]] = []
        targets = _page_targets(self.kb, args.changes)
        for number, change in enumerate(args.changes, start=1):
            label = f"Change {number}"
            if change.op == "remove":
                built.append((change, None))
                continue
            block_id = change.block_id if change.op == "replace" and change.block_id else new_id("c")
            built.append((change, self._block(change, label, reader, block_id, cited, targets)))
        # The same changes on the page as it is now: refused here, re-checked when applied.
        _updated, changes = _apply_changes(document, built, language, kb=self.kb)
        preview = {"summary": _summary(changes), "changes": changes, "path": rel}
        title = document.meta.title or path.stem
        page_id = args.page_id
        watched = {change.after_block_id if change.op == "add" else change.block_id
                   for change in args.changes}

        def snapshot(doc: PageDocument) -> dict[str, Block | str]:
            seen: dict[str, Block | str] = {}
            for entry in doc.entries():
                item = entry.item
                if item.id in watched:
                    if item.id in seen:
                        raise ToolInputError("The block id is ambiguous. Read the page again.")
                    seen[item.id] = replace(item, raw=None) if isinstance(item, Block) else item.text
            return seen

        shown = snapshot(document)

        def verify(doc: PageDocument) -> None:
            if doc.meta.skaz_id != page_id or snapshot(doc) != shown:
                raise PageChanging(CHANGED.format(title=title))

        def apply() -> str:
            library, current = page_path(self.kb, page_id)

            def build(doc: PageDocument) -> PageDocument:
                verify(doc)
                return _apply_changes(doc, built, language, kb=self.kb)[0]

            # rewrite also marks outside edits in the file. Reject a stale card before that,
            # then check each fresh read if the conditional write needs to retry.
            verify(parse_page(current.read_bytes().decode("utf-8")))
            rewrite(library, current, build)
            reindex(self.kb, library, current)
            return page_id

        return Plan("edit", page_id, title, preview, apply, touched=lambda: self._paths_of(page_id))

    # -- rename -------------------------------------------------------------------------------------

    def plan_rename(self, ref: RunRef, args: RenamePageArgs) -> Plan:
        path, document, rel = self._page(args.page_id)
        try:
            title = validate_name(clean_title(args.title))
        except KnowledgeError as error:
            raise ToolInputError(f"This title can't be a page name: {error.message}") from error
        if detect_instruction(title) is not None:
            raise ToolInputError(INSTRUCTIONS.format(label="The title"))
        if title == path.stem:
            raise ToolInputError("The page already has this title.")
        target = path.with_name(f"{title}.md")
        self._available(title, target, current=path, page_id=args.page_id)
        linking = _linking_pages(self.kb, self.wiki.graph, args.page_id)
        old = document.meta.title or path.stem
        preview = {"summary": {"added": 0, "changed": 0, "removed": 0, "user_notes_untouched": True},
                   "changes": [], "path": rel, "new_title": title, "linking_pages": len(linking)}
        page_id = args.page_id

        def touched() -> list[Path]:
            root = self.kb.require().root
            linking = _linking_pages(self.kb, self.wiki.graph, page_id)
            others = [root / record.rel_path for record in (self.kb.page_repo.get(other) for other in linking)
                      if record is not None]
            return [*self._paths_of(page_id), target, *others]

        def apply() -> str:
            _, current = page_path(self.kb, page_id)
            meta = parse_page(current.read_bytes().decode("utf-8")).meta
            if current != path or meta.skaz_id != page_id or meta.title != document.meta.title:
                raise PageChanging(CHANGED.format(title=old))
            self._available(title, target, current=current, page_id=page_id)
            self.wiki.rename_page(page_id, title)
            return page_id

        return Plan("rename", page_id, old, preview, apply, touched=touched)

    # -- delete -------------------------------------------------------------------------------------

    def plan_delete(self, ref: RunRef, args: DeletePageArgs) -> Plan:
        path, _, rel = self._page(args.page_id)
        plan = self.wiki.page_delete_preview(args.page_id)
        document = parse_page(plan.original.decode("utf-8"))
        expected = hashlib.sha256(plan.original).hexdigest()
        if user_parts(document):
            raise ToolInputError("This page holds the user's own notes, so an agent can't delete it. "
                                 "Ask the user to delete it themselves.")
        changes = [_change("remove", block, None) for block in document.blocks()]
        preview = {"summary": _summary(changes), "changes": changes, "path": rel,
                   "linking_pages": len(plan.linking), "links_unlinked": plan.links_unlinked}
        page_id = args.page_id
        title = document.meta.title or path.stem

        def touched() -> list[Path]:
            root = self.kb.require().root
            linking = _linking_pages(self.kb, self.wiki.graph, page_id)
            others = [root / record.rel_path for record in (self.kb.page_repo.get(other) for other in linking)
                      if record is not None]
            return [*self._paths_of(page_id), *others]

        def apply() -> str:
            if page_path(self.kb, page_id)[1] != path:
                raise PageChanging(CHANGED.format(title=title))
            intent.recovery_id = self.wiki.delete_page(page_id, expected=expected).undo_id
            return page_id

        intent = Plan("delete", page_id, title, preview, apply, touched=touched)
        return intent

    # -- undo ---------------------------------------------------------------------------------------

    async def undo(self, permission_id: str) -> PermissionRecord:
        record = await disk_call(self.broker.get, permission_id)
        if record.status != "allowed" or not record.applied or not record.undo:
            raise PermissionConflict(NOT_UNDOABLE, "NOT_APPLIED")
        states = [FileState.from_json(item) for item in record.undo.get("files", [])
                  if isinstance(item, dict)]
        return await drain_on_cancel(self._undo(record, states))

    async def _undo(self, record: PermissionRecord, states: list[FileState]) -> PermissionRecord:
        updated = await disk_call(self._restore, record, states)
        if updated is not None:
            self.broker._notify(updated)
        else:
            updated = await self.broker.settle(record.id, expect=("allowed",), status="undone")
        if updated is None:
            raise PermissionConflict(NOT_UNDOABLE, "NOT_APPLIED")
        log.info("Permission %s undone (%s)", record.id, record.kind)
        return updated

    def _restore(self, record: PermissionRecord, states: Sequence[FileState]) -> PermissionRecord | None:
        library = self.kb.require()
        root = library.root.resolve()
        paths = []
        for state in states:
            path = (library.root / state.rel)
            if root not in path.resolve().parents or not state.rel.startswith("Wiki/"):
                raise PermissionConflict(UNDO_CHANGED.format(title=record.title), "CHANGED")
            paths.append((state, path))
        with self.wiki.write_lock:
            for state, path in paths:
                if _sha(path) != state.after_sha:
                    raise PermissionConflict(UNDO_CHANGED.format(title=record.title), "CHANGED")
            if record.kind == "delete":
                updated: PermissionRecord | None = None

                def settle() -> None:
                    nonlocal updated
                    updated = self.broker.store.update_permission(
                        record.id, expect=("allowed",), status="undone")
                    if updated is None:
                        raise PermissionConflict(NOT_UNDOABLE, "NOT_APPLIED")

                recovery.restore_chat(
                    self.kb, self._text_layer(), record.page_id or "", (record.undo or {}).get("recovery_id"),
                    record.preview.get("path", ""), {s.rel: (s.before, s.after_sha) for s in states}, settle)
                self.wiki.after_change()
                return updated
            if record.kind == "rename" and record.page_id:
                # On a case-insensitive volume both snapshots refer to the same file.
                # Restore its spelling explicitly and never write/reindex the alias last.
                renamed = self.kb.page_repo.get(record.page_id)
                old = next((p for s, p in paths if s.rel == record.preview.get("path")), None)
                if renamed and old is not None and old.exists():
                    current = library.root / renamed.rel_path
                    if (current != old and current.parent == old.parent
                            and name_key(current.name) == name_key(old.name)
                            and current.samefile(old)):
                        library.rename_page(current, old.stem)
                        paths = [(s, p) for s, p in paths if p != current]
            for state, path in paths:
                if state.before is None:
                    path.unlink(missing_ok=True)
                else:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    write_atomic(path, state.before)
            for state, path in paths:
                if state.before is not None:
                    reindex(self.kb, library, path)
            page = self.kb.page_repo.get(record.page_id) if record.page_id else None
            if page is not None and not (library.root / page.rel_path).exists():
                forget_page(self.kb.db, page.id)  # an undone new page (or rename target) is gone again
        self.wiki.after_change()
        return None


def _locate(parts: Sequence[Part], block_id: str) -> int | None:
    return next((index for index, part in enumerate(parts)
                 if isinstance(part, Block) and part.id == block_id), None)


def _agent_block(parts: Sequence[Part], block_id: str) -> tuple[int, Block]:
    index = _locate(parts, block_id)
    if index is None:
        if block_id.startswith("u-"):
            raise ToolInputError(USER_NOTE.format(block=block_id))
        raise ToolInputError(f"Block {block_id} is not on this page. Read the page again.")
    block = parts[index]
    assert isinstance(block, Block)
    if is_user_part(block):
        raise ToolInputError(USER_NOTE.format(block=block_id))
    if block.id in NAV_IDS:
        raise ToolInputError(NAVIGATION.format(block=block_id))
    return index, block


def _keep_merged(old: Block, new: Block) -> Block:
    """``new`` (the agent's replacement of ``old``) with ``old``'s merged repeats (N2) whose sources it
    still cites: when the statement's own source goes later, each such repeat comes back in its own
    words instead of its citation staying under the agent's (Q1 n2 × wiki edit). A repeat whose source
    the new wording no longer cites is dropped with it."""
    cited = {cite.material_id for cite in new.cites}
    kept = [item for item in merged_of(old) if {cite.material_id for cite in item.added_cites} & cited]
    if not kept:
        return new
    return Block.create(new.id, new.kind, new.body, cites=new.cites, owner=new.owner,
                        attrs=with_merged(new.attrs, kept))


def _apply_changes(
    document: PageDocument, built: Sequence[tuple[ChangeIn, Block | None]],
    language: str, *, kb: KnowledgeService | None = None,
) -> tuple[PageDocument, list[dict[str, Any]]]:
    """The page with the agent's changes, and the card's list of them; refuses touching the user's notes."""
    parts: list[Part] = list(document.parts)
    changes: list[dict[str, Any]] = []
    removed_sources: set[str] = set()
    added_sources: list[str] = []
    notes = {note.text.strip() for note in document.user_paragraphs()}
    for change, block in built:
        if change.op == "remove":
            assert change.block_id is not None
            index, old = _agent_block(parts, change.block_id)
            removed_sources.update(cite.material_id for cite in old.cites)
            del parts[index]
            changes.append(_change("remove", old, None))
        elif change.op == "replace":
            assert change.block_id is not None and block is not None
            index, old = _agent_block(parts, change.block_id)
            removed_sources.update(cite.material_id for cite in old.cites)
            block = _keep_merged(old, block)
            added_sources.extend(cite.material_id for cite in block.cites)
            parts[index] = block
            changes.append(_change("replace", old, block))
        else:
            assert block is not None
            text = readable_text(block.body)
            if (not block.cites and text in notes) or any(
                isinstance(part, Block) and set(part.cites) == set(block.cites)
                and readable_text(part.body) == text for part in parts
            ):
                raise ToolInputError(
                    f"This paragraph with the same citations is already on the page. Omit it: {text[:80]}"
                )
            added_sources.extend(cite.material_id for cite in block.cites)
            if change.after_block_id is not None:
                try:
                    insert_after(replace(document, parts=parts), change.after_block_id, [block])
                except NotFound as error:
                    raise ToolInputError(f"Block {change.after_block_id} is not on this page. "
                                         "Read the page again.") from error
            else:
                insert_into_section(parts, block.kind, language, [block])
            changes.append(_change("add", None, block))
    still_cited = {
        cite.material_id for part in parts if isinstance(part, Block) and part.id not in NAV_IDS
        for cite in part.cites
    }
    kept_sources = [
        source for source in document.meta.sources if source not in removed_sources or source in still_cited
    ]
    sources = tuple(dict.fromkeys([*kept_sources, *added_sources]))
    updated = replace(document, parts=spaced(parts))
    if sources != document.meta.sources:
        folders = folders_of(kb, sources) if kb is not None else document.meta.folders
        updated = replace(updated, meta=replace(document.meta, sources=sources, folders=folders))
        if kb is not None and updated.meta.kind == "concept":
            updated = refresh_concept_nav(kb, updated)
    return updated, changes
