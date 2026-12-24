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
from ..chats.model import Chat, Message, MessageInput, Quote, Ref, Selection, TextPart
from ..chats.resolve import MaterialReader
from ..chats.selection import check_selection
from ..chats.store import ChatRepository
from ..errors import NotFound
from ..extensions.capabilities import connected_operations, installed_skills
from ..ids import utc_now
from ..ingest.protocols import TextLayer
from ..markdown.text import quote_in_fragment
from ..permissions.search_rules import rules_instructions
from ..permissions.source_scope import SourceScope, sources_note
from ..sources.service import SourceService
from ..study.service import StudyService
from .bb_bindings import BbBindingConflict, BbChatBindings
from .bb_explore import explore_scope
from .bb_files import MAX_PICTURES, deliverable, file_sections, file_store, library_pictures
from .bb_models import BbCompose, BbPreview, BindingScope
from .bb_projection import project_answer
from .bb_setup_mode import is_setup, without_library
from .bb_sources import ReaderAnchor, parse_anchor, prepare_windows, source_revision

_WORDLESS = frozenset({"BB_SOURCE_NO_TEXT", "BB_PAGE_NO_TEXT", "BB_REGION_NO_TEXT"})


def _allowed(scope: SourceScope | None, item_id: str) -> bool:
    return scope is None or scope.allows(item_id)


def _checked_quote(reader: MaterialReader, scope: SourceScope | None, quote: Quote,
                   chat_id: str, answer_id: str | None, answer_text: str) -> bool:
    if quote.source == "chat":
        return (quote.id == chat_id and quote.message_id == answer_id and answer_id is not None
                and (quote.block_id is not None or quote_in_fragment(quote.text, answer_text)))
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


@dataclass(frozen=True)
class Composed:
    text: str
    counts: Counter[ContextKind]
    #: Pictures the agent receives with the message, in the order the text refers to them.
    pictures: tuple[Path, ...] = ()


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
                count = len(file.pictures) + sum(len(other.pictures) for other in report.files)
                if count > MAX_PICTURES:
                    state, reason = "omitted", "BB_PICTURE_LIMIT"
                else:
                    report.files.append(file)
            report.result.sources.append(SourceStatus("attachment", i, state, reason))
            continue
        permitted = _allowed(scope, item)
        if report.check("attachment", i, permitted and reader.source(item) is not None):
            materials.append(item)
        elif not permitted and reader.kb.material_repo.get(item) is not None:
            report.result.sources[-1].reason = "BB_ATTACHMENT_FOCUS"
    attachments = tuple(materials)
    answer = request.answer
    quotes = tuple(quote for i, quote in enumerate(given.quotes) if report.check(
        "quote", i, _checked_quote(reader, scope, quote, chat_id, answer.message_id if answer else None,
                                    answer.text if answer else ""),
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


def _target(bindings: BbChatBindings, request: BbCompose | BbPreview, chats: ChatRepository,
            ) -> tuple[Chat, SourceScope | None, BindingScope, str | None, str | None, str | None]:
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
    return chat, resolved.sources, bound.scope, bound.project_id, bound.host_id, resolved.grant_revision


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
    paths = [(path, file.name) for file in files for path in store.pictures(file)]
    made, failed = library_pictures(sources, store, shown, given.text)
    paths.extend(made)
    titles = {item.material_id: item.title for item in shown}
    for key in failed:
        if key in windows and not windows[key].useful:
            raise BbBindingConflict("BB_VISUAL_TEXT_UNAVAILABLE")
    notes: list[str] = []
    if len(paths) > 1:
        notes.append("Pictures attached to this message, in order:\n" + untrusted_block(
            "pictures", "\n".join(f"{index}. {name}" for index, (_, name) in enumerate(paths, 1))))
    if failed:
        notes.append("SKAZ could not make a picture of these sources, only their text is here. Say so if "
                     "the answer depends on how they look:\n" + untrusted_block(
                         "sources without a picture", "\n".join(titles[key] for key in failed)))
    return tuple(path for path, _ in paths[:MAX_PICTURES]), "\n\n".join(notes)


def _assemble(
    bindings: BbChatBindings, study: StudyService, text_layer: TextLayer, request: BbCompose | BbPreview,
    review: Callable[[BbCompose, tuple[Message, ...], Selection], str | None] | None = None,
    *, sources: SourceService | None = None,
) -> tuple[Composed, Preview]:
    kb = bindings.kb
    setup = ""
    if (isinstance(request, BbCompose) and not request.plan_change and is_setup(request.input)
            and explore_scope(kb, request.chat_id) is None):
        kept, setup = without_library(request.input)
        # The stored message keeps what the user attached. Only this copy, for the agent, goes without it.
        request = request.model_copy(update={"answer": None, "input": kept.model_copy(update={
            "context": KbOpenContext(), "sources_revision": None, "reader_anchor": None})})
    chats = ChatRepository(kb.db)
    chat, scope, target, project, host, revision = _target(bindings, request, chats)
    reader = MaterialReader(kb, text_layer)
    answer = request.answer
    own = () if answer is None else (Message(
        answer.message_id, chat.id, 0, "assistant", "done", utc_now(),
        project_answer(reader, scope, chat.id, answer.text),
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
            foreign = bindings.resolve_chat(chat_id).binding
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
                    (TextPart(item.text),) if item.role == "assistant" else (),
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
    given = _checked_input(to_input(request.input), reader, scope, study, chat.id, request,
                           own, lookup, report)
    sources = sources or SourceService(kb)
    visual = derive_visual_intent(kb, sources, given, scope)
    report.result.can_text_only = visual.has_text_for_all_sources
    counts: Counter[ContextKind] = Counter()
    builder = ContextBuilder(kb, reader, study)
    # One token per UTF-8 byte is a conservative bound for the explicit text.
    # Reserve space for the reply, tools and the other context before fitting windows.
    free = request.available_tokens if request.available_tokens is not None else 128_000
    byte_limit = max(0, free - 16_384 - len(given.text.encode()))
    store = file_store(kb)
    try:
        file_notes, byte_limit = file_sections(store, report.files, byte_limit)
    except OSError as error:
        raise BbBindingConflict("BB_FILE_MISSING") from error
    windows = prepare_windows(builder, given, visual, request.input.reader_anchor, byte_limit, sources)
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
    mandatory = re.search(
        r"\b(?:целиком|полностью|без пропусков|все (?:строки|записи|страницы|фрагменты)|"
        r"кажд(?:ую|ый) (?:строку|запись|фрагмент)|in full|entire|every (?:row|record|page)|"
        r"all (?:rows|records|pages)|read all)\b", given.text, re.IGNORECASE,
    )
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
            if kind == "quote" and window.section:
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
    text = builder.request(
        chat, given, lookup, scope, include_user_text=False, counts=counts, report=report.sent,
        windows=windows, finding_owner=bindings.finding_owner(chat.id) if target.kind == "finding" else None,
    )
    blocked = next((item for item in report.result.sources
                    if item.state in ("unavailable", "omitted")), None)
    if not blocked:
        with kb.db.read() as connection:
            report.result.revision = source_revision(connection, request.input)
    if isinstance(request, BbPreview):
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
        parts = (text, "The user attached these files to the message:", *file_notes)
        text = "\n\n".join(part for part in parts if part)
        counts["materials"] += sum(map(len, file_notes))
    rules = bindings.rules
    group = ""
    if target.kind == "group":
        folder = kb.folder_repo.get(target.folder_id)
        if not folder:
            raise BbBindingConflict("BB_SCOPE_REFERENCE_MISSING")
        group = ("The active source group is " + untrusted_block(
            "group name and identifier", f"{folder.name} (id {folder.id})",
        ) + ". Access is limited to the permitted items in this group.")
    notes = (
        answer_language_note(kb),
        "The user chose text-only. No images were supplied." if given.text_only else "",
        rules_instructions(rules.active(chat.id)),
        *(() if setup or request.plan_change else (connected_operations(kb), installed_skills(kb))),
        *((setup, text, unseen) if setup else (
            sources_note(rules.chat(chat.id), title), group, text, unseen)),
    )
    with kb.db.read() as connection:
        if bindings.resolve(connection, request).grant_revision != revision:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
    verified_review = review(request, own, given.selection) if review and given.selection else None
    prepared = "\n\n".join(note for note in (*notes, verified_review) if note)
    counts["skills"] += len(prepared) - len(text)
    return Composed(prepared, counts, pictures), report.result


def preview(bindings: BbChatBindings, study: StudyService, text_layer: TextLayer,
            request: BbPreview, sources: SourceService) -> Preview:
    return _assemble(bindings, study, text_layer, request, sources=sources)[1]


def compose(
    bindings: BbChatBindings, study: StudyService, text_layer: TextLayer, request: BbCompose,
    review: Callable[[BbCompose, tuple[Message, ...], Selection], str | None] | None = None,
    *, sources: SourceService | None = None,
) -> Composed:
    return _assemble(bindings, study, text_layer, request, review, sources=sources)[0]
