"""``/kb/chats``: general chats (area C1, API-B2 §3).

Errors keep the usual ``{"detail": "…"}`` shape; conflicts the UI branches on
add a machine ``code`` (``ANSWERING``, ``AGENT_UNAVAILABLE`` with ``engine`` and
``action``, ``ALREADY_SAVED`` with ``saved_page_id`` …) next to ``detail``.
"""
from __future__ import annotations

from collections.abc import Callable, Coroutine
from dataclasses import replace
from typing import Annotated, Any, cast

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute

from ...visual_transport041.runtime import VisualUnsupportedError
from ..agents.registry import EngineUnavailable
from ..agents.runtime_mode import bb_desktop_mode
from ..agents.web import site_of
from ..answer_blocks.part import BlockPart
from ..chats.blocks import finish_drawing
from ..chats.events import ChatEvent
from ..chats.export import ExportFormat
from ..chats.fix_part import WikiFixPart
from ..chats.model import (
    CitePart,
    ConnectionPart,
    FilePart,
    KnowledgePart,
    MemoryPart,
    Message,
    MessageInput,
    OpenContext,
    PagePart,
    Part,
    PermissionPart,
    QuestionPart,
    Quote,
    Ref,
    ResearchPart,
    SelectedItem,
    Selection,
    StudyPart,
    TextOnlyPart,
    TextPart,
    ToolPart,
    WebCitePart,
    WebSearchPart,
)
from ..chats.resolve import tool_label
from ..chats.service import ChatConflict, ChatService, ChatView, memory_view
from ..chats.store import ChatRepository
from ..errors import KnowledgeError
from ..explore.discuss import discuss_badge, discuss_badges
from ..mcp.bb_adoptions import recording_shell
from ..permissions.broker import PermissionConflict
from ..permissions.search_rules import ActiveRules, SearchRulesStore
from ..permissions.store import ControlStore, PermissionRecord, QuestionRecord
from ..permissions.web_search import WebSearchRecord, WebSearchStore
from ..service import KnowledgeService
from ..store.database import MAX_DB_INT
from ..study.service import StudyService
from .chat_frames import list_answer_frames, pin_answer_frame, read_answer_frame
from .citation_details import Details, citation_details
from .deps import kb_call
from .schemas import KbCitation, KbPageRef
from .schemas_blocks import answer_block_part
from .schemas_chats import (
    KbArchivedChats,
    KbBranchParent,
    KbChat,
    KbChatContextParts,
    KbChatCreate,
    KbChatEvent,
    KbChatEvents,
    KbChatExport,
    KbChatFilter,
    KbChatLastChoice,
    KbChatListEvents,
    KbChatPatch,
    KbChatSummary,
    KbCitePart,
    KbCompatibleModel,
    KbConnectionFolder,
    KbConnectionPart,
    KbDiscussFinding,
    KbFailure,
    KbFilePart,
    KbKnowledgePart,
    KbMemoryPart,
    KbMessage,
    KbMessageEdit,
    KbMessageInput,
    KbMessagePart,
    KbOpenContext,
    KbPagePart,
    KbPermissionChange,
    KbPermissionPart,
    KbPermissionSummary,
    KbQuestionOption,
    KbQuestionPart,
    KbQuote,
    KbRef,
    KbSavedAnalysis,
    KbSelectedItem,
    KbSelection,
    KbSend,
    KbSendResult,
    KbTextOnlyPart,
    KbTextPart,
    KbTextSelection,
    KbToolPart,
    KbToolTarget,
    KbVisualLocator,
    KbVisualPreflightRequest,
    KbVisualPreflightResponse,
)
from .schemas_web import KbHiddenSite, KbRulesInForce, KbWebCitePart, KbWebLink, KbWebSearchPart
from .schemas_wiki_fix import KbWikiFixPart, wiki_fix_part
from .study import study_part

MAX_WAIT_S = 25.0
MEMORY_ACTIONS = frozenset({"create", "append", "replace", "delete"})
MAX_LIST = 500


def error_response(error: KnowledgeError) -> JSONResponse:
    if isinstance(error, VisualUnsupportedError):
        return JSONResponse(status_code=error.status_code, content=error.payload())
    content: dict[str, Any] = {"detail": error.message}
    if isinstance(error, ChatConflict):
        content.update(code=error.code, **error.extra)
    elif isinstance(error, PermissionConflict):
        content.update(code=error.code)
    elif isinstance(error, EngineUnavailable):
        content.update(code="AGENT_UNAVAILABLE", engine=error.engine, action=error.action)
    return JSONResponse(status_code=error.status_code, content=content)


class ChatRoute(APIRoute):
    """Domain errors raised by a chat endpoint become plain-English JSON errors (with a code if any)."""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def guarded(request: Request) -> Response:
            try:
                return await handler(request)
            except KnowledgeError as error:
                return error_response(error)

        return guarded


router = APIRouter(prefix="/kb/chats", tags=["kb"], route_class=ChatRoute)
router.add_api_route("/{chat_id}/answer-frames", list_answer_frames, methods=["GET"])
router.add_api_route("/{chat_id}/messages/{message_id}/frames/{frame_id}", read_answer_frame, methods=["GET"])
router.add_api_route(
    "/{chat_id}/messages/{message_id}/frames/{frame_id}/pin", pin_answer_frame, methods=["POST"],
)


def get_chats(request: Request) -> ChatService:
    return cast(ChatService, request.app.state.runtime.kb_chats)


ChatsDep = Annotated[ChatService, Depends(get_chats)]
After = Annotated[int, Query(ge=0, le=MAX_DB_INT)]
Wait = Annotated[float, Query(ge=0, le=MAX_WAIT_S)]


# -- presenting ---------------------------------------------------------------------


class Presenter:
    """Domain messages → API models; titles, times and availability are looked up now."""

    def __init__(self, kb: KnowledgeService, study: StudyService | None = None) -> None:
        self.kb = kb
        self.controls = ControlStore(kb.db)
        self.web = WebSearchStore(kb.db)
        #: Chat presenters share the runtime's pending Study checks.
        self.study = study if study is not None else StudyService(kb, None, language=lambda: "en")
        self._folders: dict[str, str] = {}

    def citation(self, material_id: str, seg: int, quote: str | None) -> KbCitation:
        found = self.kb.material_repo.fragment_map({(material_id, seg)}).get((material_id, seg))
        if found is None:
            library_id = self.kb.view().library_id
            with self.kb.db.read() as conn:
                meta = citation_details(conn, library_id or "", {material_id}).get(material_id, Details())
            return KbCitation(material_id=material_id, seg=seg, available=False, material_title=None,
                              start_ms=None, end_ms=None, page=None, quote=quote,
                              deleted_at=meta.get("deleted_at"))
        fragment, title = found
        return KbCitation(material_id=material_id, seg=seg, available=True, material_title=title,
                          start_ms=fragment.start_ms, end_ms=fragment.end_ms, page=fragment.page, quote=quote)

    def page_ref(self, page_id: str, title: str = "", kind: str = "concept") -> KbPageRef:
        record = self.kb.page_repo.get(page_id)
        if record is not None:
            title, kind = record.title, record.kind
        return KbPageRef.model_validate({"id": page_id, "kind": kind, "title": title})

    def folder_name(self, folder_id: str) -> str:
        if folder_id not in self._folders:
            folder = self.kb.folder_repo.get(folder_id)
            self._folders[folder_id] = folder.name if folder else ""
        return self._folders[folder_id]

    def part(self, part: Part) -> KbMessagePart:
        if isinstance(part, FilePart):
            return KbMessagePart(KbFilePart(type="file", id=part.id, name=part.name,
                                            mime_type=part.mime_type, size=part.size))
        if isinstance(part, PermissionPart):
            record = self.controls.permission(part.permission_id)
            return KbMessagePart(permission_part(record) if record is not None
                                 else KbTextPart(type="text", text=""))
        if isinstance(part, QuestionPart):
            found = self.controls.question(part.question_id)
            return KbMessagePart(question_part(found) if found is not None
                                 else KbTextPart(type="text", text=""))
        if isinstance(part, WebSearchPart):
            search = self.web.get(part.search_id)
            return KbMessagePart(web_search_part(search) if search is not None
                                 else KbTextPart(type="text", text=""))
        if isinstance(part, ResearchPart):
            # Legacy stored cards remain in the database but no longer offer research actions.
            return KbMessagePart(KbTextPart(type="text", text=""))
        if isinstance(part, StudyPart):
            block = self.study.store.block(part.study_id)
            return KbMessagePart(study_part(self.study, block, self.citation) if block is not None
                                 else KbTextPart(type="text", text=""))
        if isinstance(part, BlockPart):
            exists = lambda page_id: self.kb.page_repo.get(page_id) is not None  # noqa: E731
            return KbMessagePart(answer_block_part(part, self.citation, self.page_ref, exists))
        if isinstance(part, WikiFixPart):  # P2: «Fix in wiki»
            exists = lambda page_id: self.kb.page_repo.get(page_id) is not None  # noqa: E731
            return KbMessagePart(wiki_fix_part(part, self.page_ref, exists))
        if isinstance(part, TextPart):
            return KbMessagePart(KbTextPart(type="text", text=part.text))
        if isinstance(part, TextOnlyPart):
            return KbMessagePart(KbTextOnlyPart(type="text_only", label=part.label))
        if isinstance(part, CitePart):
            if part.quote_status == "out_of_focus":
                ref = KbCitation(material_id=part.material_id, seg=part.seg, available=False,
                                 material_title=None, start_ms=None, end_ms=None, page=None,
                                 quote_status="out_of_focus", claim_status="unverified")
                return KbMessagePart(KbCitePart(type="cite", citation=ref))
            ref = self.citation(part.material_id, part.seg, part.quote)
            if part.quote_status:
                ref.quote_status = part.quote_status if ref.available else "unavailable"
                ref.claim_status = (part.claim_status or "unverified") if ref.available else "unverified"
            return KbMessagePart(KbCitePart(type="cite", citation=ref))
        if isinstance(part, WebCitePart):
            return KbMessagePart(KbWebCitePart(type="web_cite", id=part.id, title=part.title,
                                               url=part.url, text=part.text, fetched_at=part.fetched_at))
        if isinstance(part, PagePart):
            page = self.page_ref(part.page_id, part.title, part.kind)
            available = self.kb.page_repo.get(part.page_id) is not None
            return KbMessagePart(KbPagePart(type="page", page=page, block_id=part.block_id,
                                            available=available))
        if isinstance(part, ConnectionPart):
            linked = part.page_id is not None and self.kb.page_repo.get(part.page_id) is not None
            folders = [KbConnectionFolder(folder_id=side.folder_id,
                                          folder_name=self.folder_name(side.folder_id), text=side.text,
                                          citation=self.citation(side.material_id, side.seg, side.quote))
                       for side in part.sides]
            return KbMessagePart(KbConnectionPart(
                type="connection", inference=part.inference, folders=folders,
                page=self.page_ref(part.page_id) if linked and part.page_id else None,
            ))
        if isinstance(part, MemoryPart):
            # N6 «Я»: the stored part holds a generic label only; the edit's own words come from the vault.
            skill_title, summary = memory_view(self.kb, part)
            return KbMessagePart(KbMemoryPart(
                type="memory", edit_id=part.edit_id, skill_id=part.skill_id, skill_title=skill_title,
                action=cast(Any, part.action if part.action in MEMORY_ACTIONS else "append"),
                summary=summary, undone=part.undone))
        if isinstance(part, KnowledgePart):
            return KbMessagePart(KbKnowledgePart(type="knowledge"))
        target = KbToolTarget(type=cast(Any, part.target[0]), id=part.target[1]) if part.target else None
        return KbMessagePart(KbToolPart(
            type="tool", name=part.name, label=tool_label(part.name, part.label), target=target,
            call_id=part.call_id, status=part.status, started_at=part.started_at,
            found_materials=part.found_materials, read_materials=part.read_materials,
            duration_ms=part.duration_ms))

    def message(self, message: Message) -> KbMessage:
        given = message.input
        # Checkpoints recovered after a crash prove neither a tool result nor its duration.
        parts = (message.parts if message.state == "streaming" else tuple(
            replace(part, status="unknown", duration_ms=None, target=None) if isinstance(part, ToolPart)
            and part.status == "running" else part for part in finish_drawing(message.parts)))
        return KbMessage(
            id=message.id, seq=message.seq, role=message.role, created_at=message.created_at,
            engine=message.engine, model=message.model, state=message.state,
            work_duration_ms=message.work_duration_ms,
            # P1: unfinished blocks in a recovered checkpoint remain unfinished.
            parts=[self.part(part) for part in parts],
            failure=KbFailure(
                kind="other" if message.failure.kind == "context_limit" else message.failure.kind,
                message=message.failure.message, retry_at=message.failure.retry_at, code=message.failure.code,
            ) if message.failure else None,
            saved_page_id=message.saved_page_id,
            input=KbMessageInput(
                text=given.text,
                mentions=[KbRef(type=ref.type, id=ref.id, title=ref.title) for ref in given.mentions],
                quotes=[KbQuote(source=quote.source, id=quote.id, block_id=quote.block_id, seg=quote.seg,
                                message_id=quote.message_id, text=quote.text) for quote in given.quotes],
                attachments=list(given.attachments),
                selection=_selection_out(given.selection),
                text_only=given.text_only,
            ) if given is not None else None,
        )

    def event(self, event: ChatEvent) -> KbChatEvent:
        return KbChatEvent(seq=event.seq, type=event.type, message_id=event.message_id, text=event.text,
                           part=self.part(event.part) if event.part is not None else None,
                           message=self.message(event.message) if event.message is not None else None)


def summary(view: ChatView, discuss: KbDiscussFinding | None = None) -> KbChatSummary:
    chat = view.chat
    return KbChatSummary(
        id=chat.id, title=chat.title, archived=chat.archived, pinned=chat.pinned,
        engine=chat.engine, model=chat.model, effort=chat.effort,
        created_at=chat.created_at, updated_at=chat.updated_at, last_preview=chat.last_preview,
        recording_material_id=chat.recording_material_id, folder_ids=list(chat.folder_ids), state=view.state,
        unread=chat.unread, waiting_for_user=view.waiting, research_task_id=chat.research_task_id,
        discuss_finding=discuss,  # FX-3: the Explore paper this chat discusses, if any
    )


def permission_part(record: PermissionRecord) -> KbPermissionPart:
    preview = record.preview
    found = preview.get("summary")
    raw: dict[str, Any] = found if isinstance(found, dict) else {}
    summary = KbPermissionSummary(added=int(raw.get("added", 0)), changed=int(raw.get("changed", 0)),
                                  removed=int(raw.get("removed", 0)),
                                  user_notes_untouched=bool(raw.get("user_notes_untouched", True)))
    changes = [KbPermissionChange.model_validate(item) for item in preview.get("changes") or []
               if isinstance(item, dict)]
    return KbPermissionPart(
        type="permission", id=record.id, kind=record.kind, engine=record.engine, page_id=record.page_id,
        title=record.title, status=record.status, auto=record.auto, reason=record.reason, summary=summary,
        changes=changes, recipient=preview.get("recipient"), arguments=preview.get("arguments"),
        path=preview.get("path") if isinstance(preview.get("path"), str) else None,
        new_title=preview.get("new_title") if isinstance(preview.get("new_title"), str) else None,
        linking_pages=int(preview.get("linking_pages") or 0),
        links_unlinked=int(preview.get("links_unlinked") or 0),
        undoable=record.status == "allowed" and record.applied and bool(record.undo),
    )


def web_search_part(record: WebSearchRecord) -> KbWebSearchPart:
    links = [KbWebLink(title=link.title, url=link.url, site=site_of(link.url)) for link in record.links]
    return KbWebSearchPart(
        type="web_search", id=record.id, engine=cast(Any, record.engine), query=record.query,
        allowed_domains=list(record.allowed_domains), blocked_domains=list(record.blocked_domains),
        status=record.status, auto=record.auto, reason=record.reason, links=links,
        execution=record.execution, started_at=record.started_at, duration_ms=record.duration_ms,
        execution_error=record.execution_error,
        call_id=None if record.browser or record.science else record.call_id,
        browser=record.browser, science=record.science,
        searcher=cast(Any, record.searcher),
        rules=rules_in_force(record.rules) if record.rules is not None else None,
        hidden=[KbHiddenSite(site=site, count=count) for site, count in record.hidden])


def rules_in_force(rules: ActiveRules) -> KbRulesInForce:
    return KbRulesInForce(never=list(rules.never), settings_never=list(rules.settings_never),
                          only=list(rules.only), prefer=list(rules.prefer), origin=rules.origin,
                          everywhere_once=rules.everywhere_once, only_empty=rules.only_empty,
                          web_off=rules.web_off, time_window=rules.time_window)


def question_part(record: QuestionRecord) -> KbQuestionPart:
    return KbQuestionPart(
        type="question", id=record.id, engine=record.engine, question=record.question,
        options=[KbQuestionOption(label=option.label, description=option.description,
                                  recommended=option.recommended) for option in record.options],
        allow_other=True, status=record.status, answer=record.answer,
    )


def full_chat(kb: KnowledgeService, view: ChatView, study: StudyService | None = None) -> KbChat:
    presenter = Presenter(kb, study)
    discuss = discuss_badge(kb.db, view.chat.id)
    parent = ChatRepository(kb.db).branch_parent(view.chat.id)
    return KbChat(**summary(view, discuss).model_dump(),
                  branch_of=KbBranchParent(id=parent[0], title=parent[1], seq=parent[2]) if parent else None,
                  messages=[presenter.message(m) for m in view.messages], cursor=view.cursor)


def _messages(kb: KnowledgeService, messages: list[Message], study: StudyService | None) -> list[KbMessage]:
    presenter = Presenter(kb, study)
    return [presenter.message(message) for message in messages]


def _send_result(
    kb: KnowledgeService, pair: tuple[Message, Message], study: StudyService | None,
) -> KbSendResult:
    user, assistant = _messages(kb, list(pair), study)
    return KbSendResult(user=user, assistant=assistant)


def _selection_out(selection: Selection | None) -> KbSelection | KbTextSelection | None:
    if selection is None:
        return None
    if selection.kind == "text":
        if selection.intent == "ask":
            return None
        return KbTextSelection(kind="text", message_id=selection.message_id,
                               text=selection.text, intent=selection.intent)
    return KbSelection(message_id=selection.message_id, block_id=selection.block_id, kind=selection.kind,
                       title=selection.title, intent=selection.intent,
                       items=[KbSelectedItem(id=item.id, label=item.label) for item in selection.items])


def _selection_in(body: KbSend | KbMessageEdit) -> Selection | None:
    picked = body.selection if isinstance(body, KbSend) else None
    if picked is None:
        return None
    if isinstance(picked, KbTextSelection):
        return Selection(picked.message_id, "", "text", None, (), picked.intent, picked.text)
    return Selection(picked.message_id, picked.block_id, picked.kind, None,
                     tuple(SelectedItem(item.id, item.label) for item in picked.items), picked.intent)


def to_input(body: KbSend | KbMessageEdit) -> MessageInput:
    """What the composer sent; an edit carries no context (the question keeps its own)."""
    context = body.context if isinstance(body, KbSend) else KbOpenContext()
    return MessageInput(
        text=body.text,
        mentions=tuple(Ref(ref.type, ref.id, ref.title) for ref in body.mentions),
        quotes=tuple(Quote(quote.source, quote.id, quote.text, quote.block_id, quote.seg, quote.message_id)
                     for quote in body.quotes),
        attachments=tuple(body.attachments),
        context=OpenContext(context.open_page_id, context.open_material_id, context.open_study_id),
        selection=_selection_in(body),
        text_only=body.text_only,
    )


def _require_legacy_foreground() -> None:
    if bb_desktop_mode():
        raise ChatConflict("This chat uses the desktop agent service.", "BB_FOREGROUND_REQUIRED")


# -- routes ---------------------------------------------------------------------------


@router.get("")
async def list_chats(chats: ChatsDep, q: Annotated[str | None, Query(max_length=300)] = None,
                     filter: KbChatFilter = "all", folder_id: str | None = None,
                     limit: Annotated[int, Query(ge=1, le=MAX_LIST)] = MAX_LIST,
                     paged: bool = False, after_key: str | None = None,
                     after_id: str | None = None, legacy_only: bool = False) -> list[KbChatSummary]:
    """Newest activity first; ``q`` searches chat titles and messages."""
    if (after_key is None) != (after_id is None):
        raise HTTPException(422, 'The cursor needs both its activity time and chat ID.')
    views = await chats.list_chats(query=q, filter=filter, folder_id=folder_id, limit=limit,
                                  paged=paged or after_id is not None, after_key=after_key,
                                  after_id=after_id, legacy_only=legacy_only)
    badges = await kb_call(discuss_badges, chats.kb.db, [view.chat.id for view in views])
    return [summary(view, badges.get(view.chat.id)) for view in views]


@router.get('/count')
async def chat_count(chats: ChatsDep, legacy_only: bool = False) -> int:
    return await kb_call(chats.repo.count, legacy_only=legacy_only)


@router.post("", status_code=201)
async def create_chat(chats: ChatsDep, body: KbChatCreate | None = None) -> KbChat:
    request = body or KbChatCreate()
    initial = await kb_call(SearchRulesStore(chats.kb.db, chats.kb.settings).defaults)
    if request.search_rules is not None:
        settings = await kb_call(SearchRulesStore(chats.kb.db, chats.kb.settings).global_rules)
        initial = request.search_rules.initial(settings)
    if bb_desktop_mode() and request.recording_material_id is not None:
        chat = await kb_call(
            recording_shell, chats.kb, request.recording_material_id, request.title,
            request.engine or chats.registry.default(), initial,
        )
        return await kb_call(full_chat, chats.kb, await chats.get(chat.id), chats.study)
    _require_legacy_foreground()
    view = await chats.create(title=request.title, engine=request.engine, model=request.model,
                              effort=request.effort, recording_material_id=request.recording_material_id,
                              initial_search_rules=initial)
    return await kb_call(full_chat, chats.kb, view, chats.study)


@router.put("/last-choice", status_code=204)
async def remember_last_choice(chats: ChatsDep, body: KbChatLastChoice) -> None:
    """The agent, model and reasoning picked in the New chat field: the next new chat starts from them."""
    await chats.remember_choice(body.engine, body.model, body.effort)


@router.post("/visual-preflight")
async def visual_preflight(body: KbVisualPreflightRequest, chats: ChatsDep) -> KbVisualPreflightResponse:
    """Preflight visual source capability, permissions and text-only fallback before send."""
    given = MessageInput(
        text=body.text,
        mentions=tuple(Ref(ref.type, ref.id, ref.title) for ref in body.mentions),
        quotes=tuple(Quote(q.source, q.id, q.text, q.block_id, q.seg, q.message_id) for q in body.quotes),
        attachments=tuple(body.attachments),
        context=OpenContext(
            body.context.open_page_id,
            body.context.open_material_id,
            body.context.open_study_id,
        ),
    )
    outcome = await chats.visual_preflight(
        chat_id=body.chat_id,
        engine=body.engine,
        model=body.model,
        given=given,
    )
    unsupported = outcome.unsupported
    locator = outcome.locator
    return KbVisualPreflightResponse(
        requires_visual=outcome.requires_visual,
        supported=outcome.supported,
        engine=outcome.decision.engine,
        model_id=outcome.decision.model_id,
        state=outcome.decision.state,
        reason_code=(
            unsupported.reason_code if unsupported is not None else outcome.decision.reason_code
        ),
        title=unsupported.title if unsupported is not None else None,
        detail=(
            unsupported.detail
            if unsupported is not None
            else outcome.decision.reason
        ),
        text_only_available=outcome.text_only_available,
        draft_preserved=unsupported.draft_preserved if unsupported is not None else True,
        locator=(
            KbVisualLocator(
                material_id=locator.material_id,
                source_kind=locator.source_kind,
                page=locator.page,
                timestamp_ms=locator.timestamp_ms,
                label=locator.label,
            )
            if locator is not None
            else None
        ),
        compatible_models=[
            KbCompatibleModel(
                engine=hint.engine,
                model_id=hint.model_id,
                label=hint.label,
                provider=hint.provider,
            )
            for hint in outcome.compatible_models
        ],
    )


@router.get("/archived")
async def archived_chats(
    chats: ChatsDep, limit: Annotated[int, Query(ge=1, le=MAX_DB_INT)] = MAX_LIST,
) -> KbArchivedChats:
    views = await chats.list_chats(archived=True, limit=limit, paged=True)
    badges = await kb_call(discuss_badges, chats.kb.db, [view.chat.id for view in views])
    return KbArchivedChats(chats=[summary(view, badges.get(view.chat.id)) for view in views])


@router.post("/{chat_id}/archive")
async def archive_chat(chat_id: str, chats: ChatsDep) -> KbChatSummary:
    view = await chats.set_archived(chat_id, True)
    return summary(view, await kb_call(discuss_badge, chats.kb.db, chat_id))


@router.post("/{chat_id}/restore")
async def restore_chat(chat_id: str, chats: ChatsDep) -> KbChatSummary:
    view = await chats.set_archived(chat_id, False)
    return summary(view, await kb_call(discuss_badge, chats.kb.db, chat_id))


@router.get("/events")
async def chat_list_events(chats: ChatsDep, after: After = 0, wait: Wait = 0,
                           limit: Annotated[int | None, Query(ge=1, le=101)] = None) -> KbChatListEvents:
    """Changes of the chat list (answering / new answer / renamed …) after the cursor."""
    views, cursor = await chats.list_events(after, wait, limit=limit)
    badges = await kb_call(discuss_badges, chats.kb.db, [view.chat.id for view in views])
    return KbChatListEvents(chats=[summary(view, badges.get(view.chat.id)) for view in views], cursor=cursor)


@router.get("/{chat_id}/context-parts")
async def chat_context_parts(chat_id: str, chats: ChatsDep) -> KbChatContextParts:
    rows = await kb_call(chats.repo.context_parts, chat_id)
    return KbChatContextParts.model_validate({"parts": rows})


@router.get("/{chat_id}")
async def read_chat(chat_id: str, chats: ChatsDep, legacy_only: bool = False) -> KbChat:
    view = await (chats.get_legacy(chat_id) if legacy_only else chats.get(chat_id))
    return await kb_call(full_chat, chats.kb, view, chats.study)


@router.patch("/{chat_id}")
async def change_chat(chat_id: str, body: KbChatPatch, chats: ChatsDep) -> KbChatSummary:
    """Rename, pin, or switch the agent/model/effort (a ``system`` message records the switch)."""
    changes = {name: getattr(body, name) for name in body.model_fields_set}
    if changes.keys() & {"engine", "model", "effort"}:
        _require_legacy_foreground()
    for name in ("title", "pinned", "engine"):
        if changes.get(name, ...) is None:
            del changes[name]
    view = await chats.patch(chat_id, changes)
    return summary(view, await kb_call(discuss_badge, chats.kb.db, chat_id))


@router.delete("/{chat_id}", status_code=204)
async def delete_chat(chat_id: str, chats: ChatsDep, keep_experience: bool = True) -> None:
    await chats.delete(chat_id, keep_experience=keep_experience)


@router.post("/{chat_id}/read", status_code=204)
async def read_answers(chat_id: str, chats: ChatsDep) -> None:
    await chats.mark_read(chat_id)


@router.post("/{chat_id}/messages", status_code=202, dependencies=[Depends(_require_legacy_foreground)])
async def send_message(chat_id: str, body: KbSend, chats: ChatsDep) -> KbSendResult:
    """Starts the answer; follow it with ``GET /kb/chats/{id}/events``."""
    target = body.expected_target
    expected = (target.engine, target.model, target.effort) if target is not None else None
    user, answer = await chats.send(chat_id, to_input(body), expected_target=expected)
    return await kb_call(_send_result, chats.kb, (user, answer), chats.study)


@router.get("/{chat_id}/events")
async def chat_events(chat_id: str, chats: ChatsDep, after: After = 0, wait: Wait = 0) -> KbChatEvents:
    events, cursor = await chats.events(chat_id, after, wait)

    def present() -> KbChatEvents:
        presenter = Presenter(chats.kb, chats.study)
        return KbChatEvents(events=[presenter.event(event) for event in events], cursor=cursor)

    return await kb_call(present)


@router.post("/{chat_id}/messages/{message_id}/stop")
async def stop_answer(chat_id: str, message_id: str, chats: ChatsDep) -> KbMessage:
    message = await chats.stop(chat_id, message_id)
    return (await kb_call(_messages, chats.kb, [message], chats.study))[0]


@router.post("/{chat_id}/messages/{message_id}/regenerate", status_code=202,
             dependencies=[Depends(_require_legacy_foreground)])
async def regenerate_answer(chat_id: str, message_id: str, chats: ChatsDep) -> KbSendResult:
    """A new answer to the same question; the earlier answer stays."""
    return await kb_call(_send_result, chats.kb, await chats.regenerate(chat_id, message_id), chats.study)


@router.post("/{chat_id}/messages/{message_id}/resume", status_code=202,
             dependencies=[Depends(_require_legacy_foreground)])
async def resume_answer(chat_id: str, message_id: str, chats: ChatsDep) -> KbSendResult:
    """After an interrupted answer: the same question is answered again from the start."""
    return await kb_call(_send_result, chats.kb, await chats.resume(chat_id, message_id), chats.study)


@router.post("/{chat_id}/messages/{message_id}/edit", status_code=202,
             dependencies=[Depends(_require_legacy_foreground)])
async def edit_question(chat_id: str, message_id: str, body: KbMessageEdit, chats: ChatsDep) -> KbSendResult:
    """Your question, changed: every later message goes and it is answered again (409 while answering)."""
    edited = await chats.edit(chat_id, message_id, to_input(body))
    return await kb_call(_send_result, chats.kb, edited, chats.study)


@router.post("/{chat_id}/messages/{message_id}/save")
async def save_answer(
    chat_id: str, message_id: str, chats: ChatsDep,
    page_id: Annotated[str | None, Query(max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")] = None,
) -> KbSavedAnalysis:
    """Save to a new or chosen page. A second save is 409 ``ALREADY_SAVED``.
    A diagram without material citations is left out and named in ``warning``."""
    page_id, kind, title, warning = await chats.save_message(chat_id, message_id, page_id)
    return KbSavedAnalysis.model_validate({"id": page_id, "kind": kind, "title": title, "warning": warning})


@router.post("/{chat_id}/save")
async def save_chat(chat_id: str, chats: ChatsDep) -> KbSavedAnalysis:
    """The whole chat (each question with its latest finished answer) as one analysis page."""
    page_id, kind, title, warning = await chats.save_chat(chat_id)
    return KbSavedAnalysis.model_validate({"id": page_id, "kind": kind, "title": title, "warning": warning})


@router.get("/{chat_id}/export")
async def export_chat(chat_id: str, chats: ChatsDep, format: ExportFormat = "markdown") -> KbChatExport:
    exported = await chats.export(chat_id, format)
    return KbChatExport.model_validate(exported, from_attributes=True)


@router.post("/{chat_id}/messages/{message_id}/wiki-fixes/{fix_id}/apply")
async def apply_wiki_fix(chat_id: str, message_id: str, fix_id: str, request: Request,
                         chats: ChatsDep) -> KbWikiFixPart:
    """P2 «Fix in wiki»: the agent's proposal written as the user's edit — only if the block is still
    exactly as the card shows; otherwise the card turns ``stale`` and nothing is written."""
    fixes = request.app.state.runtime.kb_wiki_fixes
    part = await fixes.apply(chat_id, message_id, fix_id)
    exists = lambda page_id: chats.kb.page_repo.get(page_id) is not None  # noqa: E731
    return await kb_call(wiki_fix_part, part, Presenter(chats.kb).page_ref, exists)
