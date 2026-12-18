"""Build an authorized BB turn from the same structured chat input as legacy SKAZ."""
from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import replace

from ...visual_transport041.runtime import derive_visual_intent
from ..agents.context_parts import ContextKind
from ..api.chats import to_input
from ..chats.answer_language import answer_language_note
from ..chats.context import ContextBuilder
from ..chats.model import Message, MessageInput, Quote, Selection
from ..chats.resolve import MaterialReader
from ..chats.selection import check_selection
from ..chats.store import ChatRepository
from ..ids import utc_now
from ..ingest.protocols import TextLayer
from ..markdown.text import quote_in_fragment
from ..permissions.search_rules import rules_instructions
from ..permissions.source_scope import SourceScope, sources_note
from ..sources.service import SourceService
from ..study.service import StudyService
from .bb_bindings import BbBindingConflict, BbChatBindings
from .bb_models import BbCompose
from .bb_projection import project_answer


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


def _checked_input(given: MessageInput, reader: MaterialReader, scope: SourceScope | None,
                   study: StudyService, chat_id: str, request: BbCompose,
                   own: tuple[Message, ...]) -> MessageInput:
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

    mentions = tuple(ref for ref in given.mentions if
                     (scope is None if ref.type == "chat" else _allowed(scope, ref.id)))
    attachments = tuple(
        item for item in given.attachments if _allowed(scope, item) and reader.source(item) is not None
    )
    if len(attachments) != len(given.attachments):
        raise BbBindingConflict("BB_ATTACHMENT_UNAVAILABLE")
    answer = request.answer
    quotes = tuple(quote for quote in given.quotes if _checked_quote(
        reader, scope, quote, chat_id, answer.message_id if answer else None, answer.text if answer else "",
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


def compose(
    bindings: BbChatBindings, study: StudyService, text_layer: TextLayer, request: BbCompose,
    review: Callable[[BbCompose, tuple[Message, ...], Selection], str | None] | None = None,
    *,
    sources: SourceService | None = None,
) -> tuple[str, Counter[ContextKind]]:
    """Build the authorized turn and measure the context SKAZ adds to it."""
    kb = bindings.kb
    chats = ChatRepository(kb.db)
    with kb.db.read() as connection:
        resolved = bindings.resolve(connection, request)
    chat = chats.get(request.chat_id)
    if chat is None:
        raise BbBindingConflict("BB_BINDING_MISMATCH")
    scope = resolved.sources
    reader = MaterialReader(kb, text_layer)
    answer = request.answer
    own = () if answer is None else (Message(
        answer.message_id, chat.id, 0, "assistant", "done", utc_now(),
        project_answer(reader, scope, chat.id, answer.text),
    ),)

    def lookup(chat_id: str) -> tuple[str, Sequence[Message]] | None:
        if chat_id == chat.id:
            return chat.title, own
        other = chats.get(chat_id)
        return (other.title, chats.messages(chat_id)[-8:]) if other is not None and scope is None else None

    def title(item_id: str) -> str | None:
        if not _allowed(scope, item_id):
            return None
        record = kb.material_repo.get(item_id) or kb.page_repo.get(item_id)
        return record.title if record else None

    given = _checked_input(to_input(request.input), reader, scope, study, chat.id, request, own)
    if not given.text.strip() and not given.attachments:
        raise BbBindingConflict("BB_EMPTY_MESSAGE")
    visual = derive_visual_intent(kb, sources or SourceService(kb), given, scope)
    if given.text_only and not visual.has_text_for_all_sources:
        raise BbBindingConflict("BB_VISUAL_TEXT_UNAVAILABLE")
    if visual.requires_visual and not given.text_only:
        code = "BB_VISUAL_UNAVAILABLE" if visual.has_text_for_all_sources else "BB_VISUAL_TEXT_UNAVAILABLE"
        raise BbBindingConflict(code)
    rules = bindings.rules
    # Static session instructions live in bb.agents.configure(). Keep per-turn payloads
    # limited to dynamic rules and scoped context (without repeating the visible user
    # message already sent by Electron). The route appends the brief delivery check last.
    counts: Counter[ContextKind] = Counter()
    text = ContextBuilder(kb, reader, study).request(
        chat, given, lookup, scope, include_user_text=False, counts=counts,
    )
    notes = (
        answer_language_note(kb),
        "The user chose text-only. No images were supplied." if given.text_only else "",
        rules_instructions(rules.active(chat.id)),
        sources_note(rules.chat(chat.id), title),
        text,
    )
    with kb.db.read() as connection:
        if bindings.resolve(connection, request).grant_revision != resolved.grant_revision:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
    verified_review = review(request, own, given.selection) if review and given.selection else None
    prepared = "\n\n".join(note for note in (*notes, verified_review) if note)
    counts["skills"] += len(prepared) - len(text)
    return prepared, counts
