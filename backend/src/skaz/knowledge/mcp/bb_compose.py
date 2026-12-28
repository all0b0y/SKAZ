"""Build an authorized BB turn from the same structured chat input as legacy SKAZ."""
from __future__ import annotations

import re
from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path

from ...visual_transport041.contracts import VisualSourceKind, VisualSourceLocator
from ...visual_transport041.runtime import VisualRequestPlan, VisualSourceCandidate, derive_visual_intent
from ..agents.context_parts import ContextKind
from ..agents.prompting import untrusted_block
from ..api.chats import to_input
from ..api.schemas_chats import KbOpenContext
from ..chats.answer_language import answer_language_note
from ..chats.context import ChatLookup, ContextBuilder
from ..chats.explicit import Window
from ..chats.files import ChatFile, ChatFiles, is_chat_file
from ..chats.model import Chat, Message, MessageInput, Quote, Ref, Selection
from ..chats.resolve import MaterialReader
from ..chats.selection import block_part, check_selection, diagrams, visible_answer
from ..chats.store import ChatRepository
from ..chats.turn_context import Addition, check_hint, cost
from ..errors import NotFound
from ..extensions.capabilities import connected_operations, installed_skills
from ..ids import utc_now
from ..ingest.protocols import TextLayer
from ..markdown.text import quote_in_fragment
from ..permissions.search_rules import rules_instructions
from ..permissions.source_scope import SourceScope, sources_note
from ..service import KnowledgeService
from ..skills import SKILL_READER
from ..sources.service import SourceService
from ..sources.visual import select_pdf_pages_by_text
from ..study.service import StudyService
from .bb_bindings import BbBindingConflict, BbChatBindings, ResolvedBinding
from .bb_delivery import Delivery
from .bb_explore import explore_scope
from .bb_files import MAX_PICTURES, deliverable, file_sections, file_store, library_pictures
from .bb_models import BbCompose, BbPreview, BindingScope
from .bb_projection import project_answer
from .bb_setup_mode import CONNECTIONS, is_setup, without_library
from .bb_sources import (
    ReaderAnchor,
    explicit_ids,
    parse_anchor,
    prepare_windows,
    source_revision,
    source_stamps,
    study_stamp,
)

_WORDLESS = frozenset({"BB_SOURCE_NO_TEXT", "BB_PAGE_NO_TEXT", "BB_REGION_NO_TEXT"})


_READ = (r"(?:проч(?:итай|ти|тите|итайте)|перескажи(?:те)?|проверь(?:те)?|изучи(?:те)?|"
         r"разбери(?:те)?|проанализируй(?:те)?|просмотри(?:те)?|суммируй(?:те)?|"
         r"(?:можешь|можете|прошу|нужно)\s+(?:прочитать|проверить|пересказать|изучить)|"
         r"read|summari[sz]e|retell|check|review|verify|analy[sz]e)")
_DOCUMENT = (r"(?:(?:этот|эту|это|эти|все|оба|весь|всю|всё|вложенный|прикрепл[её]нный|the|this|that|"
             r"these|both|attached|my|прилагаемый|прикрепл[её]нную)\s+){0,3}"
             r"(?:документ[ыа]?|файл[ыа]?|материал[ыа]?|текст[ыа]?|книгу|"
             r"таблицу|статью|отч[её]т|запись|презентацию|его|е[её]|это|documents?|files?|materials?|"
             r"texts?|books?|articles?|reports?|tables?|spreadsheets?|papers?|transcripts?|it)")
_ALL = (r"(?:целиком|полностью|без пропусков|от начала до конца|in full|completely|"
        r"from (?:start|beginning) to end)")
_FULL_REQUEST = re.compile(
    rf"\b(?:{_ALL}\s+{_READ}\s+{_DOCUMENT}|"
    rf"{_READ}\s+(?:пожалуйста\s+)?(?:{_ALL}\s+{_DOCUMENT}|{_DOCUMENT}\s+{_ALL}|"
    rf"(?:(?:the|this|these|этот|эту)\s+)?(?:entire|whole|full|all(?: of)?|весь|всю|все|всё)\s+{_DOCUMENT}|"
    r"(?:все|кажд(?:ую|ый))\s+(?:строк[иу]|запис[ьи]|страниц[ыу]|фрагменты?|слайды?)|"
    r"(?:all|every)\s+(?:the\s+)?(?:rows?|records?|pages?|lines?|slides?|fragments?)))\b", re.I)


def _requires_full_text(text: str) -> bool:
    words = re.sub(r",?\s+пожалуйста,?\s+", " ", " ".join(text.split()), flags=re.I)
    indirect = (r"\b(?:не|не нужно|я|I|we|she|he|they|I have|already|don't|do not|did you|"
                r"have you|you already|no need to)\s+$")
    return any(not re.search(indirect, words[:match.start()], re.I)
               for match in _FULL_REQUEST.finditer(words))


def _allowed(scope: SourceScope | None, item_id: str) -> bool:
    return scope is None or scope.allows(item_id)


def _checked_quote(reader: MaterialReader, scope: SourceScope | None, quote: Quote,
                   chat_id: str, answer: Message | None) -> bool:
    if quote.source == "chat":
        if answer is None or quote.id != chat_id or quote.message_id != answer.id:
            return False
        if quote.block_id:
            return block_part(answer, quote.block_id) is not None or quote.block_id in diagrams(answer)
        return quote_in_fragment(quote.text, visible_answer(answer))
    if not _allowed(scope, quote.id):
        return False
    if quote.source == "material":
        if quote.seg is not None:
            fragment = reader.fragment(quote.id, quote.seg)
            return fragment is not None and quote_in_fragment(quote.text, fragment.text)
        source = reader.source(quote.id)
        return source is not None and any(quote_in_fragment(quote.text, fragment.text)
                                          for fragment in source.fragments)
    if reader.kb.page_repo.get(quote.id) is None:
        return False
    return any(
        (quote.block_id is None or block.block_id == quote.block_id)
        and quote_in_fragment(quote.text, block.text)
        for block in reader.kb.page_repo.blocks(quote.id)
    )


@dataclass
class SourceStatus:
    kind: str
    index: int
    state: str
    reason: str | None = None
    from_seg: int | None = None
    start_char: int | None = None
    useful_chars: int | None = None
    packet_chars: int | None = None


@dataclass
class Preview:
    sources: list[SourceStatus] = field(default_factory=list)
    revision: str | None = None
    requires_visual: bool = False
    can_text_only: bool = False
    pictures_over_limit: int = 0


@dataclass(frozen=True)
class Composed:
    text: str
    counts: Counter[ContextKind]
    #: Pictures the agent receives with the message, in the order the text refers to them.
    pictures: tuple[Path, ...] = ()
    additions: tuple[Addition, ...] = ()
    opened: dict[str, str] = field(default_factory=dict)
    revision: str | None = None
    study_version: str = ""


class _Report:
    """Translate the verified subset's indices back to the original composer order."""

    def __init__(self) -> None:
        self.result = Preview()
        self.files: list[ChatFile] = []
        self.valid: dict[str, list[SourceStatus]] = {}
        self.truncated: set[int] = set()

    def check(self, kind: str, index: int, allowed: bool) -> bool:
        item = SourceStatus(kind, index, "included" if allowed else "unavailable")
        self.result.sources.append(item)
        if allowed:
            self.valid.setdefault(kind, []).append(item)
        else:
            item.reason = f"BB_{kind.upper()}_UNAVAILABLE"
        return allowed

    def sent(self, kind: str, index: int, state: str) -> None:
        item = self.valid[kind][index]
        if state == "included" and kind == "mention" and item.index in self.truncated:
            state = "partial"
        item.state = state
        if state == "unavailable":
            item.reason = f"BB_{kind.upper()}_UNAVAILABLE"
        elif state != "included":
            item.reason = "BB_CONTEXT_LIMIT"


def _checked_input(given: MessageInput, reader: MaterialReader, scope: SourceScope | None,
                   study: StudyService, chat_id: str, request: BbCompose | BbPreview,
                   own: tuple[Message, ...], lookup: ChatLookup, report: _Report) -> MessageInput:
    def usable_study(block_id: str) -> bool:
        block = study.store.block(block_id)
        return (
            block is not None and (block.chat_id == chat_id or block.page_id is not None)
            and (
                block.chat_id == chat_id
                or scope is None
                or (block.page_id is not None and scope.allows(block.page_id))
            )
        )

    truncated = {chat.chat_id for chat in request.chat_context if chat.truncated}

    def usable(ref: Ref, index: int) -> bool:
        if ref.type == "chat":
            if ref.id in truncated:
                report.truncated.add(index)
            return scope is None and ref.id != chat_id and lookup(ref.id) is not None
        if not _allowed(scope, ref.id):
            return False
        if ref.type == "material":
            return reader.source(ref.id) is not None
        return reader.kb.page_repo.get(ref.id) is not None

    mentions = tuple(ref for i, ref in enumerate(given.mentions)
                     if report.check("mention", i, usable(ref, i)))
    store = file_store(reader.kb)
    materials: list[str] = []
    for i, item in enumerate(given.attachments):
        if is_chat_file(item):
            # The user gave this file to the agent themselves. The chat's focus limits the library only.
            file = store.get(item)
            state, reason = ("included", None) if file else ("unavailable", "BB_FILE_MISSING")
            if file and file not in report.files:
                report.files.append(file)
            report.result.sources.append(SourceStatus("attachment", i, state, reason))
            continue
        permitted = _allowed(scope, item)
        if report.check("attachment", i, permitted and reader.source(item) is not None):
            materials.append(item)
        elif not permitted and reader.kb.material_repo.get(item) is not None:
            report.result.sources[-1].reason = "BB_ATTACHMENT_FOCUS"
    attachments = tuple(materials)
    quotes = tuple(quote for i, quote in enumerate(given.quotes) if report.check(
        "quote", i, _checked_quote(reader, scope, quote, chat_id, own[0] if own else None),
    ))
    context = given.context
    if context.study_id and not usable_study(context.study_id):
        context = replace(context, study_id=None)
    selection = given.selection
    if selection is not None:
        if selection.kind == "study":
            if (
                not usable_study(selection.block_id)
                or study.ask_context(selection.block_id, selection.items[0].id) is None
            ):
                raise BbBindingConflict("BB_SELECTION_UNAVAILABLE")
        else:
            selection = check_selection(own, selection)
    return replace(given, mentions=mentions, attachments=attachments, quotes=quotes,
                   context=context, selection=selection)


def _target(
    bindings: BbChatBindings, request: BbCompose | BbPreview, chats: ChatRepository,
) -> tuple[Chat, SourceScope | None, BindingScope, str | None, str | None, ResolvedBinding | None]:
    if isinstance(request, BbPreview) and not request.chat_id:
        rules = (request.search_rules.initial(bindings.rules.global_rules()) if request.search_rules
                 else bindings.rules.defaults())
        scope = request.scope
        active = bindings.sources(scope, "", bindings.rules.for_preview(rules))
        recording_id = scope.material_id if scope.kind == "session" else None
        if scope.kind == "material":
            source = bindings.kb.material_repo.get(scope.material_id)
            if source and source.kind == "recording":
                recording_id = source.id
        empty = Chat("", "", False, False, "codex", None, None, recording_id, (), False, "", "", "")
        return empty, active, scope, request.project_id, request.host_id, None
    if isinstance(request, BbPreview):
        assert request.chat_id is not None
        try:
            resolved = bindings.resolve_chat(request.chat_id)
        except NotFound:
            pending = bindings.adoption(request.chat_id)
            chat = chats.get(request.chat_id)
            if not chat or pending.scope != request.scope:
                raise BbBindingConflict("BB_BINDING_MISMATCH") from None
            active = bindings.sources(pending.scope, request.chat_id, bindings.rules.chat(request.chat_id))
            return chat, active, pending.scope, request.project_id, request.host_id, None
    else:
        with bindings.kb.db.read() as connection:
            resolved = bindings.resolve(connection, request)
    bound = resolved.binding
    chat = chats.get(bound.chat_id)
    if chat is None:
        raise BbBindingConflict("BB_BINDING_MISMATCH")
    return chat, resolved.sources, bound.scope, bound.project_id, bound.host_id, resolved


def _shown(plan: VisualRequestPlan, anchor: ReaderAnchor | None, given: MessageInput,
           reader: MaterialReader) -> tuple[VisualSourceCandidate, ...]:
    """Every source whose look belongs to the question: asked about, an attached or mentioned picture,
    or the page behind an area selected in the reader."""
    found = {item.material_id: item for item in plan.candidates}
    chosen = [*given.attachments, *(ref.id for ref in given.mentions if ref.type == "material")]
    area = anchor if anchor is not None and anchor.kind in ("area", "figure") else None
    for material_id in dict.fromkeys(chosen):
        record = reader.kb.material_repo.get(material_id)
        source = reader.source(material_id)
        if record is None or source is None:
            continue
        kind: VisualSourceKind
        pages: tuple[int, ...] = ()
        if record.kind == "image":
            kind = "image"
        elif area is not None and area.material_id == material_id and record.kind in ("pdf", "book"):
            page = area.page or area.slide
            if page is None:
                continue
            kind, pages = "pdf", (page,)
        else:
            continue
        if material_id in found and kind == "image":
            continue
        found[material_id] = VisualSourceCandidate(
            material_id, kind, record.title,
            VisualSourceLocator(material_id, kind, page=pages[0] if pages else None, label=record.title),
            has_source_text=any(item.text.strip() for item in source.fragments), permitted=True,
            explicit_pages=pages,
        )
    return tuple(found.values())


def _with_pictures(windows: dict[str, Window], pictured: Iterable[str], builder: ContextBuilder) -> None:
    """A picture without words is still something to send."""
    for key in pictured:
        window = windows.get(key)
        record = builder.kb.material_repo.get(key)
        if window is None or record is None or window.error not in _WORDLESS:
            continue
        windows[key] = Window("included", untrusted_block("attached material", "\n".join((
            *builder.material_header(record),
            "It has no text here. The picture itself is attached to this message."))))


def _pictures(store: ChatFiles, files: Sequence[ChatFile], sources: SourceService,
              shown: Sequence[VisualSourceCandidate], given: MessageInput, windows: Mapping[str, Window],
              ) -> tuple[tuple[Path, ...], str]:
    """The pictures of this message in order, and what the agent must know about the missing ones."""
    if given.text_only:
        return (), ""
    paths = [(path, file.name + (f", page {page}" if page else ""))
             for file in files
             for path, page in zip(store.pictures(file), file.scans or [0], strict=False)]
    made, failed = library_pictures(sources, store, shown, given.text)
    paths.extend(made)
    titles = {item.material_id: item.title for item in shown}
    for key in failed:
        if key in windows and not windows[key].useful:
            raise BbBindingConflict("BB_VISUAL_TEXT_UNAVAILABLE")
    notes: list[str] = []
    if len(paths) > 1:
        labels = (f"{index}. {name}" for index, (_, name) in enumerate(paths[:MAX_PICTURES], 1))
        notes.append("Pictures attached to this message, in order:\n" + untrusted_block(
            "pictures", "\n".join(labels)))
    if len(paths) > MAX_PICTURES:
        notes.append("Pictures not attached (message limit):\n" + untrusted_block(
            "omitted pictures", "\n".join(name for _, name in paths[MAX_PICTURES:])))
    if failed:
        notes.append("SKAZ could not make a picture of these sources, only their text is here. Say so if "
                     "the answer depends on how they look:\n" + untrusted_block(
                         "sources without a picture", "\n".join(titles[key] for key in failed)))
    return tuple(path for path, _ in paths[:MAX_PICTURES]), "\n\n".join(notes)


def _catalog(bindings: BbChatBindings, name: str, read: Callable[[KnowledgeService], str]) -> str:
    with bindings.kb.db.read() as conn:
        version = conn.execute("SELECT catalog FROM chat_context_revision").fetchone()[0]
        cached = bindings.catalogs.get(name)
        if cached is None or cached[0] != version:
            cached = bindings.catalogs[name] = version, read(bindings.kb)
        return cached[1]


def _shown_fragment(request: BbCompose | BbPreview) -> str:
    """Paper numbers the blocks of each saved fragment apart, so a selected block names its fragment."""
    selection = request.input.selection
    if selection is None or selection.kind != "block":
        return ""
    shown = re.fullmatch(r"blk-bb-(.+)-[1-9][0-9]*", selection.block_id)
    return shown[1] if shown else ""


def _assemble(
    bindings: BbChatBindings, study: StudyService, text_layer: TextLayer, request: BbCompose | BbPreview,
    review: Callable[[BbCompose, tuple[Message, ...], Selection], str | None] | None = None,
    *, sources: SourceService | None = None,
    granted: Callable[[ResolvedBinding], frozenset[str]] | None = None, delivery: Delivery | None = None,
) -> tuple[Composed, Preview]:
    kb = bindings.kb
    setup = ""
    if (isinstance(request, BbCompose) and not request.plan_change and is_setup(request.input)
            and explore_scope(kb, request.chat_id) is None):
        guide_read = bindings.deliveries.setup_read(request.chat_id)
        kept, setup = without_library(request.input, guide_read=guide_read)
        # The stored message keeps what the user attached. Only this copy, for the agent, goes without it.
        request = request.model_copy(update={"answer": None, "input": kept.model_copy(update={
            "context": KbOpenContext(), "sources_revision": None, "reader_anchor": None})})
    chats = ChatRepository(kb.db)
    chat, scope, target, project, host, resolved = _target(bindings, request, chats)
    reader = MaterialReader(kb, text_layer, cache=bindings.materials)
    answer = request.answer
    own = () if answer is None else (Message(
        answer.message_id, chat.id, 0, "assistant", "done", utc_now(),
        project_answer(reader, scope, chat.id, answer.text, fragment_id=_shown_fragment(request)),
    ),)
    supplied = {item.chat_id: item for item in request.chat_context}
    histories: dict[str, tuple[str, Sequence[Message]]] = {}

    def lookup(chat_id: str) -> tuple[str, Sequence[Message]] | None:
        if chat_id == chat.id:
            return chat.title, own
        if scope is not None:
            return None
        if chat_id in histories:
            return histories[chat_id]
        other = chats.get(chat_id)
        if other is None or other.archived:
            return None
        try:
            source_chat = bindings.resolve_chat(chat_id)
            foreign = source_chat.binding
        except NotFound:
            past = chats.messages(chat_id)[-8:]
            return (other.title, past) if past else None
        except BbBindingConflict:
            return None
        context = supplied.get(chat_id)
        if (foreign.project_id != project or foreign.host_id != host
                or context is None or not context.messages):
            return None
        messages = [
            Message(item.message_id, chat_id, i, item.role, "done", utc_now(),
                    project_answer(reader, source_chat.sources, chat_id, item.text)
                    if item.role == "assistant" else (),
                    input=MessageInput(item.text) if item.role == "user" else None)
            for i, item in enumerate(context.messages)
        ]
        histories[chat_id] = other.title, messages
        return histories[chat_id]

    def title(item_id: str) -> str | None:
        if not _allowed(scope, item_id):
            return None
        record = kb.material_repo.get(item_id) or kb.page_repo.get(item_id)
        return record.title if record else None

    report = _Report()
    original = to_input(request.input)
    explicit = explicit_ids(request.input)
    opened_ids = {key for key in (original.context.page_id, original.context.material_id)
                  if key and key not in explicit and _allowed(scope, key)}
    with kb.db.read() as conn:
        opened = source_stamps(conn, kb, opened_ids)
        study_version = study_stamp(conn, request.input)
        initial = (source_revision(conn, request.input, kb=kb)
                   if all(is_chat_file(key) or _allowed(scope, key) for key in explicit) else None)
    given = _checked_input(original, reader, scope, study, chat.id, request,
                           own, lookup, report)
    sources = sources or SourceService(kb)
    visual = derive_visual_intent(kb, sources, given, scope)
    report.result.can_text_only = visual.has_text_for_all_sources
    counts: Counter[ContextKind] = Counter()
    builder = ContextBuilder(kb, reader, study)
    room = max(0, request.context_room(given.text) - cost(setup))
    if isinstance(request, BbCompose) and request.holds_profile:
        room = max(0, room - cost(check_hint(0)))
    store = file_store(kb)
    try:
        file_notes, byte_limit = file_sections(store, report.files, room, text_only=given.text_only)
    except OSError as error:
        raise BbBindingConflict("BB_FILE_MISSING") from error
    limit = request.available_tokens
    windows = prepare_windows(builder, given, visual, request.input.reader_anchor, byte_limit, sources,
                              selection_limit=None if limit is None else limit - request.input.pinned_bytes())
    anchor = parse_anchor(request.input.reader_anchor, set(windows))
    if anchor and anchor.kind in ("area", "figure"):
        report.result.can_text_only = bool(windows[anchor.material_id].section) and all(
            c.permitted and c.has_source_text and c.has_selected_pdf_text is not False
            for c in visual.candidates if c.material_id != anchor.material_id
        )
    shown = _shown(visual, anchor, given, reader)
    # Only moving pictures still need a choice: this chat has no frames of a video to give.
    report.result.requires_visual = any(not deliverable(item) for item in shown)
    if not given.text_only:
        _with_pictures(windows, [item.material_id for item in shown if deliverable(item)], builder)
    mandatory = _requires_full_text(given.text)
    # A quoted fragment may be much bigger than the quote. Keep the quote on its own
    # when even the first fragment and its continuation marker would not fit.
    selected = {anchor.material_id: windows[anchor.material_id]} if anchor else {}
    compact = {key for key, window in windows.items() if key not in selected
               and window.error in ("BB_CONTEXT_LIMIT", "BB_SELECTION_LIMIT")}
    for key in compact:
        windows[key] = Window("partial")
    for kind, ids in (
        ("mention", [r.id if r.type == "material" else "" for r in given.mentions]),
        ("attachment", list(given.attachments)),
        ("quote", [q.id if q.source == "material" else "" for q in given.quotes]),
    ):
        for index, key in enumerate(ids):
            if key not in windows:
                continue
            window = windows[key]
            item = report.valid[kind][index]
            item.state, item.reason = window.state, window.error
            if kind == "quote" and (window.section or key in compact):
                item.state = "included"
                continue
            if item.state == "partial":
                item.reason = "BB_CONTEXT_LIMIT"
                if mandatory:
                    item.state, item.reason = "omitted", "BB_FULL_TEXT_REQUIRED"
            item.from_seg, item.start_char = window.from_seg, window.start_char
            item.useful_chars = window.useful
            item.packet_chars = len(window.section)
            if item.state == "unavailable":
                report.result.can_text_only = False
    additions: list[Addition] = []
    text = builder.request(
        chat, given, lookup, scope, include_user_text=False, counts=counts, report=report.sent,
        windows=windows, include_implicit=not setup, additions=additions,
        finding_owner=bindings.finding_owner(chat.id) if not setup and target.kind == "finding" else None,
    )
    file_heading = "The user attached these files to the message:" if file_notes else ""
    # Count file envelopes and the addresses of open sources before keeping excerpts.
    needed = cost(text) + cost(file_heading) + sum(map(cost, file_notes))
    needed += sum(cost(part.short) for part in additions)
    if compact or (needed > room and (windows or report.files or given.mentions)):
        counts.clear()
        pinned = MessageInput(given.text, quotes=given.quotes, selection=given.selection,
                              text_only=given.text_only)
        text = builder.request(chat, pinned, lookup, scope, include_user_text=False, counts=counts,
                               report=report.sent, include_implicit=False, windows=selected)
        addresses = [f"Attached file {file.id}: use skaz_read_file." for file in report.files]
        for key in sorted(windows.keys() - selected.keys()):
            role = "Attached" if key in given.attachments else "Mentioned"
            if key == given.context.material_id:
                role += " open"
            addresses.append(f"{role} material {key}: use skaz_read_material.")
        addresses.extend(f"Mentioned {r.type} {r.id}." for r in given.mentions if r.type != "material")
        file_notes = []
        text = "\n\n".join(filter(None, (text, "\n".join(addresses))))
        counts["materials"] += sum(map(len, addresses))
        for item in report.result.sources:
            if item.kind == "quote" or item.state not in ("included", "partial"):
                continue
            key = (request.input.mentions[item.index].id if item.kind == "mention"
                   else request.input.attachments[item.index])
            if key in selected:
                continue
            item.state, item.reason = "partial", "BB_CONTEXT_LIMIT"
            if mandatory and key in windows:
                item.state, item.reason = "omitted", "BB_FULL_TEXT_REQUIRED"
            item.useful_chars = item.packet_chars = 0
            item.from_seg = item.start_char = None
    blocked = next((item for item in report.result.sources
                    if item.state in ("unavailable", "omitted")), None)
    if not blocked:
        with kb.db.read() as connection:
            report.result.revision = source_revision(connection, request.input, kb=kb)
            if initial != report.result.revision:
                raise BbBindingConflict("BB_SOURCES_CHANGED")
    if isinstance(request, BbPreview):
        if not given.text_only:
            picture_count = sum(len(file.pictures) for file in report.files)
            for candidate in shown:
                if not deliverable(candidate):
                    continue
                if candidate.source_kind == "image":
                    picture_count += 1
                elif candidate.explicit_pages:
                    picture_count += len(set(candidate.explicit_pages))
                elif source := reader.source(candidate.material_id):
                    picture_count += len(select_pdf_pages_by_text(
                        source.files.fragments, source.excluded, given.text))
            report.result.pictures_over_limit = max(0, picture_count - MAX_PICTURES)
        return Composed("", counts), report.result
    if blocked:
        raise BbBindingConflict(blocked.reason or "BB_SOURCE_UNAVAILABLE")
    if request.input.sources_revision and request.input.sources_revision != report.result.revision:
        raise BbBindingConflict("BB_SOURCES_CHANGED")
    # Older clients do not send a preview version. Still protect their queued receipts.
    request.input.sources_revision = report.result.revision
    for window in windows.values():
        if window.error:
            raise BbBindingConflict(window.error)
    if not given.text.strip() and not given.attachments and not report.files:
        raise BbBindingConflict("BB_EMPTY_MESSAGE")
    if given.text_only and not report.result.can_text_only:
        raise BbBindingConflict("BB_VISUAL_TEXT_UNAVAILABLE")
    if report.result.requires_visual and not given.text_only:
        code = "BB_VISUAL_UNAVAILABLE" if report.result.can_text_only else "BB_VISUAL_TEXT_UNAVAILABLE"
        raise BbBindingConflict(code)
    pictures, unseen = _pictures(store, report.files, sources, shown, given, windows)
    if file_notes:
        parts = (text, file_heading, *file_notes)
        text = "\n\n".join(part for part in parts if part)
        counts["materials"] += sum(map(len, file_notes))
    rules = bindings.rules
    group = ""
    if not setup and target.kind == "group":
        folder = kb.folder_repo.get(target.folder_id)
        if not folder:
            raise BbBindingConflict("BB_SCOPE_REFERENCE_MISSING")
        group = ("The active source group is " + untrusted_block(
            "group name and identifier", f"{folder.name} (id {folder.id})",
        ) + ". Access is limited to the permitted items in this group.")
    assert resolved is not None and granted is not None
    tools = frozenset() if setup or request.plan_change else granted(resolved)
    notes = (setup, text, unseen)
    if given.text_only:
        additions.insert(0, Addition("The user chose text-only. No images were supplied."))
    additions.append(Addition(answer_language_note(kb)))
    additions.append(Addition(rules_instructions(rules.active(chat.id))))
    if not setup:
        additions.extend((Addition(sources_note(rules.chat(chat.id), title)), Addition(group)))
    delivery = delivery or Delivery()
    for tool, name, read, empty in (
        (CONNECTIONS, "apps", connected_operations, "No apps are connected now."),
        (SKILL_READER, "skills", installed_skills, "No skills are installed now."),
    ):
        if tool in tools:
            catalog = _catalog(bindings, name, read)
            listing = delivery.block(name, catalog, empty=empty)
            if listing:
                hint = f"List {name} with {tool}." if catalog else empty
                additions.append(Addition(listing, hint, name=name))
    with kb.db.read() as connection:
        if bindings.resolve(connection, request).grant_revision != resolved.grant_revision:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
    verified_review = review(request, own, given.selection) if review and given.selection else None
    prepared = "\n\n".join(note for note in (*notes, verified_review) if note)
    counts["skills"] += len(prepared) - len(text)
    prepared_turn = Composed(prepared, counts, pictures, tuple(additions), opened,
                             resolved.grant_revision, study_version)
    return prepared_turn, report.result


def preview(bindings: BbChatBindings, study: StudyService, text_layer: TextLayer,
            request: BbPreview, sources: SourceService) -> Preview:
    return _assemble(bindings, study, text_layer, request, sources=sources)[1]


def compose(
    bindings: BbChatBindings, study: StudyService, text_layer: TextLayer, request: BbCompose,
    review: Callable[[BbCompose, tuple[Message, ...], Selection], str | None] | None = None,
    *, sources: SourceService | None = None, granted: Callable[[ResolvedBinding], frozenset[str]],
    delivery: Delivery | None = None,
) -> Composed:
    return _assemble(bindings, study, text_layer, request, review, sources=sources,
                     granted=granted, delivery=delivery)[0]
