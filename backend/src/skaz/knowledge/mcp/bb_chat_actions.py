"""Save and export an explicit, bounded BB projection through SKAZ's chat writers."""
from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable
from datetime import UTC

from ..api.schemas_chats import KbChatExport, KbSavedAnalysis
from ..chats.analysis import AnalysisRefused, AnalysisWriter, Section
from ..chats.export import ExportFormat, export_chat
from ..chats.model import Chat, Message, MessageInput, Quote, TextPart
from ..chats.resolve import MaterialReader
from ..chats.saved_answers import appended_page
from ..chats.store import ChatRepository
from ..ids import utc_now
from ..ingest.protocols import TextLayer
from ..ingest.settings import read_settings
from ..permissions.source_scope import SourceScope
from ..service import KnowledgeService
from ..store.records import PageRecord
from .bb_bindings import BbBindingConflict, BbChatBindings, ResolvedBinding
from .bb_models import BbSaveAnswer, BbThread, BbTranscript
from .bb_projection import project_answer


def _resolve(bindings: BbChatBindings, request: BbTranscript, *,
             allow_archived: bool = False) -> ResolvedBinding:
    with bindings.kb.db.read() as connection:
        return bindings.resolve(connection, request, allow_archived=allow_archived)


def _chat(bindings: BbChatBindings, chat_id: str) -> Chat:
    chat = ChatRepository(bindings.kb.db).get(chat_id)
    if chat is None:
        raise BbBindingConflict("BB_BINDING_MISMATCH")
    return chat


def _messages(chat: Chat, reader: MaterialReader, scope: SourceScope | None,
              request: BbTranscript) -> list[Message]:
    messages: list[Message] = []
    for seq, record in enumerate(request.messages):
        created = (record.created_at.astimezone(UTC).isoformat() if record.created_at is not None else "")
        is_user = record.role == "user"
        if record.state != "done" and not isinstance(request, BbExportTranscript):
            continue
        quotes = tuple(
            Quote(**quote.model_dump()) for quote in record.quotes
            if scope is None or scope.allows(quote.id) or (quote.source == "chat" and quote.id == chat.id)
        )
        parts = (TextPart(record.text),) if is_user else project_answer(reader, scope, chat.id, record.text)
        if parts or record.state != "done":
            messages.append(Message(
                record.message_id, chat.id, seq, record.role, record.state, created, parts,
                engine=None if is_user else chat.engine,
                input=MessageInput(record.text, quotes=quotes) if is_user else None,
                reply_to=record.reply_to,
            ))
    return messages


def _sections(messages: list[Message], target: str | None) -> list[Section]:
    if target is not None:
        answer = next((msg for msg in messages if msg.id == target and msg.role == "assistant"), None)
        if answer is None:
            raise BbBindingConflict("BB_ANSWER_UNAVAILABLE")
        question = next((msg.input for msg in messages if msg.id == answer.reply_to), None)
        return [Section(question.text if question is not None else "", answer.parts)]
    answers = {msg.reply_to: msg for msg in messages if msg.role == "assistant" and msg.reply_to is not None}
    return [Section(msg.input.text, answers[msg.id].parts) for msg in messages
            if msg.input is not None and msg.id in answers]


def _analysis_key(request: BbThread, single_answer: bool, snapshot: object) -> str:
    value = json.dumps([request.chat_id, request.thread_id, single_answer, snapshot],
                       separators=(",", ":"), sort_keys=True)
    return f"pg-analysis-bb-{hashlib.sha256(value.encode()).hexdigest()[:32]}"


def saved_answer_page_id(request: BbThread, message_id: str) -> str:
    return _analysis_key(request, True, message_id)


def saved_answer_page(kb: KnowledgeService, request: BbThread, ids: Iterable[str]) -> PageRecord | None:
    for message_id in dict.fromkeys(ids):
        key = saved_answer_page_id(request, message_id)
        saved = kb.page_repo.get(key)
        if saved is not None and saved.kind == "analysis":
            return saved
        appended = appended_page(kb, key)
        if appended is not None:
            return appended
    return None


def _page_id(request: BbTranscript, target: str | None) -> str:
    if target is not None:
        return saved_answer_page_id(request, target)
    return _analysis_key(request, False, [
        msg.model_dump(mode="json", exclude={"quotes", "files", "state"})
        for msg in request.messages if msg.state == "done"
    ])


def _verify_current(bindings: BbChatBindings, request: BbTranscript, resolved: ResolvedBinding, *,
                    allow_archived: bool = False) -> None:
    if _resolve(bindings, request, allow_archived=allow_archived).grant_revision != resolved.grant_revision:
        raise BbBindingConflict("BB_SCOPE_CHANGED")


def save(bindings: BbChatBindings, text_layer: TextLayer, request: BbTranscript) -> KbSavedAnalysis:
    kb = bindings.kb
    resolved = _resolve(bindings, request)
    chat = _chat(bindings, request.chat_id)
    reader = MaterialReader(kb, text_layer)
    target = request.message_id if isinstance(request, BbSaveAnswer) else None
    sections = _sections(_messages(chat, reader, resolved.sources, request), target)
    if not sections:
        raise AnalysisRefused("There are no finished answers to save from this chat.")
    page_id = _page_id(request, target)
    writer = AnalysisWriter(kb, reader, read_settings(kb.settings).language)
    with kb.writing():
        current = _resolve(bindings, request)
        existing = kb.page_repo.get(page_id)
        if existing is not None and existing.kind != "analysis":
            raise BbBindingConflict("BB_SAVED_PAGE_MISMATCH")
        if existing is None and isinstance(request, BbSaveAnswer):
            existing = appended_page(kb, page_id) or saved_answer_page(kb, request, request.aliases)
        if existing is not None:
            return KbSavedAnalysis.model_validate({
                "id": existing.id, "kind": existing.kind, "title": existing.title, "warning": None,
            })
        if current.grant_revision != resolved.grant_revision:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
        titles = [sections[0].question, chat.title] if target is not None else [chat.title]
        destination = request.page_id if isinstance(request, BbSaveAnswer) else None
        saved = writer.save_blocks(titles, writer.blocks(sections), chat.id, page_id=page_id,
                                   destination=destination)
        return KbSavedAnalysis.model_validate({
            "id": saved.id, "kind": saved.kind, "title": saved.title, "warning": writer.warning,
        })


class BbExportTranscript(BbTranscript):
    format: ExportFormat = "markdown"


class BbChatExport(KbChatExport):
    scope_revision: str


def export(bindings: BbChatBindings, text_layer: TextLayer, request: BbExportTranscript) -> BbChatExport:
    resolved = _resolve(bindings, request, allow_archived=True)
    chat = _chat(bindings, request.chat_id)
    reader = MaterialReader(bindings.kb, text_layer)
    messages = _messages(chat, reader, resolved.sources, request)
    files = {msg.message_id: [" ".join(name.replace("\\", "/").rsplit("/", 1)[-1].split())
                              for name in msg.files] for msg in request.messages if msg.files}
    result = export_chat(bindings.kb, chat, messages, utc_now, request.format, files=files)
    _verify_current(bindings, request, resolved, allow_archived=True)
    return BbChatExport(file_name=result.file_name, format=result.format, content=result.content,
                        scope_revision=resolved.grant_revision)
