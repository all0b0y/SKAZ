"""``runtime.kb_chats``: general chats (area C1).

* No filter of areas: the agent finds its way through the wiki with the SKAZ
  tools; it is told what is open next to the chat and whether a recording is
  running (decisions 26, 34 and the v3/v4 chat).
* Chats answer in parallel; a chat has one current answer. Its explicit follow-ups never
  answer an agent question, approve an operation or start another chat.
* No silent substitution: the chat's own agent runs, or the request fails with
  the agent's plain reason. Switching the agent writes a ``system`` message and
  the next agent receives the conversation.
* An answer stopped by a limit or an error is ``interrupted`` with the reason;
  "Resume" asks the same question again from the start.
* Ids in answers are checked before they become chips (``chats.resolve``).
* Nothing reaches the wiki unless the user saves it (``chats.analysis``).
* N6: with an agent that keeps live sessions (Codex) a chat is one agent session: SKAZ sends only the
  new message (plus ``[context]`` notes), reverts the session in place for edit / regenerate / resume,
  or starts a new one seeded with the history (``chats.live``). Old sessions are deleted with the
  chat, on an engine switch and on sign-out (a durable, retried list).
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import sqlite3
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

from ...native_io import disk_call, drain_on_cancel
from ...visual_transport041.authorization import AuthorizedVisualPayload
from ...visual_transport041.runtime import (
    VisualPreflightOutcome,
    authorize_visual_turn,
    derive_visual_intent,
    preflight_visual_turn,
)
from ...visual_transport041.video_frames import (
    AnswerFrame,
    FrameChoice,
    FramePinCache,
    frame_citation,
    require_retainable_frame,
)
from ..agents import update_gate
from ..agents.engine import (
    AgentEngine,
    AgentEvent,
    AgentTurn,
    Compacted,
    Completed,
    EngineId,
    Failed,
    ProfileMode,
    SessionBound,
    SessionDeleteDeferred,
    TextDelta,
    ToolCall,
    ToolResult,
    ToolSpec,
    TurnMessage,
    collect,
    session_support,
)
from ..agents.last_choice import LastChoice
from ..agents.registry import ENGINE_IDS, ENGINE_NAMES, AgentView, EngineRegistry, EngineUnavailable
from ..agents.tools import ToolRegistry
from ..agents.usage_log import RunUsage, UsageLog
from ..agents.web import NATIVE_WEB, web_instructions, web_support
from ..answer_blocks import usage as block_usage
from ..answer_blocks.part import BlockPart, MaterialSource, drawing
from ..errors import KnowledgeError, NotFound
from ..ids import new_id
from ..ingest.protocols import IdentityTextLayer, TextLayer
from ..ingest.settings import read_engine_pauses, read_settings
from ..keyed_locks import KeyedLocks
from ..logsafe import error_note
from ..markdown.text import name_key
from ..me import MeError
from ..me.access import graph_store, me_store
from ..me.adapters import accept_chat, is_branching
from ..me.experience import delivered, original, own_input
from ..me.graph import GraphEdit, GraphUnavailable, MeGraphStore, SourceChange
from ..me.policy import Projection, ProjectionReader, TurnContext, review_requested, task_for
from ..me.prompt import held_after_turn, marks, needs_reseed, snapshot, with_me
from ..me.tools import graph_memory_part
from ..permissions.ask_tool import ASK_TOOL, NATIVE_QUESTIONS
from ..permissions.broker import RESTARTED, PermissionBroker
from ..permissions.broker import STOPPED as STOPPED_WAIT
from ..permissions.questions import QuestionBroker
from ..permissions.search_rules import (
    TIME_WINDOW_RULES,
    TIME_WINDOW_WEB,
    ChatRules,
    SearchRulesStore,
    rules_instructions,
)
from ..permissions.source_scope import SourceScope, scope_of, sources_note
from ..permissions.store import PermissionRecord, QuestionRecord, RunRef
from ..permissions.web_search import ChatWebGate, WebSearchBroker, WebSearchRecord
from ..permissions.web_tool import WEB_TOOL
from ..service import KnowledgeService
from ..skills import SKILL_READER, SkazSkill
from ..skills.settings import enabled_skills
from ..sources.service import SourceService
from ..sources.visual import VisualSourceUnsupported
from ..study.scheduling import Mode
from ..study.store import StudyBlock
from . import shaping
from .analysis import NOTHING_TO_SAVE, ONLY_UNCITED_DIAGRAMS, AnalysisRefused, AnalysisWriter, Section
from .blocks import AnswerBlocks, finish_drawing
from .context import ANSWER_DELIVERY, ContextBuilder, history, instructions
from .events import ChatEvent, ChatFeed, ListFeed
from .export import ChatExport, export_chat
from .fix_part import WikiFixPart
from .followups import Followups, Kind
from .history_tool import HISTORY_TOOL, private_history
from .live import (
    BASE_INSTRUCTIONS,
    COMPACTED_NOTE,
    MAX_DELETE_ATTEMPTS,
    START,
    LiveSession,
    SessionContext,
    SessionDecision,
    SessionStore,
    cited_materials,
    context_note,
    keys,
    live_entries,
    plan_session,
)
from .model import (
    FINISHED,
    Chat,
    CitePart,
    ConnectionPart,
    Failure,
    FrameCitation,
    KnowledgePart,
    MemoryPart,
    Message,
    MessageInput,
    MessageState,
    Part,
    PermissionPart,
    QuestionPart,
    ResearchPart,
    Selection,
    StudyPart,
    TextOnlyPart,
    TextPart,
    ToolPart,
    WebSearchPart,
)
from .parsing import (
    BlockData,
    BlockStart,
    CiteToken,
    ConnectionOut,
    FrameToken,
    KnowledgeOut,
    Output,
    PageToken,
    StreamParser,
    TextOut,
)
from .resolve import MaterialReader, Resolver
from .selection import SelectionInvalid, check_selection
from .store import RESTART_REASON, WIKI_STUDY_CHAT_ID, ChatRepository
from .summary import ChatSummaries
from .text import DEFAULT_TITLE, auto_title, preview, utc_now

if TYPE_CHECKING:  # the study service imports chats (C-17); only annotations name it here
    from ..study.service import StudyService

log = logging.getLogger(__name__)


ChatState = Literal["idle", "answering"]
ListFilter = Literal["all", "pinned", "recording"]
ANSWERING = "The agent is still answering in this chat. Stop it or wait for the answer."
STOPPED = "You stopped the answer."
UNEXPECTED = "The agent stopped unexpectedly. Try again."
NO_TERMINAL = "The agent stopped without finishing the answer."
EMPTY_ANSWER = "The agent returned an empty answer."
CHECKPOINT_S = 2.0
STOP_TIMEOUT_S = 10.0
#: App shutdown: an answer gets this long to stop after the interrupt, then what it streamed so far is
#: saved as interrupted and it is cancelled (the knowledge shutdown deadline is 2.5 s in total).
CLOSE_STOP_S = 1.0
#: Sign-out waits this long for the engine's sessions to be deleted; the rest stays queued (N6).
END_SESSIONS_WAIT_S = 20.0
MENTION_LIMIT = 8
#: Failure kinds that leave the question open for "Resume" (decision on limits).
_INTERRUPTING = frozenset({"limit", "network", "auth", "incompatible"})


_SaveResult = tuple[str, str, str, str | None]


class ChatConflict(KnowledgeError):
    """409 with a machine code the UI can branch on (``ANSWERING``, ``ALREADY_SAVED`` …)."""

    status_code = 409

    def __init__(self, message: str, code: str, **extra: str) -> None:
        super().__init__(message)
        self.code = code
        self.extra = extra


class ChatInvalid(KnowledgeError):
    status_code = 422


@dataclass(frozen=True)
class ChatView:
    chat: Chat
    state: ChatState
    messages: tuple[Message, ...] = ()
    cursor: int = 0
    #: A permission request or a question of this chat waits for the user ("Waiting for you").
    waiting: bool = False


@dataclass(frozen=True)
class MentionResults:
    pages: tuple[tuple[str, str, str], ...]
    materials: tuple[tuple[str, str], ...]
    chats: tuple[tuple[str, str], ...]


@dataclass
class _Run:
    chat_id: str
    run_id: str
    engine: AgentEngine
    message: Message
    task: asyncio.Task[None] | None = None
    profile_mode: ProfileMode = "skaz"
    #: The service is shutting down: a stop here leaves the question resumable.
    closing: bool = False
    deleted: bool = False
    saved_at: float = 0.0
    #: Counters for ``agent_usage`` (never text): when it began, what was sent, tools it called.
    started_at: float = 0.0
    prompt_characters: int = 0
    tool_calls: int = 0
    #: The user (or shutdown) stopped this answer: no reseed starts after it.
    stopping: bool = False
    finishing: bool = False
    #: N6: the question, the live-session plan and what to record once the answer is ``done``.
    question: Message | None = None
    fresh_user: bool = False
    observe_epoch: str | None = None
    graph_epoch: str | None = None
    graph_sensitive: bool = False
    decision: SessionDecision | None = None
    session: LiveSession | None = None
    context: SessionContext | None = None
    #: (message id, digest) of the history a ``start`` seeds the new session with.
    seeded: tuple[tuple[str, str], ...] = ()
    bound: SessionBound | None = None
    session_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    compacted: bool = False
    #: Text or a tool call reached the user: the run can't be retried silently.
    produced: bool = False
    #: The user's own messages that answered the agent's question during this run (the agent got them
    #: inside its turn): recorded as held with the answer, in chat order.
    absorbed: list[Message] = field(default_factory=list)
    #: Pending call identity → stable part index and observed monotonic start (never raw output).
    tool_parts: dict[str, tuple[int, float]] = field(default_factory=dict)
    tool_ids: set[str] = field(default_factory=set)
    #: Q1 n78 H-2: a hard search rule is in force, so this (Claude Code) chat searches through
    #: ``skaz_web_search`` — SKAZ screens the links first — and its own WebSearch is not offered.
    skaz_web: bool = False
    #: V4: verified visual payloads authorized for this turn's model/transport only.
    visuals: tuple[AuthorizedVisualPayload, ...] = ()
    visual_library: Path | None = None
    history_library: tuple[str, int] | None = None
    cited_frames: dict[str, AuthorizedVisualPayload] = field(default_factory=dict)

    @property
    def session_engine(self) -> str:
        return f"personal:{self.engine.id}" if self.profile_mode == "personal" else self.engine.id


@dataclass(frozen=True)
class _PreparedSend:
    chat: Chat
    engine: AgentEngine
    user: Message
    answer: Message
    prior: list[Message]
    visuals: tuple[AuthorizedVisualPayload, ...]
    epoch: str | None
    title: str | None


class ChatService:
    def __init__(self, kb: KnowledgeService, *, agents: Callable[[], EngineRegistry], tools: ToolRegistry,
                 text_layer: Callable[[], TextLayer] | None = None, checkpoint_s: float = CHECKPOINT_S,
                 stop_timeout_s: float = STOP_TIMEOUT_S, close_stop_s: float = CLOSE_STOP_S,
                 permissions: PermissionBroker | None = None,
                 questions: QuestionBroker | None = None,
                 study: StudyService | None = None,
                 web: WebSearchBroker | None = None,
                 sources: Callable[[], SourceService] | SourceService | None = None) -> None:
        self.kb = kb
        self._sources_provider = sources
        self.repo = ChatRepository(kb.db)
        self.followups = Followups(kb.db)
        self._me_reader = ProjectionReader()
        self.usage_log = UsageLog(kb.db)
        self.summaries = ChatSummaries(kb.db, self.usage_log)
        #: N6: each chat's live agent session and the agent sessions waiting to be deleted.
        self.sessions = SessionStore(kb.db)
        self._deleting: asyncio.Task[None] | None = None
        self._delete_again = False
        self._delete_lock = asyncio.Lock()
        #: The next pass after a backoff (a failed deletion's retry time).
        self._delete_timer: asyncio.TimerHandle | None = None
        #: The start-up sweep of agents' local sessions nothing knows (``sweep_sessions``).
        self._sweeping: asyncio.Task[None] | None = None
        #: An engine SKAZ is installing / repairing now: its queued deletions wait (no attempt counted).
        #: The runtime wires it to the install tasks; an update that holds the agent counts as well.
        self.hold_deletions: Callable[[str], bool] = lambda _engine: False
        self._agents = agents
        self.review_shared_tools: Callable[
            [RunRef, MessageInput], Awaitable[tuple[str, tuple[str, ...]] | None]
        ] | None = None
        self.external_skill_state: Callable[[], tuple[frozenset[str], bool]] = lambda: (frozenset(), False)
        self.tools = tools
        self._text_layer = text_layer or (lambda: IdentityTextLayer())
        self._checkpoint_s = checkpoint_s
        self._stop_timeout_s = stop_timeout_s
        self._close_stop_s = close_stop_s
        #: One "Save to wiki" per answer at a time: a double click must not write two analysis pages.
        self._saves: dict[tuple[str, str], asyncio.Task[_SaveResult]] = {}
        self._committing_saves: set[tuple[str, str]] = set()
        #: One part change of a saved answer at a time (read-modify-write of its parts).
        self._parts = KeyedLocks()
        #: Answers that were streaming when SKAZ stopped are "interrupted" (resumable) from now on.
        self.recovered = self.repo.interrupt_streaming()
        #: Agents' wiki changes wait here for the user (phase P); nothing waits across a restart.
        self.permissions = permissions
        if permissions is not None:
            permissions.recover()
            permissions.listeners.append(self._on_permission)
        #: Agents' questions (native or ``skaz_ask_user``) wait here; the composer stays free.
        self.questions = questions
        if questions is not None:
            questions.listeners.append(self._on_question)
            questions.late_answer = self._late_answer
        #: Decks and tests in chats (0.3.1 S): a block's change is a part update of its message.
        self.study = study
        if study is not None:
            study.listeners.append(self._on_study)
        #: W-2: agents' web searches wait here for the user before they are sent (chats only).
        self.web = web
        if web is not None:
            web.recover()
            web.listeners.append(self._on_web)
        self._feeds: dict[str, ChatFeed] = {}
        self._list = ListFeed()
        self._runs: dict[str, _Run] = {}
        self._frame_pins = FramePinCache()
        #: Chats between "send accepted" and "run started" (also answer ``ANSWERING``).
        self._reserved: set[str] = set()
        self._manual_followups: set[asyncio.Task[dict[str, Any]]] = set()
        self._closing = False

    @property
    def registry(self) -> EngineRegistry:
        return self._agents()

    # -- plumbing ---------------------------------------------------------------

    def _feed(self, chat_id: str) -> ChatFeed:
        feed = self._feeds.get(chat_id)
        if feed is None:
            feed = self._feeds[chat_id] = ChatFeed()
        return feed

    def state_of(self, chat_id: str) -> ChatState:
        return "answering" if chat_id in self._runs or chat_id in self._reserved else "idle"

    def client_changed(self, chat_id: str, *messages: Message) -> None:
        """Publish the same persisted client-owned transcript to already open desktop windows."""
        for message in messages:
            self._feed(chat_id).emit("message", message.id, message=message)
        self._list.touch(chat_id)

    def _waiting_chats(self) -> set[str]:
        """Chats with a pending permission request or question (one query; a worker thread)."""
        store = self.permissions.store if self.permissions is not None else (
            self.questions.store if self.questions is not None else None)
        waiting = store.waiting_chats() if store is not None else set()
        return waiting | (self.web.store.waiting_chats() if self.web is not None else set())

    def _view(self, chat: Chat, waiting: set[str], messages: tuple[Message, ...] = (),
              cursor: int = 0) -> ChatView:
        return ChatView(chat, self.state_of(chat.id), messages, cursor, chat.id in waiting)

    # -- agents' permission requests and questions (0.3.1 P) ----------------------------

    def _on_part(self, chat_id: str, message_id: str, part: Part) -> None:
        """A new card goes into the streaming answer; a changed one is sent whole (``part_update``)."""
        run = self._runs.get(chat_id)
        if run is not None and run.message.id == message_id and part not in run.message.parts:
            self._add_part(run, part)
        else:
            self._feed(chat_id).emit("part_update", message_id, part=part)
        self._list.touch(chat_id)

    def _on_permission(self, record: PermissionRecord) -> None:
        self._on_part(record.chat_id, record.message_id, PermissionPart(record.id))

    def _on_web(self, record: WebSearchRecord) -> None:
        self._on_part(record.chat_id, record.message_id, WebSearchPart(record.id))

    def _on_question(self, record: QuestionRecord) -> None:
        self._on_part(record.chat_id, record.message_id, QuestionPart(record.id))

    def _on_study(self, block: StudyBlock) -> None:
        self._on_part(block.chat_id, block.message_id, StudyPart(block.id, block.kind, block.title))

    # -- parts that SKAZ tools add to or change in an answer (N6 «Я», P2 «Fix in wiki») ------------

    async def add_part(self, chat_id: str, message_id: str, part: Part) -> None:
        """Add ``part`` to an answer: the streaming one gets it in memory (``part`` event; its final save
        keeps it); an answer that ended meanwhile gets it saved (``message`` event)."""
        async with self._parts.hold(message_id):
            run = self._runs.get(chat_id)
            if run is not None and run.message.id == message_id:
                self._add_part(run, part)
                self._list.touch(chat_id)
                return
            stored = await disk_call(self.repo.message, chat_id, message_id)
            if stored is None:
                return  # the chat or the answer is gone
            message = stored.with_parts([*stored.parts, part])
            await disk_call(self.repo.save_message, message)
        self._feed(chat_id).emit("message", message.id, message=message)
        self._list.touch(chat_id)

    async def update_part(self, chat_id: str, message_id: str, part: Part) -> Message | None:
        """Replace the answer's part with the same identity as ``part`` (``_same_part``) and send the whole
        message again (``message`` event). Returns the message, or ``None`` when it is gone.

        Safe against the final save of an answer that is still streaming: while its run exists the change
        goes into the run's message, and ``_finish`` saves the run's latest message (again if a change
        landed during its own save) before the run is dropped. After that the stored message is changed."""
        async with self._parts.hold(message_id):
            run = self._runs.get(chat_id)
            if run is not None and run.message.id == message_id:
                run.message = run.message.with_parts(_swap_part(run.message.parts, part))
                message = run.message
                visible = self._unpublished_answer(message) if run.finishing else message
            else:
                stored = await disk_call(self.repo.message, chat_id, message_id)
                if stored is None:
                    return None
                message = stored.with_parts(_swap_part(stored.parts, part))
                await disk_call(self.repo.save_message, message)
                visible = message
        self._feed(chat_id).emit("message", visible.id, message=visible)
        self._list.touch(chat_id)
        return message

    async def study_from_deck(self, study: StudyService, page_id: str, mode: Mode,
                              card_ids: Sequence[str] | None,
                              chat_id: str | None = None) -> tuple[str, StudyBlock]:
        """"Study" / "Take the test" on a deck or test page (S12; bug 1, 2026-10-26).

        The block lives beside the chat only: it belongs to SKAZ's own wiki-study thread
        (:data:`WIKI_STUDY_CHAT_ID`, never listed), not to the chat that happens to be open — so it
        never joins that chat's thread. ``chat_id`` is accepted for older callers and ignored.
        Opening it again goes on where it stopped: an unfinished pass (the same page, mode and cards)
        or the test with its answers and result (Retake starts a new attempt). Open answers are
        checked by the agent a new chat would get now — the default agent with its last model and
        effort — fixed for the block when it is made.
        """
        del chat_id
        record = await disk_call(self.kb.page_repo.get, page_id)
        if record is None or record.kind not in ("deck", "test"):
            raise NotFound("This page is not a deck.")
        chat = await self._wiki_study_chat()
        for block in reversed(await disk_call(study.store.blocks_of_chat, chat.id)):
            if block.page_id != page_id or block.origin != "show":
                continue
            if record.kind == "test" or (block.mode == mode and card_ids is None
                                         and block.position < len(block.payload.get("order") or ())):
                return chat.id, block
            break
        engine = await disk_call(self.registry.default)
        last = await disk_call(LastChoice(self.registry.settings).get, engine)
        model, effort = last if last is not None else (None, None)
        try:
            await self._check_model(engine, model, effort)
        except ChatInvalid:
            model, effort = None, None  # a remembered model the agent no longer offers: its own default
        message_id = new_id("msg")
        ref = RunRef(run_id="", chat_id=chat.id, message_id=message_id, engine=engine)
        block = await disk_call(study.show_saved, ref, [page_id], mode, card_ids, notify=False)
        payload = {**block.payload, "agent": {"engine": engine, "model": model, "effort": effort}}
        fixed = await disk_call(study.store.update_block, block.id, payload=payload)
        block = fixed if fixed is not None else block
        now = utc_now()
        message = Message(id=message_id, chat_id=chat.id, seq=0, role="system", state="done", created_at=now,
                          parts=(StudyPart(block.id, block.kind, block.title),), engine=engine)
        (added,) = await disk_call(self.repo.add_messages, [message], {"updated_at": now})
        self._feed(chat.id).emit("message", added.id, message=added)
        return chat.id, block

    async def _wiki_study_chat(self) -> Chat:
        """SKAZ's own thread of the blocks opened from the wiki (made once; never in the chat list)."""
        chat = await disk_call(self.repo.get, WIKI_STUDY_CHAT_ID)
        if chat is not None:
            return chat
        now = utc_now()
        chat = Chat(id=WIKI_STUDY_CHAT_ID, title="Studied from the wiki", title_auto=False, pinned=False,
                    engine=await disk_call(self.registry.default), model=None, effort=None,
                    recording_material_id=None, folder_ids=(), unread=False, last_preview="",
                    created_at=now, updated_at=now)
        with contextlib.suppress(sqlite3.IntegrityError):  # made meanwhile by another request
            await disk_call(self.repo.create, chat)
        made = await disk_call(self.repo.get, WIKI_STUDY_CHAT_ID)
        assert made is not None
        return made

    async def _late_answer(self, chat_id: str, text: str) -> None:
        """An option picked after the agent stopped waiting: a new question in the chat (Q-A2)."""
        await self.send(chat_id, MessageInput(text=text))

    async def post_followup(
        self, chat_id: str, answer: str, ident: str, kind: Kind, text: str,
    ) -> dict[str, Any]:
        self._require_personal_chat(await self._chat(chat_id))
        if not text.strip():
            raise ChatInvalid("Write the follow-up first.")
        store = self.followups
        async with store.locks.hold(chat_id):
            previous = await disk_call(store.get, chat_id, ident)
            if previous is not None:
                if (previous['answer_id'], previous['kind'], previous['text']) != (answer, kind, text):
                    raise ChatConflict("This request already belongs to a different follow-up.",
                                       "FOLLOWUP_CHANGED")
                return previous
            run = self._runs.get(chat_id)
            if not run or run.message.id != answer or run.stopping or run.finishing or self._closing:
                raise ChatConflict("That answer has ended. Your draft was not sent.", "ANSWER_ENDED")
            row = await disk_call(store.add, chat_id, ident, answer, kind, text)
            if kind == 'clarify' and run.bound and not run.stopping and not run.finishing:
                return await self._steer(run, row)
            return row

    async def _steer(self, run: _Run, row: dict[str, Any]) -> dict[str, Any]:
        method = getattr(run.engine, 'steer', None)
        if not callable(method) or run.stopping or run.finishing:
            return row
        chat, ident, text = run.chat_id, row['id'], row['text']
        await disk_call(self.followups.state, chat, ident, 'delivering')
        try:
            accepted = await cast(Callable[[str, str], Awaitable[bool]], method)(run.run_id, text)
        except Exception:
            # The acknowledgement may be lost after dispatch; never retry the input automatically.
            return await disk_call(self.followups.state, chat, ident, 'unknown')
        if not accepted:
            return await disk_call(self.followups.state, chat, ident, 'undelivered')
        msg = Message(id=row['message_id'], chat_id=chat, seq=0, role='user', state='done',
                      created_at=utc_now(), parts=(TextPart(text),), input=MessageInput(text=text),
                      reply_to=run.message.id)
        (msg,) = await disk_call(self.repo.add_messages, [msg], {'updated_at': msg.created_at})
        run.absorbed.append(msg)
        self._feed(chat).emit('message', msg.id, message=msg)
        return await disk_call(self.followups.state, chat, ident, 'delivered')

    async def act_followup(self, chat: str, ident: str, action: str) -> dict[str, Any]:
        self._require_personal_chat(await self._chat(chat))
        async with self.followups.locks.hold(chat):
            row = await disk_call(self.followups.require, chat, ident)
            if action == 'remove' and row['state'] in ('waiting', 'queued', 'undelivered', 'held', 'unknown'):
                return await disk_call(self.followups.state, chat, ident, 'removed')
            if action == 'send' and row['state'] == 'held' and self.state_of(chat) == 'idle':
                self._reserve(chat)
                sending = asyncio.create_task(self._send_held_followup(chat, row))
                self._manual_followups.add(sending)
                try:
                    # Losing the HTTP response does not abandon a turn whose receipt was committed.
                    return await drain_on_cancel(sending)
                finally:
                    self._manual_followups.discard(sending)
            return row

    async def _send_held_followup(self, chat: str, row: dict[str, Any]) -> dict[str, Any]:
        try:
            receipt, prepared = await self._prepare_followup(chat, row)
            if prepared is not None:
                prepared = await self._cancel_admitted_followup(prepared)
        finally:
            self._reserved.discard(chat)
        if prepared is not None:
            self._publish_send(prepared)
        return receipt

    def _holds_queue(self, run: _Run | None) -> bool:
        return self._closing or (run is not None and (run.stopping or run.deleted))

    async def _prepare_followup(
        self, chat: str, row: dict[str, Any], *, after: _Run | None = None,
    ) -> tuple[dict[str, Any], _PreparedSend | None]:
        try:
            await disk_call(self.followups.state, chat, row['id'], 'sending')
            target = await self._chat(chat)
            self._require_personal_chat(target)
            prepared = await self._prepare_send(
                target, MessageInput(text=row['text']), followup=row, after=after,
            )
        except Exception as error:
            if not self._holds_queue(after):
                log.warning("Follow-up admission for chat %s failed: %s", chat, error_note(error))
            # The transaction either saved both messages and its receipt or saved neither.
            return await disk_call(self.followups.hold_uncommitted_send, chat, row['id']), None
        return {**row, 'state': 'sent'}, prepared

    async def _cancel_admitted_followup(
        self, prepared: _PreparedSend, after: _Run | None = None,
    ) -> _PreparedSend:
        if not self._holds_queue(after):
            return prepared
        # Stop/close won while SQLite was committing. Keep the durable question, but do not
        # dispatch its assistant. Stop leaves the remaining draft queue held, not auto-replayed.
        answer = (replace(prepared.answer, state="interrupted", failure=Failure("other", RESTART_REASON))
                  if self._closing else
                  replace(prepared.answer, state="cancelled", failure=Failure("cancelled", STOPPED)))
        await disk_call(self.repo.save_message, answer)
        return replace(prepared, answer=answer)

    async def _answer_question(self, chat: Chat, run: _Run, given: MessageInput) -> tuple[Message, Message]:
        """The user wrote their own message while the agent waits for an answer: it closes the question."""
        if given.selection is not None:  # P2: checked like any question's selection
            given = replace(given, selection=await self._checked_selection(
                await disk_call(self.repo.messages, chat.id), given.selection, chat.id))
        now = utc_now()
        user = Message(id=new_id("msg"), chat_id=chat.id, seq=0, role="user", state="done", created_at=now,
                       parts=(TextPart(given.text),), input=given)
        (user,) = await disk_call(self.repo.add_messages, [user],
                                  {"updated_at": now, "last_preview": preview(user.parts), "unread": False})
        self._feed(chat.id).emit("message", user.id, message=user)
        # N6: the agent gets this message inside its running turn (the question's answer), so its live
        # session holds it: recorded with the answer — the next question must not reseed over it.
        if self._runs.get(chat.id) is run:
            run.absorbed.append(user)
        assert self.questions is not None
        await self.questions.supersede(chat.id, given.text)
        return user, run.message

    def _reserve(self, chat_id: str) -> None:
        if self._closing:
            raise ChatConflict("SKAZ is closing. Ask again after it starts.", "CLOSING")
        if self.state_of(chat_id) == "answering":
            raise ChatConflict(ANSWERING, "ANSWERING")
        self._reserved.add(chat_id)

    async def _chat(self, chat_id: str) -> Chat:
        chat = await disk_call(self.repo.get, chat_id)
        if chat is None:
            raise NotFound("Chat not found.")
        return chat

    async def _message(self, chat_id: str, message_id: str) -> Message:
        run = self._runs.get(chat_id)
        if run is not None and run.message.id == message_id:
            return run.message
        message = await disk_call(self.repo.message, chat_id, message_id)
        if message is None:
            raise NotFound("Message not found.")
        return message

    @staticmethod
    def _require_personal_chat(chat: Chat) -> None:
        if chat.client_managed:
            raise ChatConflict("Continue this chat from its MCP client, or start a separate personal chat.",
                               "CLIENT_MANAGED_CHAT")

    def chat_registry(self, chat: Chat) -> EngineRegistry:
        if chat.profile_mode == "personal":
            self._require_personal_chat(chat)
            return self.registry.for_personal_chat(chat.engine)
        return self.registry

    async def personal_status(self, chat_id: str, *, refresh: bool = False) -> AgentView:
        chat = await self._chat(chat_id)
        self._require_personal_chat(chat)
        if chat.profile_mode != "personal":
            raise ChatConflict("Connect the personal profile to this chat first.", "PROFILE_NOT_CONNECTED")
        view = await self.chat_registry(chat).view(chat.engine, refresh=refresh)
        current = await self._chat(chat_id)
        if current.profile_mode != "personal" or current.engine != chat.engine or current.client_managed:
            raise ChatConflict("This chat's connection changed.", "CHAT_TARGET_CHANGED")
        return view

    async def _admit_engine(self, chat: Chat) -> AgentEngine:
        current = await self._chat(chat.id)
        if (current.engine, current.model, current.effort, current.profile_mode) != (
            chat.engine, chat.model, chat.effort, chat.profile_mode,
        ):
            raise ChatConflict("The connection changed. Review it and send again.", "CHAT_TARGET_CHANGED")
        if current.engine not in ENGINE_IDS and not private_history(current):
            raise EngineUnavailable(current.engine, 'Local ACP commands are only for owner chats.', 'check')
        return await self.chat_registry(current).require_known(current.engine)

    async def set_profile(self, chat_id: str, expected: EngineId, mode: ProfileMode) -> ChatView:
        self._reserve(chat_id)
        try:
            chat = await self._chat(chat_id)
            self._require_personal_chat(chat)
            if chat.engine != expected:
                raise ChatConflict("The selected agent changed. Choose the connection again.",
                                   "CHAT_TARGET_CHANGED")
            if mode == "personal":
                self.registry.personal_engine(expected)  # discovery alone must not start a profile
            if not await disk_call(self.repo.set_profile, chat, mode == "personal"):
                raise ChatConflict("The chat changed before connecting.", "CHAT_TARGET_CHANGED")
        finally:
            self._reserved.discard(chat_id)
        self._list.touch(chat_id)
        self._kick_deletions()
        return await self.summary(chat_id)

    def _live(self, messages: Iterable[Message]) -> tuple[Message, ...]:
        """Stored messages with the answer that is streaming right now shown as it is in memory."""
        live = {run.message.id: run.message for run in self._runs.values()}
        return tuple(live.get(message.id, message) for message in messages)

    @staticmethod
    def _unpublished_answer(message: Message) -> Message:
        return replace(message, state="streaming", failure=None, work_duration_ms=None)

    def _live_snapshot(self, chat: str, stored: Iterable[Message]) -> tuple[Message, ...]:
        messages = self._live(stored)
        run = self._runs.get(chat)
        if run is None or not run.finishing:
            return messages
        # A reopening renderer derives activity from the messages. Keep Stop addressed to the
        # owning run until its successor is published, even if the successor's write just committed.
        unpublished = {ident for m in messages if m.id != run.message.id and m.state == 'streaming'
                       for ident in (m.id, m.reply_to)}
        return tuple(self._unpublished_answer(m) if m.id == run.message.id else m
                     for m in messages if m.id not in unpublished)

    def _wiki_language(self) -> str | None:
        settings = read_settings(self.kb.settings)
        return settings.language if settings.language_chosen else None

    # -- reading ----------------------------------------------------------------

    async def list_chats(self, *, query: str | None = None, filter: ListFilter = "all",
                   folder_id: str | None = None, limit: int | None = None, paged: bool = False,
                   after_key: str | None = None, after_id: str | None = None) -> list[ChatView]:
        def load() -> list[Chat]:
            return self.repo.list_all(pinned_only=filter == "pinned", recording_only=filter == "recording",
                                      folder_id=folder_id, query=query, limit=limit, paged=paged,
                                      after_key=after_key, after_id=after_id)

        chats, waiting = await disk_call(lambda: (load(), self._waiting_chats()))
        return [self._view(chat, waiting) for chat in chats]

    async def get(self, chat_id: str) -> ChatView:
        chat = await self._chat(chat_id)
        while True:
            previous = self._runs.get(chat_id)
            messages, waiting = await disk_call(lambda: (self.repo.messages(chat_id), self._waiting_chats()))
            current = self._runs.get(chat_id)
            if current is None or current is previous or any(m.id == current.message.id for m in messages):
                live = self._live_snapshot(chat_id, messages)
                return self._view(chat, waiting, live, self._feed(chat_id).cursor)
            # The next run was published after the worker read its snapshot. Read with the new owner.

    async def summary(self, chat_id: str) -> ChatView:
        chat = await self._chat(chat_id)
        return self._view(chat, await disk_call(self._waiting_chats))

    async def events(self, chat_id: str, after: int, wait: float) -> tuple[list[ChatEvent], int]:
        await self._chat(chat_id)
        feed = self._feed(chat_id)
        await feed.wait(after, wait)
        events = feed.after(after)
        if events is not None:
            return events, feed.cursor
        # A cursor this feed can't serve: a snapshot of every message instead.
        cursor = feed.cursor
        chat = await disk_call(self.repo.get, chat_id)
        if chat is None:
            raise NotFound("Chat not found.")
        messages = self._live_snapshot(chat_id, await disk_call(self.repo.messages, chat_id))
        snapshot = [ChatEvent(cursor, "title", None, text=chat.title)]
        snapshot += [ChatEvent(cursor, "message", message.id, message=message) for message in messages]
        return snapshot, cursor

    async def list_events(
        self, after: int, wait: float, *, limit: int | None = None,
    ) -> tuple[list[ChatView], int]:
        await self._list.wait(after, wait)
        changed = self._list.after(after)
        cursor = self._list.cursor
        if changed is None or (limit is not None and len(changed) > limit):
            return await self.list_chats(limit=limit), cursor
        chats, waiting = await disk_call(lambda: (self.repo.list_all(ids=changed), self._waiting_chats()))
        return [self._view(chat, waiting) for chat in chats], cursor

    # -- creating and changing --------------------------------------------------

    async def create(self, *, title: str | None = None, engine: EngineId | None = None,
                     model: str | None = None, effort: str | None = None,
                     recording_material_id: str | None = None,
                     profile_mode: ProfileMode = "skaz",
                     initial_search_rules: ChatRules | None = None) -> ChatView:
        if profile_mode == "personal" and engine is None:
            raise ChatInvalid("Select the installed agent whose profile you want to connect.")
        chosen: EngineId = engine if engine is not None else await disk_call(self.registry.chat_default)
        self.registry.engine(chosen)
        if profile_mode == "personal":
            self.registry.personal_engine(chosen)
        if engine is None and model is None and effort is None:
            # Bug 5: a chat SKAZ makes itself (a recording's chat) starts from the agent's last choice,
            # as New chat does — its model and effort show in the field and can be changed. A remembered
            # model the agent no longer offers leaves the chat on the agent's own default.
            last = await disk_call(LastChoice(self.registry.settings).get, chosen)
            if last is not None:
                try:
                    await self._check_model(chosen, *last)
                    model, effort = last
                except ChatInvalid:
                    pass
        await self._check_model(chosen, model, effort, profile_mode)
        folder_ids: tuple[str, ...] = ()
        title_auto = True
        name = (title or "").strip()
        if recording_material_id is not None:
            record = await disk_call(self.kb.material_repo.get, recording_material_id)
            if record is None:
                raise NotFound("Material not found.")
            if record.kind != "recording":
                raise ChatInvalid("This material is not a recording.")
            folder_ids = (record.folder_id,)
            name = name or record.title
        if name:
            title_auto = False
        now = utc_now()
        chat = Chat(id=new_id("chat"), title=name or DEFAULT_TITLE, title_auto=title_auto, pinned=False,
                    engine=chosen, model=model, effort=effort, recording_material_id=recording_material_id,
                    folder_ids=folder_ids, unread=False, last_preview="", created_at=now, updated_at=now,
                    profile_mode=profile_mode)
        await disk_call(self.repo.create, chat, search_rules=initial_search_rules)
        # An explicit choice; "as set in the agent" in New chat is remembered when it is picked.
        if model is not None and profile_mode == "skaz":
            await disk_call(LastChoice(self.registry.settings).remember, chosen, model, effort)
        self._list.touch(chat.id)
        return ChatView(chat, "idle", (), self._feed(chat.id).cursor)

    async def _check_model(self, engine: EngineId, model: str | None, effort: str | None,
                           profile_mode: ProfileMode = "skaz") -> None:
        """Refuse a model/effort the agent doesn't offer — never skip the check, never pick another one.

        ``model=None`` is the agent's default model: the one chosen in the agent
        itself, else the first it lists (what the composer shows). When the
        agent's models can't be read now, the request fails with the agent's
        reason and a fixing action (``AGENT_UNAVAILABLE``) instead of passing.
        """
        if model is None and effort is None:
            return
        name = self.registry.name(engine)
        try:
            registry = (
                self.registry.for_personal_chat(engine) if profile_mode == "personal" else self.registry
            )
            view = await registry.known_view(engine)
        except Exception as error:
            log.warning("Checking the models of %s failed (%s)", engine, type(error).__name__)
            raise EngineUnavailable(engine, f"SKAZ couldn't check {name}'s models. Try again.",
                                    "check") from error
        if not view.models:
            reason = view.status.reason if view.state != "ready" and view.status.reason else (
                f"{name} didn't list its models, so SKAZ can't check this choice. Check {name} again.")
            raise EngineUnavailable(engine, reason, view.action or "check")
        ids = [option.id for option in view.models]
        if model is not None and model not in ids:
            raise ChatInvalid(f"{name} has no model “{model}”. Choose one of its models.")
        chosen = model or (view.current_model if view.current_model in ids else ids[0])
        option = next(option for option in view.models if option.id == chosen)
        if effort is not None and effort not in option.efforts:
            if not option.efforts:
                raise ChatInvalid(f"{option.label} of {name} has no effort levels. Leave the effort unset.")
            raise ChatInvalid(f"{option.label} of {name} has no “{effort}” effort level.")

    async def remember_choice(self, engine: EngineId, model: str | None, effort: str | None) -> None:
        """A choice made in the New chat field, before the chat exists: checked like a chat's."""
        await self.registry.require(engine)
        await self._check_model(engine, model, effort)
        await disk_call(LastChoice(self.registry.settings).remember, engine, model, effort)

    async def patch(self, chat_id: str, changes: Mapping[str, Any]) -> ChatView:
        chat = await self._chat(chat_id)
        if changes.keys() & {"engine", "model", "effort"}:
            self._require_personal_chat(chat)
        updates: dict[str, Any] = {}
        notes: list[str] = []
        if "title" in changes:
            title = str(changes["title"] or "").strip()
            if not title:
                raise ChatInvalid("A chat needs a name.")
            updates.update(title=title, title_auto=False)
        if "pinned" in changes:
            updates["pinned"] = bool(changes["pinned"])
        engine: EngineId = changes.get("engine") or chat.engine
        engine_changed = engine != chat.engine
        profile_mode: ProfileMode = "skaz" if engine_changed else chat.profile_mode
        if engine_changed and chat.profile_mode == "personal" and self.state_of(chat_id) == "answering":
            raise ChatConflict(ANSWERING, "ANSWERING")
        model = changes.get("model", None if engine_changed else chat.model)
        effort = changes.get("effort", None if engine_changed else chat.effort)
        if engine_changed:
            await self.registry.require(engine)  # 409 with the agent's own reason; nothing is switched
        if engine_changed or model != chat.model or effort != chat.effort:
            await self._check_model(engine, model, effort, profile_mode)
            updates.update(engine=engine, model=model, effort=effort)
            note = await self._switch_note(chat, engine, model)
            if note is not None:
                notes.append(note)
            if profile_mode == "skaz":
                await disk_call(LastChoice(self.registry.settings).remember, engine, model, effort)
        if not updates:
            return await self.summary(chat_id)
        now = utc_now()
        system = [Message(id=new_id("msg"), chat_id=chat_id, seq=0, role="system", state="done",
                          created_at=now, parts=(TextPart(note),), engine=engine, model=model, effort=effort)
                  for note in notes]
        if engine_changed and (run := self._runs.get(chat_id)) is not None:
            run.history_library = None
        if system:
            updates["updated_at"] = now
            added = await disk_call(self.repo.add_messages, system, updates)
        else:
            await disk_call(self.repo.update, chat_id, **updates)
            added = []
        feed = self._feed(chat_id)
        for message in added:
            feed.emit("message", message.id, message=message)
        if "title" in updates:
            feed.emit("title", None, text=updates["title"])
        if engine_changed and await disk_call(self.sessions.drop, chat_id):
            self._kick_deletions()  # the old agent's session goes; the new agent starts seeded
        self._list.touch(chat_id)
        return await self.summary(chat_id)

    async def _switch_note(self, chat: Chat, engine: EngineId, model: str | None) -> str | None:
        """The record of a change of agent or model; an effort change alone leaves none (2026-10-21)."""
        if engine == chat.engine and model == chat.model:
            return None
        label = await self._model_label(engine, model)
        if engine != chat.engine:
            return f"Switched to {self.registry.name(engine)}" + (f" · {label}" if label else "")
        return f"Model changed to {label or 'the default model'}"

    async def _model_label(self, engine: EngineId, model: str | None) -> str | None:
        if model is None:
            return None
        with contextlib.suppress(Exception):
            view = await self.registry.known_view(engine)
            for option in view.models:
                if option.id == model:
                    return option.label
        return model

    async def delete(self, chat_id: str, *, keep_experience: bool = True) -> None:
        await self._chat(chat_id)
        run = self._runs.get(chat_id)
        if run is not None:
            run.deleted = True
            await self._stop_run(run)
        graph = graph_store(self.kb)
        if graph is not None:
            sources = frozenset(message.id for message in await disk_call(self.repo.messages, chat_id))
            change = SourceChange(scope=chat_id, sources=sources, keep_experience=keep_experience)
            deleted = await disk_call(graph.change_source, change, partial(self.repo.delete, chat_id))
        else:
            deleted = await disk_call(self.repo.delete, chat_id)
        if not deleted:
            raise NotFound("Chat not found.")
        if graph is not None:
            await self.drop_graph_sessions()
        self._frame_pins.drop_chat(chat_id)
        self._feeds.pop(chat_id, None)
        self._list.touch(chat_id)
        self._kick_deletions()

    async def mark_read(self, chat_id: str) -> None:
        chat = await self._chat(chat_id)
        if chat.unread:
            await disk_call(self.repo.update, chat_id, unread=False)
            self._list.touch(chat_id)

    # -- asking ---------------------------------------------------------------------

    def _sources(self) -> SourceService:
        if callable(self._sources_provider):
            return self._sources_provider()
        if self._sources_provider is not None:
            return self._sources_provider
        return SourceService(self.kb)

    def _retain_answer_frames(self, run: _Run) -> None:
        with self.kb.writing():
            if run.deleted or self.kb.library_root != run.visual_library:
                return
            sources = self._sources()
            scope = scope_of(SearchRulesStore(self.kb.db, self.kb.settings).chat(run.chat_id))
            for visual in run.cited_frames.values():
                material_id = visual.locator.material_id
                if scope is not None and not scope.allows(material_id):
                    continue
                try:
                    frame = require_retainable_frame(sources, visual)
                    sources.retain_video_frames(
                        material_id, [frame], cited_sha256s=[visual.sha256], citation_refs=[run.run_id],
                    )
                except VisualSourceUnsupported:
                    continue  # the answer may cite a visible frame whose source forbids retention
                except (KnowledgeError, OSError) as error:
                    log.error("Retaining a cited frame of answer %s failed: %s",
                              run.run_id, error_note(error))

    async def answer_frames(self, chat_id: str) -> list[AnswerFrame]:
        await self._chat(chat_id)
        choices = self._frame_pins.for_chat(chat_id, self.kb.library_root)
        if not choices:
            return []
        return await disk_call(self._available_frames, chat_id, choices)

    def _available_frames(self, chat_id: str, choices: Sequence[FrameChoice]) -> list[AnswerFrame]:
        with self.kb.writing():
            result: list[AnswerFrame] = []
            scope = scope_of(SearchRulesStore(self.kb.db, self.kb.settings).chat(chat_id))
            for choice in choices:
                try:
                    self._checked_pin_frame(chat_id, choice, scope)
                except (KnowledgeError, OSError):
                    continue
                result.append(choice.view())
            return result

    def _checked_pin_frame(self, chat_id: str, choice: FrameChoice, scope: SourceScope | None) -> None:
        message = self.repo.message(chat_id, choice.message_id)
        if (choice.library_root != self.kb.library_root or message is None
                or message.role != "assistant" or message.state != "done"):
            raise ChatConflict("This answer no longer has that frame available.", "FRAME_UNAVAILABLE")
        if scope is not None and not scope.allows(choice.visual.locator.material_id):
            raise ChatConflict("This chat no longer has access to the frame’s material.", "FRAME_UNAVAILABLE")
        try:
            require_retainable_frame(self._sources(), choice.visual)
        except (KnowledgeError, OSError) as error:
            raise ChatConflict(
                "The source no longer permits pinning this frame.", "FRAME_UNAVAILABLE",
            ) from error

    async def pin_answer_frame(self, chat_id: str, message_id: str, frame_id: str) -> AnswerFrame:
        await self._chat(chat_id)
        choice = next((item for item in self._frame_pins.for_chat(chat_id, self.kb.library_root)
                       if item.message_id == message_id and item.visual.visual_id == frame_id), None)
        if choice is None:
            raise ChatConflict("This frame is no longer available to pin.", "FRAME_EXPIRED")
        await disk_call(self._pin_frame, chat_id, choice)
        choice.pinned = True
        return choice.view()

    def _pin_frame(self, chat_id: str, choice: FrameChoice) -> None:
        with self.kb.writing():
            scope = scope_of(SearchRulesStore(self.kb.db, self.kb.settings).chat(chat_id))
            self._checked_pin_frame(chat_id, choice, scope)
            frame = choice.visual.linked_frame
            assert frame is not None
            try:
                self._sources().pin_video_frame(choice.visual.locator.material_id, frame)
            except VisualSourceUnsupported as error:
                raise ChatConflict(error.message, "FRAME_UNAVAILABLE") from error
            except OSError as error:
                raise ChatConflict(
                    "SKAZ couldn’t save this frame. Try again.", "FRAME_WRITE_FAILED",
                ) from error

    async def _authorize_visuals(
        self,
        chat: Chat,
        given: MessageInput,
    ) -> tuple[tuple[AuthorizedVisualPayload, ...], bool]:
        return await authorize_visual_turn(
            kb=self.kb,
            sources=self._sources(),
            registry=self.chat_registry(chat),
            engine_id=chat.engine,
            model_id=chat.model,
            given=given,
            scope=await self._visual_scope(chat.id),
        )

    async def _visual_scope(self, chat_id: str) -> SourceScope | None:
        return await disk_call(
            lambda: scope_of(SearchRulesStore(self.kb.db, self.kb.settings).chat(chat_id)),
        )

    async def visual_preflight(
        self,
        *,
        chat_id: str | None = None,
        engine: EngineId | None = None,
        model: str | None = None,
        given: MessageInput,
    ) -> VisualPreflightOutcome:
        scope = None
        registry = self.registry
        target_engine: EngineId
        target_model: str | None = model
        if chat_id is not None:
            chat = await self._chat(chat_id)
            target_engine = engine if engine is not None else chat.engine
            if target_engine == chat.engine:
                registry = self.chat_registry(chat)
            if target_model is None and engine is None:
                target_model = chat.model
            scope = await self._visual_scope(chat.id)
        else:
            target_engine = engine if engine is not None else await disk_call(self.registry.chat_default)
        await registry.require_known(target_engine)
        return await preflight_visual_turn(
            kb=self.kb,
            sources=self._sources(),
            registry=registry,
            engine_id=target_engine,
            model_id=target_model,
            given=given,
            scope=scope,
        )

    async def send(
        self,
        chat_id: str,
        given: MessageInput,
        *,
        expected_target: tuple[EngineId, str | None, str | None] | None = None,
        expected_profile: ProfileMode | None = None,
    ) -> tuple[Message, Message]:
        has_text = bool(given.text.strip())
        if not has_text and not given.attachments:
            raise ChatInvalid("Write a message or attach a material.")
        chat = await self._chat(chat_id)
        self._require_personal_chat(chat)
        if ((expected_target is not None and (chat.engine, chat.model, chat.effort) != expected_target)
                or (expected_profile is not None and chat.profile_mode != expected_profile)):
            raise ChatConflict(
                "The agent selection changed. Review it and send again.", "CHAT_TARGET_CHANGED",
            )
        run = self._runs.get(chat_id)
        if (run is not None and not run.finishing and not run.stopping and self.questions is not None
                and await disk_call(self.questions.waiting_in, chat_id)):
            plan = await disk_call(
                derive_visual_intent, self.kb, self._sources(), given, await self._visual_scope(chat_id),
            )
            if plan.requires_visual or given.text_only:
                raise ChatConflict(
                    "Finish the agent’s question before sending visual sources.", "WAITING_FOR_QUESTION",
                )
            if not has_text:
                raise ChatInvalid("Write a reply to the agent’s question.")
            if self._runs.get(chat_id) is not run or run.finishing or run.stopping:
                raise ChatConflict(ANSWERING, "ANSWERING")
            return await self._answer_question(chat, run, given)
        self._reserve(chat_id)
        try:
            prepared = await self._prepare_send(chat, given)
        finally:
            self._reserved.discard(chat_id)
        self._publish_send(prepared)
        return prepared.user, prepared.answer

    async def _prepare_send(
        self, chat: Chat, given: MessageInput, *, followup: dict[str, Any] | None = None,
        after: _Run | None = None,
    ) -> _PreparedSend:
        chat_id = chat.id
        graph = graph_store(self.kb)
        epoch = None
        if graph is not None:
            with contextlib.suppress(GraphUnavailable):
                epoch = await disk_call(graph.source_epoch, "chat")
        engine = await self._admit_engine(chat)
        prior = await disk_call(self.repo.messages, chat_id)
        if given.selection is not None:  # P2: only ids that exist in the stored answer
            checked = await self._checked_selection(prior, given.selection, chat_id)
            given = replace(given, selection=checked)
        visuals, text_only_mode = await self._authorize_visuals(chat, given)
        if not given.text.strip() and await disk_call(
            lambda: any(self.kb.material_repo.get(material_id) is None for material_id in given.attachments),
        ):
            raise ChatInvalid("An attached material is no longer in the library.")
        now = utc_now()
        user_id = followup['message_id'] if followup is not None else new_id("msg")
        user = Message(id=user_id, chat_id=chat_id, seq=0, role="user", state="done", created_at=now,
                       parts=(TextPart(given.text),), input=given)
        answer = self._new_answer(chat, user.id, now, text_only=text_only_mode)
        updates: dict[str, Any] = {"updated_at": now, "last_preview": preview(user.parts), "unread": False}
        title = None
        if chat.title_auto and not any(m.role == "user" for m in prior):
            title = auto_title(given.text)
            updates["title"] = title
        folders = await disk_call(self._input_folders, given)
        merged = tuple(dict.fromkeys((*chat.folder_ids, *folders)))
        if merged != chat.folder_ids:
            updates["folder_ids"] = merged
        if followup is None:
            user, answer = await disk_call(self.repo.add_messages, [user, answer], updates)
        else:
            if self._holds_queue(after):
                raise ChatConflict("This follow-up was not sent.", "ANSWER_ENDED")
            try:
                user, answer = await disk_call(self.repo.add_messages, [user, answer], updates,
                                               sent_followup=followup['id'])
            except Exception:
                # If the write committed but its acknowledgement was lost, adopt the saved pair, not a replay.
                saved_user = await disk_call(self.repo.message, chat_id, user.id)
                saved_answer = await disk_call(self.repo.message, chat_id, answer.id) if saved_user else None
                if saved_user is None or saved_answer is None:
                    raise
                user, answer = saved_user, saved_answer
        return _PreparedSend(chat, engine, user, answer, prior, visuals, epoch, title)

    def _publish_send(self, prepared: _PreparedSend) -> None:
        chat, user, answer = prepared.chat, prepared.user, prepared.answer
        feed = self._feed(chat.id)
        feed.emit("message", user.id, message=user)
        feed.emit("message", answer.id, message=answer)
        if prepared.title is not None:
            feed.emit("title", None, text=prepared.title)
        if answer.state == "streaming":
            self._start(chat, prepared.engine, answer, user, prepared.prior, visuals=prepared.visuals,
                        fresh_user=True, observe_epoch=prepared.epoch)
        else:
            self._list.touch(chat.id)

    async def regenerate(self, chat_id: str, message_id: str) -> tuple[Message, Message]:
        return await self._ask_again(chat_id, message_id, resume=False)

    async def resume(self, chat_id: str, message_id: str) -> tuple[Message, Message]:
        return await self._ask_again(chat_id, message_id, resume=True)

    async def _ask_again(self, chat_id: str, message_id: str, *, resume: bool) -> tuple[Message, Message]:
        chat = await self._chat(chat_id)
        self._require_personal_chat(chat)
        self._reserve(chat_id)
        try:
            target = await self._message(chat_id, message_id)
            if target.role != "assistant":
                raise ChatInvalid("Only an answer can be asked again.")
            if resume and target.state not in ("interrupted", "failed"):
                raise ChatConflict("Only an interrupted answer can be resumed.", "NOT_INTERRUPTED")
            if target.state not in FINISHED:
                raise ChatConflict(ANSWERING, "ANSWERING")
            question = await disk_call(self.repo.message, chat_id, target.reply_to or "")
            if question is None or question.input is None:
                raise ChatConflict("The question of this answer is no longer in the chat.", "NO_QUESTION")
            engine = await self._admit_engine(chat)
            messages = await disk_call(self.repo.messages, chat_id)
            prior = [message for message in messages if message.seq < question.seq]
            visuals, text_only_mode = await self._authorize_visuals(chat, question.input)
            now = utc_now()
            fresh = self._new_answer(chat, question.id, now, text_only=text_only_mode)
            chat_update = {"updated_at": now, "unread": False}
            if resume:  # the interrupted answer gives its place to the new one (2026-10-21)
                answer = await disk_call(self.repo.replace_answer, target, fresh, chat_update)
            else:
                (answer,) = await disk_call(self.repo.add_messages, [fresh], chat_update)
        except BaseException:
            self._reserved.discard(chat_id)
            raise
        if resume:
            self._feed(chat_id).emit("removed", target.id)
        self._feed(chat_id).emit("message", answer.id, message=answer)
        self._start(chat, engine, answer, question, prior, visuals=visuals)
        return question, answer

    async def edit(self, chat_id: str, message_id: str, given: MessageInput) -> tuple[Message, Message]:
        """Your question, changed in place (2026-10-21): every later message of the chat goes (answers,
        records, later questions) and it is answered again by the chat's current agent and model.
        Saved wiki pages stay. The question keeps what was open when it was first asked."""
        chat = await self._chat(chat_id)
        self._require_personal_chat(chat)
        self._reserve(chat_id)
        try:
            target = await self._message(chat_id, message_id)
            if target.role != "user":
                raise ChatInvalid("Only your own question can be edited.")
            engine = await self._admit_engine(chat)
            messages = await disk_call(self.repo.messages, chat_id)
            prior = [message for message in messages if message.seq < target.seq]
            context = target.input.context if target.input is not None else given.context
            # The question keeps its selection too (P2): the edit changes the words.
            kept = target.input.selection if target.input is not None else None
            edited_input = replace(given, context=context, selection=kept)
            visuals, text_only_mode = await self._authorize_visuals(chat, edited_input)
            question = replace(target, parts=(TextPart(given.text),), input=edited_input)
            now = utc_now()
            updates: dict[str, Any] = {"updated_at": now, "last_preview": preview(question.parts),
                                       "unread": False}
            folders = await disk_call(self._input_folders, given)
            merged = tuple(dict.fromkeys((*chat.folder_ids, *folders)))
            if merged != chat.folder_ids:
                updates["folder_ids"] = merged
            replacement = self._new_answer(chat, question.id, now, text_only=text_only_mode)
            rewrite = partial(self.repo.rewrite_from, question, replacement, updates)
            graph = graph_store(self.kb)
            if graph is None:
                removed, answer = await disk_call(rewrite)
            else:
                sources = frozenset(message.id for message in messages if message.seq >= target.seq)
                change = SourceChange(sources=sources)
                removed, answer = await disk_call(graph.change_source, change, rewrite)
                await self.drop_graph_sessions()
        except BaseException:
            self._reserved.discard(chat_id)
            raise
        feed = self._feed(chat_id)
        for gone in removed:
            feed.emit("removed", gone)
        feed.emit("message", question.id, message=question)
        feed.emit("message", answer.id, message=answer)
        self._start(chat, engine, answer, question, prior, visuals=visuals)
        return question, answer

    @staticmethod
    def _new_answer(chat: Chat, question_id: str, now: str, *, text_only: bool = False) -> Message:
        parts: tuple[Part, ...] = (TextOnlyPart(),) if text_only else ()
        return Message(id=new_id("msg"), chat_id=chat.id, seq=0, role="assistant", state="streaming",
                       created_at=now, parts=parts, engine=chat.engine, model=chat.model,
                       effort=chat.effort, reply_to=question_id)

    async def _checked_selection(self, prior: Sequence[Message], selection: Selection,
                                 chat_id: str) -> Selection:
        """P2's items of an earlier answer, or P3-c's test question (checked against the study block).

        ``chat_id``: the asking chat — another chat's unsaved test is refused (Q1 p3 L9)."""
        if selection.kind == "study":
            from ..study.ask import check_study_selection  # the study package imports chats (C-17)

            if self.study is None:
                raise SelectionInvalid("Tests aren't available here.")
            return await disk_call(check_study_selection, self.study, selection, chat_id=chat_id)
        return check_selection(prior, selection)

    def _input_folders(self, given: MessageInput) -> list[str]:
        folders: list[str] = []
        if given.selection is not None and given.selection.kind == "study" and self.study is not None:
            from ..study.ask import study_folders

            folders += study_folders(self.study, given.selection.block_id)  # P3-c: a wiki test's folder
        material_ids = [ref.id for ref in given.mentions if ref.type == "material"] + list(given.attachments)
        material_ids += [quote.id for quote in given.quotes if quote.source == "material"]
        for material_id in material_ids:
            record = self.kb.material_repo.get(material_id)
            if record is not None:
                folders.append(record.folder_id)
        page_ids = [ref.id for ref in given.mentions if ref.type == "page"]
        page_ids += [quote.id for quote in given.quotes if quote.source == "page"]
        for page_id in page_ids:
            page = self.kb.page_repo.get(page_id)
            if page is not None:
                folders.extend(page.folders)
        return folders

    def _start(self, chat: Chat, engine: AgentEngine, answer: Message, question: Message,
               prior: Sequence[Message], *, visuals: tuple[AuthorizedVisualPayload, ...] = (),
               fresh_user: bool = False, observe_epoch: str | None = None) -> None:
        now = time.monotonic()
        has_linked_frames = any(item.linked_frame is not None for item in visuals)
        run = _Run(
            chat.id, answer.id, engine, answer, saved_at=now, started_at=now, visuals=visuals,
            profile_mode=chat.profile_mode,
            fresh_user=fresh_user, observe_epoch=observe_epoch,
            visual_library=self.kb.library_root if has_linked_frames else None,
            history_library=self.kb.material_access_stamp() if private_history(chat) else None,
        )
        self._runs[chat.id] = run
        self._reserved.discard(chat.id)
        run.task = asyncio.create_task(self._drive(run, chat, question, list(prior)),
                                       name=f"kb-chat-{chat.id}")
        self._list.touch(chat.id)

    # -- one answer -------------------------------------------------------------------

    def _tools_for(self, chat: Chat, *, skaz_web: bool = False) -> tuple[ToolSpec, ...]:
        """The turn's SKAZ tools: ``skaz_ask_user`` only where the agent's own question tool can't work;
        ``skaz_web_search`` (W-3b) only where the agent's own search isn't held (and SKAZ holds searches),
        or where the user's hard search rules keep the agent's own search off (``skaz_web``, Q1 H-2)."""
        # N6 «Я»: ``skaz_me_edit`` / ``skaz_me_skill`` (registered by the runtime, ``me.tools.attach``) are in
        # every chat turn's tools (a live session's tools never change); a switched-off «Я» is refused when
        # called. Never outside chats.
        dropped: set[str] = set()
        if chat.engine in NATIVE_QUESTIONS:
            dropped.add(ASK_TOOL)
        if self.web is None or (chat.engine in NATIVE_WEB and not skaz_web):
            dropped.add(WEB_TOOL)
        if not private_history(chat):
            dropped.add(HISTORY_TOOL)
        return tuple(spec for spec in self.tools.specs() if spec.name not in dropped)

    def _graph_projection(self, graph: MeGraphStore, question: Message, given: MessageInput,
                          prior: Sequence[Message], fresh_user: bool) -> Projection:
        practice_scope = None
        chat_id = question.chat_id
        picked = given.selection
        # Quoted or attached material is not evidence of an intent or a declaration.
        text = given.text if not (given.quotes or given.attachments) else ""
        block_id = picked.block_id if picked is not None and picked.kind == "study" else None
        if block_id is None and review_requested(text):
            block_id = given.context.study_id
        if block_id is not None and self.study is not None:
            with contextlib.suppress(KnowledgeError):
                block = self.study.get(block_id)
                if (block.chat_id == chat_id and block.kind == "deck"
                        and block.mode in {"due", "hard", "quick10", "all"}):
                    practice_scope = block.id
        state = graph.open()
        task = task_for(text, practice_scope is not None)
        if task == "unknown" and is_branching(question, prior):
            task = "branching"
        clean = own_input(given) and given.selection is None
        recall = (original(state.replies, question, prior)
                  if clean and state.controls.learning_epoch("chat") else None)
        return self._me_reader.read(
            state, TurnContext(chat_id, text, task, practice_scope is not None, practice_scope,
                               saved_original=recall, experience_allowed=clean),
            graph.admitted, opportunity=fresh_user,
        )

    def graph_edit_source(self, run_id: str) -> tuple[Message, str, str] | None:
        for run in self._runs.values():
            if (run.run_id == run_id and run.fresh_user and not run.stopping
                    and run.question is not None and run.graph_epoch is not None):
                return run.question, run.message.id, run.graph_epoch
        return None

    def mark_me_search(self, run_id: str) -> tuple[str, str] | None:
        for run in self._runs.values():
            if (run.run_id == run_id and not run.stopping and run.graph_epoch and run.question
                    and run.question.input and own_input(run.question.input)
                    and not run.question.input.selection):
                run.graph_sensitive = True
                # A tool can search a different situation than the automatic projection. Its
                # evidence belongs to this turn, so the live session must reseed on next use.
                if run.context is not None:
                    run.context = replace(run.context, graph_stamp=f"search:{run.run_id}")
                return run.chat_id, run.graph_epoch
        return None

    async def _drive(self, run: _Run, chat: Chat, question: Message, prior: list[Message]) -> None:
        reader = MaterialReader(self.kb, self._text_layer())
        resolver = Resolver(self.kb, reader)
        builder = ContextBuilder(self.kb, reader, self.study)
        parser = StreamParser()
        stream: AsyncIterator[AgentEvent] | None = None
        terminal: Completed | Failed | None = None
        work_ended_at: float | None = None
        run.question = question
        try:
            assert question.input is not None
            if self.review_shared_tools is not None:
                ref = self.run_ref(run.run_id)
                if ref is not None:
                    review = await self.review_shared_tools(ref, question.input)
                    if review is not None:
                        reply, remaining = review
                        self._add_part(run, TextPart(reply + "\n\n" if remaining else reply))
                        if not remaining:
                            terminal = Completed(run.run_id)
                            work_ended_at = time.monotonic()
                            return
                        # The stored user message keeps all its files. Only unresolved materials
                        # need to be sent to the engine, and may be used by this turn's tools.
                        question = replace(question, input=replace(question.input, attachments=remaining))
                        run.question = question
                        run.observe_epoch = None  # rewritten attachment inputs are not personal experience
            assert question.input is not None
            scope = scope_of(await disk_call(SearchRulesStore(self.kb.db, self.kb.settings).chat, chat.id))
            request = await disk_call(builder.request, chat, question.input, self._other_chat, scope)
            # N7-4: the narrowed sources, told before the question each turn (kept in code by the tools).
            note = await disk_call(self._sources_note, chat.id)
            if note:
                request = f"{note}\n\n{request}"
            language = await disk_call(self._wiki_language)
            # Read when the turn is built: switching a skill applies from the next answer (H3).
            skills = await disk_call(enabled_skills, self.kb.settings)
            # N6 «Я»: read when the turn is built too; chats are the only turns that carry it (decision 15).
            graph = graph_store(self.kb)
            if graph is not None and run.observe_epoch is not None:
                with contextlib.suppress(MeError):
                    await disk_call(accept_chat, graph, question, prior, run.observe_epoch)
            me = None
            if graph is None:
                with contextlib.suppress(GraphUnavailable):
                    me = await disk_call(lambda: snapshot(me_store(self.kb)))
            projection: Projection | None = None
            if graph is not None:
                with contextlib.suppress(GraphUnavailable):
                    projection = await disk_call(
                        self._graph_projection, graph, question, question.input, prior, run.fresh_user,
                    )
            if projection is not None:
                run.graph_epoch, run.graph_sensitive = projection.epoch, bool(projection.block)
            # W-2: the agent's own web search, only where SKAZ can hold each query before it is sent;
            # W-3b: the other agents search only through ``skaz_web_search`` (their own search stays off).
            rules = (await disk_call(SearchRulesStore(self.kb.db, self.kb.settings).active, chat.id)
                     if self.web is not None else None)
            # Q1 n78 H-2: Claude Code's own search can't be screened before the model sees its results, so
            # with a hard rule (Never / only these sites) its chat searches through ``skaz_web_search``.
            run.skaz_web = run.engine.id in NATIVE_WEB and rules is not None and rules.hard
            native = run.engine.id in NATIVE_WEB and not run.skaz_web
            web = web_support(run.engine)
            gate = (ChatWebGate(self.web, RunRef(run.run_id, run.chat_id, run.message.id, run.engine.id))
                    if self.web is not None and native and web.available else None)
            told = instructions(language, skills)
            web_text = web_instructions(web, tool=not native) if self.web is not None else ""
            # N7: the chat's search rules (kept by SKAZ in code) and N7-5's time window — the window in
            # every chat (Q1 n78 M-9), its web sentences only with web.
            time_rules = TIME_WINDOW_RULES + ("\n\n" + TIME_WINDOW_WEB if web_text else "")
            parts = (f"<web_access>\n{web_text}\n</web_access>" if web_text else "",
                     rules_instructions(rules) if rules is not None else "",
                     f"<time_window>\n{time_rules}\n</time_window>")
            web_text = "\n\n".join(part for part in parts if part)
            told = f"{told}\n\n{web_text}"
            if me is not None:
                told = with_me(told, me)  # legacy profiles only
            told = f"{told}\n\n{ANSWER_DELIVERY}"
            # N6: continue / revert the chat's live session, or start a new seeded one. The context also
            # records the tool set and fixed instructions a session starts with (a change reseeds once).
            context: SessionContext | None = None
            enabled_external_skills: frozenset[str] = frozenset()
            legacy_skills = False
            if session_support(run.engine).live:
                enabled_external_skills, legacy_skills = await disk_call(self.external_skill_state)
                gone = await disk_call(self._gone_materials, prior)
                context = SessionContext(language, tuple(skill.id for skill in skills), web_text, gone,
                                         marks(me) if me is not None else None, me,
                                         tools=tuple(sorted(spec.name for spec in
                                                                           self._tools_for(
                                                                               chat, skaz_web=run.skaz_web))),
                                         base=BASE_INSTRUCTIONS,
                                         graph_epoch=projection.epoch if projection is not None else None,
                                         graph_stamp=projection.stamp if projection is not None else None)
            entries = await self._plan_session(
                run, chat, prior, context, enabled_external_skills, legacy_skills,
            )
            reseeded = False
            heated = False
            while True:
                payload = request
                if projection is not None and projection.block:
                    payload = f"{projection.block}\n\n{request}"
                turn_instructions = told
                if projection is not None and projection.reply_format:
                    turn_instructions += f"\n\n<me_reply_format>{projection.reply_format}</me_reply_format>"
                turn = await self._turn(run, chat, prior, entries, payload, turn_instructions, gate, skills)
                if graph is not None and projection is not None:
                    epoch = None
                    with contextlib.suppress(GraphUnavailable):
                        epoch = await disk_call(graph.current_epoch)
                    if epoch != projection.epoch:
                        projection = None
                        run.graph_epoch, run.graph_sensitive = None, False
                        if context is not None:
                            context = replace(context, graph_epoch=None, graph_stamp=None)
                            entries = await self._plan_session(
                                run, chat, prior, context, enabled_external_skills, legacy_skills,
                            )
                        continue
                if run.stopping:
                    terminal = Failed(run.run_id, "cancelled", STOPPED)
                    work_ended_at = time.monotonic()
                    break
                run.prompt_characters = len(turn.instructions) + sum(len(item.content)
                                                                     for item in turn.messages)
                stream = run.engine.run(turn)
                lost = False
                async for event in stream:
                    if event.run_id != run.run_id:
                        continue  # a late notification of another answer cannot mutate this one
                    if (projection is not None and run.fresh_user and not run.stopping and not heated
                            and isinstance(event, TextDelta | ToolCall | SessionBound | Completed)):
                        self._me_reader.materialized(projection)
                        heated = True
                    if isinstance(event, TextDelta):
                        run.produced = True
                        await self._apply(run, parser.feed(event.text), resolver)
                    elif isinstance(event, ToolCall):
                        if event.call_id and event.call_id in run.tool_ids:
                            continue  # an adapter redelivered the same call, not a new operation
                        if event.call_id:
                            run.tool_ids.add(event.call_id)
                        run.produced = True
                        run.tool_calls += 1
                        started_at, started = utc_now(), time.monotonic()
                        part = await disk_call(resolver.tool, event.name, event.arguments)
                        if part.target is not None and scope is not None and not scope.allows(part.target[1]):
                            part = replace(part, target=None)  # refused by the chat's sources (Q1 M-6)
                        if event.call_id:
                            part = replace(part, call_id=event.call_id, status="running",
                                           started_at=started_at)
                            run.tool_parts[event.call_id] = len(run.message.parts), started
                        else:
                            part = replace(part, target=None)  # no identity can confirm this read
                        self._add_part(run, part)
                    elif isinstance(event, ToolResult):
                        await self._tool_result(run, event)
                    elif isinstance(event, SessionBound):
                        await self._bound(run, event)
                        if callable(getattr(run.engine, 'steer', None)):
                            async with self.followups.locks.hold(chat.id):
                                for row in await disk_call(self.followups.waiting, chat.id, run.message.id):
                                    await self._steer(run, row)
                    elif isinstance(event, Compacted):
                        await self._compacted(run)
                    elif isinstance(event, Completed | Failed):
                        lost = (isinstance(event, Failed) and event.session_lost and not run.produced
                                and run.decision is not None and run.decision.plan.mode != "start")
                        if lost and (reseeded or run.stopping):
                            lost = False  # at most one reseed per answer, none after a stop
                            event = (Failed(run.run_id, "cancelled", STOPPED) if run.stopping else event)
                        terminal = None if lost else event
                        break
                    await self._checkpoint(run)
                if not lost:
                    # This outcome ends the attempt; parser flush and stream teardown follow.
                    work_ended_at = time.monotonic()
                    break
                # The live session can't be continued: one new session seeded with the history instead.
                closer = getattr(stream, "aclose", None)
                if callable(closer):
                    with contextlib.suppress(Exception):
                        await closer()
                stream = None
                reseeded = True
                log.info("Chat answer %s: the agent session could not be continued; starting a new one",
                         run.run_id)
                if await disk_call(self.sessions.drop, chat.id):
                    self._kick_deletions()
                run.decision, run.session, run.bound = SessionDecision(START), None, None
                run.context = context
                run.seeded = tuple(keys(entries))
            await self._apply(run, parser.finish(), resolver)
        except asyncio.CancelledError:
            if work_ended_at is None and not run.closing:
                work_ended_at = time.monotonic()
            terminal = Failed(run.run_id, "cancelled", STOPPED)
            with contextlib.suppress(Exception):
                await run.engine.interrupt(run.run_id)
        except Exception as error:
            if work_ended_at is None:
                work_ended_at = time.monotonic()
            log.error("Chat answer %s failed: %s", run.run_id, error_note(error))
            terminal = Failed(run.run_id, "other", UNEXPECTED)
        finally:
            closer = getattr(stream, "aclose", None)
            if callable(closer):
                with contextlib.suppress(BaseException):
                    await closer()
            await self._finish(run, terminal, work_ended_at)

    # -- the live agent session (N6) ---------------------------------------------------

    async def _plan_session(self, run: _Run, chat: Chat, prior: Sequence[Message],
                            now: SessionContext | None, enabled_external_skills: frozenset[str],
                            legacy_skills: bool) -> list[tuple[str, TurnMessage]]:
        """Decide how this answer uses the chat's agent session (``chats.live.plan_session``); an old
        session that can't be used is dropped here and queued for deletion. Returns the history a live
        session must hold (with message ids)."""
        support = session_support(run.engine)
        session = await disk_call(self.sessions.get, chat.id)
        if not support.live:
            if session is not None and await disk_call(self.sessions.drop, chat.id):
                self._kick_deletions()  # another engine's session: this engine can't use it
            return []
        entries = live_entries(prior)
        history_keys = keys(entries)
        proposed = now
        held = session.context if session is not None else None
        if (
            now is not None and now.tools is not None and held is not None and held.tools is not None
            and SKILL_READER not in held.tools and not enabled_external_skills and not legacy_skills
            and not any(skill_id.startswith("ext-") for skill_id in held.skills)
        ):
            # A legacy conversation with no observed exposure keeps its existing tool definitions.
            proposed = replace(now, tools=tuple(tool for tool in now.tools if tool != SKILL_READER))
        decision = plan_session(session, run.session_engine, support, history_keys, proposed,
                                enabled_external_skills=enabled_external_skills)
        assert decision is not None
        if decision.replace and await disk_call(self.sessions.drop, chat.id):
            self._kick_deletions()
        run.decision = decision
        run.session = None if decision.replace else session
        run.context = now if decision.plan.mode == "start" else proposed
        run.seeded = tuple(history_keys) if decision.plan.mode == "start" else ()
        return entries

    def _sources_note(self, chat_id: str) -> str:
        def title(item_id: str) -> str | None:
            material = self.kb.material_repo.get(item_id)
            if material is not None:
                return material.title
            page = self.kb.page_repo.get(item_id)
            return page.title if page is not None else None

        return sources_note(SearchRulesStore(self.kb.db, self.kb.settings).chat(chat_id), title)

    def _gone_materials(self, prior: Sequence[Message]) -> tuple[str, ...]:
        """Materials this chat cited that are no longer in the library (decision 10)."""
        return tuple(sorted(material_id for material_id in cited_materials(prior)
                            if self.kb.material_repo.get(material_id) is None))

    async def _turn(self, run: _Run, chat: Chat, prior: Sequence[Message],
                    entries: Sequence[tuple[str, TurnMessage]], request: str, told: str,
                    gate: ChatWebGate | None, skills: Sequence[SkazSkill]) -> AgentTurn:
        decision = run.decision
        summary: str | None = None
        if decision is None or decision.plan.mode == "start":
            # Stateless engines get the history every time; a new live session gets it once as its seed.
            earlier = history(prior) if decision is None else tuple(turn for _, turn in entries)
            # A long chat: what left the history window, retold by this chat's own agent (slice 5);
            # never on a live continue — the agent compacts its own conversation (decision 13).
            if chat.profile_mode == "skaz" and chat.engine in ENGINE_IDS:
                summary = await self.summaries.for_turn(chat.id, earlier, run.engine, chat.model, chat.effort)
            messages: tuple[TurnMessage, ...] = (*earlier, TurnMessage("user", request))
        else:
            before = run.session.context if run.session is not None else None
            note = context_note(before, run.context, skills) if run.context is not None else ""
            messages = (TurnMessage("user", f"{note}\n\n{request}" if note else request),)
        tools = self._tools_for(chat, skaz_web=run.skaz_web)
        if run.context is not None and run.context.tools is not None:
            tools = tuple(tool for tool in tools if tool.name in run.context.tools)
        return AgentTurn(run_id=run.run_id, messages=messages, instructions=told, tools=tools,
                         web=gate, model=chat.model, effort=chat.effort, history_summary=summary,
                         session=decision.plan if decision is not None else None,
                         visuals=run.visuals, profile_mode=chat.profile_mode,
                         owner_chat=private_history(chat))

    async def _bound(self, run: _Run, event: SessionBound) -> None:
        """The agent took this turn into a session: remember it at once (a crash mid-answer then still
        knows the turn to revert, or the session to delete)."""
        async with run.session_lock:
            if run.decision is None or run.context is None:
                return  # a stateless turn: nothing to keep
            await disk_call(
                self.sessions.bind, run.chat_id, run.session_engine, event.session_id, run.message.model,
                event.turn_id, run.decision.plan, run.context,
            )
            run.bound = event

    async def record_external_skill_read(self, ref: RunRef, skill_id: str) -> bool:
        """Record the read before sending instructions to an agent that can keep a live session."""
        run = self._runs.get(ref.chat_id)
        if run is None:
            return False
        async with run.session_lock:
            if self.run_input(ref) is None:
                return False
            if run.context is None or run.decision is None:
                return True
            if run.context.tools is None or SKILL_READER not in run.context.tools:
                return False
            if skill_id not in run.context.external_skill_reads:
                session_id = run.bound.session_id if run.bound is not None else run.decision.plan.session_id
                if session_id is not None:
                    saved = await disk_call(
                        self.sessions.record_external_skill_read, run.chat_id, session_id, skill_id,
                    )
                    if not saved:
                        return False
                reads = (*run.context.external_skill_reads, skill_id)
                run.context = replace(run.context, external_skill_reads=tuple(sorted(reads)))
            return self.run_input(ref) is not None

    async def _compacted(self, run: _Run) -> None:
        """The agent compacted the conversation: a thin "History compressed" line in the chat (once)."""
        if run.compacted or run.deleted:
            return
        run.compacted = True
        now = utc_now()
        note = Message(id=new_id("msg"), chat_id=run.chat_id, seq=0, role="system", state="done",
                       created_at=now, parts=(TextPart(COMPACTED_NOTE),), engine=run.engine.id)
        try:
            (added,) = await disk_call(self.repo.add_messages, [note], {})
        except Exception as error:
            log.error("Saving the compaction note of chat answer %s failed: %s", run.run_id,
                      error_note(error))
            return
        self._feed(run.chat_id).emit("message", added.id, message=added)

    async def _record(self, run: _Run, message: Message) -> None:
        """A ``done`` answer of a live session: the session now holds its question and answer too —
        and the user's own messages that answered the agent's question meanwhile (in chat order).

        «Я»: the session's marks stay those of the turn's start, unless the agent changed «Я» in this
        turn — then they are «Я» after the turn (it saw its own edits), and an always-on skill it wrote
        counts as held even if it is empty or off by now; a session that so holds something switched off
        or cleared is dropped at once (decision 6)."""
        bound, decision, question = run.bound, run.decision, run.question
        if bound is None or decision is None or question is None or run.context is None:
            return
        items = [*run.seeded] if decision.plan.mode == "start" else []
        items += keys(live_entries([question, message, *run.absorbed]))
        context = run.context
        try:
            written = {part.skill_id for part in message.parts if isinstance(part, MemoryPart)}
            now = None
            if written and graph_store(self.kb) is None:
                now = marks(await disk_call(snapshot, me_store(self.kb)))
            if now is not None:
                context = replace(context, me=held_after_turn(context.me, now, written))
            if not await disk_call(self.sessions.record, run.chat_id, bound.session_id, bound.turn_id, items,
                                   context):
                run.bound = None  # this answer no longer holds it
                self._kick_deletions()  # the session was dropped meanwhile (sign-out): delete it now
            elif now is not None and needs_reseed(context.me, now):
                # E.g. Undo of the agent's profile line landed while the answer was finishing.
                if await disk_call(self.sessions.drop, run.chat_id):
                    run.bound = None
                    self._kick_deletions()
        except Exception as error:
            log.error("Recording the agent session of chat answer %s failed: %s", run.run_id,
                      error_note(error))

    def _kick_deletions(self) -> None:
        """Delete queued agent sessions in the background (a pass is running: one more after it)."""
        if self._closing:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._deleting is not None and not self._deleting.done():
            self._delete_again = True
            return
        self._deleting = loop.create_task(self._deletion_loop(), name="kb-chat-session-deletions")

    async def _deletion_loop(self) -> None:
        while True:
            self._delete_again = False
            try:
                await self.delete_sessions()
            except Exception as error:
                log.error("Deleting agent sessions failed: %s", error_note(error))
            if not self._delete_again or self._closing:
                break
        try:
            self._schedule_retry(await disk_call(self.sessions.next_due))
        except Exception as error:
            log.error("Scheduling the next agent session deletion failed: %s", error_note(error))

    def _schedule_retry(self, due: datetime | None) -> None:
        """One pass when the earliest backed-off deletion is due (while SKAZ runs)."""
        if self._delete_timer is not None:
            self._delete_timer.cancel()
            self._delete_timer = None
        if due is None or self._closing:
            return
        delay = max((due - self.sessions.clock()).total_seconds(), 1.0)
        self._delete_timer = asyncio.get_running_loop().call_later(delay, self._kick_deletions)

    def start(self) -> None:
        """App start: every agent session left queued by an earlier run is tried once (whatever its
        backoff), and the agents' local sessions that no chat and no deletion entry knows are swept."""
        try:
            self.sessions.due_now()
        except Exception as error:
            log.error("Reading the agent sessions to delete failed: %s", error_note(error))
        self._kick_deletions()
        with contextlib.suppress(RuntimeError):  # no running loop: nothing to sweep in the background
            self._sweeping = asyncio.get_running_loop().create_task(self.sweep_sessions(),
                                                                    name="kb-chat-session-sweep")

    async def sweep_sessions(self) -> None:
        """Ask each engine that keeps local session files (``sweep_sessions``) to remove those of
        sessions no chat holds and no deletion waits for (a crash between their start and the record)."""
        engines = cast(Mapping[str, AgentEngine], self.registry.engines)
        for engine_id, engine in engines.items():
            sweep = getattr(engine, "sweep_sessions", None)
            if not callable(sweep) or self._closing:
                continue
            try:
                known = await disk_call(self.sessions.known, engine_id)
                await sweep(lambda session_id, known=known: session_id in known)
            except Exception as error:
                log.warning("Sweeping the %s sessions failed: %s", engine_id, error_note(error))

    def _deletions_held(self, engine_id: str, engine: object) -> bool:
        """The agent is being installed, repaired or updated: its sessions wait (no attempt counted)."""
        try:
            return bool(self.hold_deletions(engine_id)) or bool(update_gate.blocked(engine))
        except Exception:
            return False

    async def delete_sessions(self) -> int:
        """One pass over the due "agent sessions to delete"; returns how many are still queued.

        A failure counts an attempt and the next one waits (``DELETE_BACKOFF``); after
        ``MAX_DELETE_ATTEMPTS`` the session is given up (logged by engine and id only) and the engine
        drops SKAZ's own local traces of it (``forget_session``). An agent that is missing (the engine
        raises ``SessionDeleteDeferred``), being installed / repaired / updated costs no attempt. A
        session a running answer is bound to waits for the next pass; one whose engine can't delete
        sessions now (not wired) stays queued."""
        async with self._delete_lock:
            pending = await disk_call(self.sessions.pending, due=True)
            busy = {run.bound.session_id for run in self._runs.values() if run.bound is not None}
            engines = cast(Mapping[str, AgentEngine], self.registry.engines)
            for entry in pending:
                if entry.engine.startswith("personal:"):
                    # Drop SKAZ's reference, not a thread or configuration in the user's terminal profile.
                    await disk_call(self.sessions.deleted, entry.engine, entry.session_id)
                    continue
                engine = engines.get(entry.engine)
                deleter = getattr(engine, "delete_session", None)
                if entry.session_id in busy or not callable(deleter) or \
                        self._deletions_held(entry.engine, engine):
                    continue
                try:
                    await deleter(entry.session_id)
                except asyncio.CancelledError:
                    raise
                except SessionDeleteDeferred:
                    continue  # the agent isn't there now: not an attempt
                except Exception as error:
                    attempts = await disk_call(self.sessions.failed, entry.engine, entry.session_id)
                    if attempts >= MAX_DELETE_ATTEMPTS:
                        log.warning("Giving up deleting %s session %s after %d attempts", entry.engine,
                                    entry.session_id, attempts)
                        await self._forget_session(engine, entry.engine, entry.session_id)
                    else:
                        log.info("Deleting %s session %s failed (%s); retried later", entry.engine,
                                 entry.session_id, type(error).__name__)
                    continue
                await disk_call(self.sessions.deleted, entry.engine, entry.session_id)
            return len(await disk_call(self.sessions.pending))

    @staticmethod
    async def _forget_session(engine: object, engine_id: str, session_id: str) -> None:
        """A given-up session: the engine drops SKAZ's own local traces of it (lists, kept prompts)."""
        forget = getattr(engine, "forget_session", None)
        if not callable(forget):
            return
        try:
            result: Any = forget(session_id)
            if asyncio.iscoroutine(result):
                await result
        except Exception as error:
            log.warning("Forgetting %s session %s failed: %s", engine_id, session_id, error_note(error))

    async def drop_me_sessions(self) -> int:
        """«Я» changed (decision 6): every chat's session that holds an always-on skill (Profile, How to
        work with me) the user switched off or cleared — or holds them while «Я» is off now — is dropped
        at once (queued for deletion; the next answer seeds a new one). Returns how many."""
        now = marks(await disk_call(snapshot, me_store(self.kb)))
        rows = await disk_call(self.sessions.contexts)
        dropped = 0
        for chat_id, held in rows:
            if held is None or not needs_reseed(held.me, now):
                continue
            if await disk_call(self.sessions.drop, chat_id):
                dropped += 1  # an answer running in it records nothing (``record`` finds no row)
        if dropped:
            self._kick_deletions()
        return dropped

    async def drop_graph_sessions(self) -> None:
        graph = graph_store(self.kb)
        if graph is None:
            return
        self._me_reader.invalidate()
        epoch = None
        with contextlib.suppress(GraphUnavailable):
            epoch = await disk_call(graph.current_epoch)
        active = [run for run in self._runs.values() if run.graph_sensitive and run.graph_epoch != epoch
                  and run.task is not asyncio.current_task()]
        for run in active:
            run.stopping = True
        if active:
            await asyncio.gather(*(self._stop_run(run) for run in active))
        dropped = False
        for chat_id, held in await disk_call(self.sessions.contexts):
            if (held is not None and (held.me is not None or held.graph_epoch != epoch)
                    and await disk_call(self.sessions.drop, chat_id)):
                dropped = True
        if dropped:
            self._kick_deletions()

    async def mark_graph_edit_undone(self, edit_id: str, edit: GraphEdit) -> None:
        await self.update_part(edit.chat_id, edit.message_id, graph_memory_part(edit_id, undone=True))

    async def end_sessions(self, engine: EngineId, wait_s: float = END_SESSIONS_WAIT_S) -> None:
        """Sign-out of an engine (decision 9): every chat's session with it is deleted (bounded wait;
        what is left stays queued and is retried). Its chats start new seeded sessions later."""
        dropped = await disk_call(self.sessions.drop_engine, engine)
        if dropped == 0 and not await disk_call(self.sessions.pending):
            return
        try:
            await asyncio.wait_for(self.delete_sessions(), wait_s)
        except TimeoutError:
            log.warning("Deleting the %s sessions took too long; the rest are retried later", engine)

    def _other_chat(self, chat_id: str) -> tuple[str, Sequence[Message]] | None:
        chat = self.repo.get(chat_id)
        return (chat.title, self.repo.messages(chat_id)) if chat is not None else None

    async def _apply(self, run: _Run, outputs: Sequence[Output], resolver: Resolver) -> None:
        for output in outputs:
            if isinstance(output, KnowledgeOut):
                if not any(isinstance(part, KnowledgePart) for part in run.message.parts):
                    self._add_part(run, KnowledgePart())
            elif isinstance(output, TextOut):
                self._append_text(run, output.text)
            elif isinstance(output, CiteToken):
                cite = await disk_call(resolver.cite, output)
                if cite is not None:
                    self._add_part(run, cite)
            elif isinstance(output, FrameToken):
                visual = next((item for item in run.visuals
                               if item.visual_id == output.visual_id and item.linked_frame is not None), None)
                if visual is not None:
                    run.cited_frames[visual.visual_id] = visual
                    locator = visual.locator
                    assert locator.timestamp_ms is not None and locator.source_url is not None
                    link = frame_citation(locator.source_url, locator.timestamp_ms)
                    frame = FrameCitation(locator.material_id, locator.timestamp_ms, link)
                    self._append_text(run, link, frame=frame)
            elif isinstance(output, PageToken):
                page = await disk_call(resolver.page, output)
                if page is not None:
                    self._add_part(run, page)
            elif isinstance(output, ConnectionOut):
                connection = await disk_call(resolver.connection, output.payload)
                if isinstance(connection, TextPart):
                    self._append_text(run, connection.text)
                else:
                    self._add_part(run, connection)
            elif isinstance(output, BlockStart):
                self._add_part(run, drawing(new_id("blk")))  # P1: a placeholder while the block streams
            elif isinstance(output, BlockData):
                await self._answer_block(run, output, resolver)

    async def _answer_block(self, run: _Run, output: BlockData, resolver: Resolver) -> None:
        """P1: the block's data arrived: checked, it replaces its placeholder (``part_update``)."""
        pending = next((part for part in reversed(run.message.parts)
                        if isinstance(part, BlockPart) and part.state == "drawing"), None)
        block_id = pending.block_id if pending is not None else new_id("blk")
        part = await disk_call(AnswerBlocks(self.kb, resolver, run.chat_id).resolve, output.payload, block_id,
                               output.cut)
        if pending is None:
            self._add_part(run, part)
        else:
            run.message = run.message.with_parts([part if item is pending else item
                                                  for item in run.message.parts])
            self._feed(run.chat_id).emit("part_update", run.message.id, part=part)
        try:
            await disk_call(block_usage.record, self.kb.settings, part)
        except Exception as error:  # the counter never touches the answer
            log.error("Counting an answer block failed: %s", error_note(error))

    def _append_text(self, run: _Run, text: str, *, frame: FrameCitation | None = None) -> None:
        if not text:
            return
        parts = list(run.message.parts)
        previous = parts[-1] if parts else None
        if isinstance(previous, TextPart):
            frames = previous.frame_citations
            if frame is not None:
                frames = (*frames, replace(frame, offset=len(previous.text)))
            parts[-1] = TextPart(previous.text + text, frames)
            run.message = run.message.with_parts(parts)
            self._feed(run.chat_id).emit("delta", run.message.id, text=text)
            return
        self._add_part(run, TextPart(text, (frame,) if frame is not None else ()))

    async def _tool_result(self, run: _Run, event: ToolResult) -> None:
        """Record only the outcome, not raw tool output; failed reads have no looked-at target."""
        pending = run.tool_parts.pop(event.call_id, None)
        if pending is None:
            return
        index, started = pending
        parts = list(run.message.parts)
        part = parts[index]
        assert isinstance(part, ToolPart)
        updated = replace(part, status="error" if event.is_error else "done",
                          duration_ms=max(0, round((time.monotonic() - started) * 1000)),
                          target=None if event.is_error else part.target)
        parts[index] = updated
        run.message = run.message.with_parts(parts)
        self._feed(run.chat_id).emit("part_update", run.message.id, part=updated)
        await self._checkpoint(run, force=True)

    def _add_part(self, run: _Run, part: Part) -> None:
        run.message = run.message.with_parts([*run.message.parts, part])
        self._feed(run.chat_id).emit("part", run.message.id, part=part)

    async def _checkpoint(self, run: _Run, *, force: bool = False) -> None:
        if not force and time.monotonic() - run.saved_at < self._checkpoint_s:
            return
        run.saved_at = time.monotonic()
        await disk_call(self.repo.save_message, run.message)

    async def _finish(self, run: _Run, terminal: Completed | Failed | None,
                      work_ended_at: float | None) -> None:
        run.finishing = True
        # Wait for the in-flight delivery receipt before recording this session's held messages.
        async with self.followups.locks.hold(run.chat_id):
            pass
        work_duration_ms = (round((work_ended_at - run.started_at) * 1000)
                            if work_ended_at is not None else None)
        state, failure = _outcome(terminal)
        await self._cancel_waits(run.run_id, closing=run.closing, stopped=state == "cancelled")
        run.message = run.message.with_parts(finish_drawing(run.message.parts))  # P1: a block left unfinished
        parts = list(run.message.parts)
        for index, part in enumerate(parts):
            if isinstance(part, ToolPart) and part.status == "running":
                pending = run.tool_parts.get(part.call_id or "")
                duration = (max(0, round((time.monotonic() - pending[1]) * 1000))
                            if state == "cancelled" and pending is not None else None)
                parts[index] = replace(part, status="stopped" if state == "cancelled" else "unknown",
                                       duration_ms=duration, target=None)
        run.message = run.message.with_parts(parts)
        if state == "cancelled" and run.closing:
            state, failure = "interrupted", Failure("other", RESTART_REASON)
        if state == "done" and not any(not isinstance(part, TextPart) or part.text.strip()
                                       for part in run.message.parts
                                       if not isinstance(part, (KnowledgePart, TextOnlyPart))):
            state, failure = "failed", Failure("other", EMPTY_ANSWER)
        message = replace(run.message, state=state, failure=failure, work_duration_ms=work_duration_ms)
        run.message = message
        await self._log_usage(run, state, terminal)
        if state == "done" and not run.deleted:
            await self._record(run, message)  # a failed/stopped answer records nothing (its turn is the tail)
        persisted = False
        try:
            if not run.deleted:
                chat = await disk_call(self.repo.get, run.chat_id)
                updates: dict[str, Any] = {}
                if chat is not None:
                    folders = await disk_call(self._answer_folders, message.parts)
                    merged = tuple(dict.fromkeys((*chat.folder_ids, *folders)))
                    updates = {"updated_at": utc_now(), "unread": state != "cancelled"}
                    if merged != chat.folder_ids:
                        updates["folder_ids"] = merged
                    if message.parts:
                        updates["last_preview"] = preview(message.parts)
                await disk_call(self.repo.save_message, message, updates)
                if (state == "done" and run.observe_epoch and run.question and not run.deleted
                        and run.fresh_user):
                    graph = graph_store(self.kb)
                    if graph is not None:
                        with contextlib.suppress(MeError):
                            attempt = await disk_call(delivered, run.question, message, run.observe_epoch)
                            if attempt is not None:
                                await disk_call(graph.record_reply, attempt)
                if state == "done" and run.cited_frames and not run.deleted:
                    await disk_call(self._retain_answer_frames, run)
                # A part changed during the awaits above (e.g. Undo of a «Я» edit, ``update_part``): save
                # the run's latest message — no await between the last check and dropping the run.
                while run.message is not message:
                    message = replace(run.message, state=state, failure=failure,
                                      work_duration_ms=work_duration_ms)
                    run.message = message
                    await disk_call(self.repo.save_message, message)
                if (state == "done" and not self._closing and not run.deleted
                        and run.visual_library is not None):
                    self._frame_pins.add(run.visual_library, run.chat_id, message.id, run.visuals)
                persisted = True
        except Exception as error:
            log.error("Saving the end of chat answer %s failed: %s", run.run_id, error_note(error))
        finally:
            await drain_on_cancel(self._publish_finish(run, message, persisted=persisted))

    async def _publish_finish(self, run: _Run, message: Message, *, persisted: bool) -> None:
        chat = run.chat_id
        ready: _PreparedSend | None = None
        try:
            if not run.deleted:
                async with self._parts.hold(message.id), self.followups.locks.hold(chat):
                    # No late part edit may disappear between the final save and the handoff.
                    if persisted and run.message is not message:
                        latest = run.message
                        await disk_call(self.repo.save_message, latest)
                        message = latest
                    normal = persisted and message.state == 'done' and not self._holds_queue(run)
                    following = await disk_call(self.followups.finish, chat, message.id, normal)
                    if following is not None:
                        row = await disk_call(self.followups.require, chat, following)
                        prepared = None
                        if not self._holds_queue(run):
                            _, prepared = await self._prepare_followup(chat, row, after=run)
                        if prepared is None or self._holds_queue(run):
                            await disk_call(self.followups.finish, chat, message.id, False)
                        if prepared is not None and not run.deleted:
                            ready = await self._cancel_admitted_followup(prepared, run)
        finally:
            # Keep ownership through the durable handoff. Publish end and start together so neither
            # the event feed nor admission can observe an idle slot between these turns.
            if self._runs.get(chat) is run:
                del self._runs[chat]
            if not run.deleted:
                self._feed(chat).emit("state", message.id, message=message)
                if ready is not None:
                    self._publish_send(ready)
                else:
                    self._list.touch(chat)
            elif run.bound is not None:
                self._kick_deletions()  # a pass may have skipped the live session while the chat was busy

    async def _log_usage(self, run: _Run, state: str, terminal: Completed | Failed | None) -> None:
        """One ``agent_usage`` row per answer; a failure to write it never touches the answer."""
        record = RunUsage(
            kind="chat", engine=run.engine.id, model=run.message.model, effort=run.message.effort,
            outcome=state, usage=terminal.usage if isinstance(terminal, Completed) else None,
            tool_calls=run.tool_calls, prompt_characters=run.prompt_characters,
            duration_ms=round((time.monotonic() - run.started_at) * 1000),
            chat_id=run.chat_id, message_id=run.message.id)
        try:
            await disk_call(self.usage_log.record, record)
        except Exception as error:
            log.error("Saving the usage of chat answer %s failed: %s", run.run_id, error_note(error))

    def _answer_folders(self, parts: Sequence[Part]) -> list[str]:
        folders: list[str] = []
        for part in parts:
            if isinstance(part, CitePart):
                record = self.kb.material_repo.get(part.material_id)
                if record is not None:
                    folders.append(record.folder_id)
            elif isinstance(part, ConnectionPart):
                folders.extend(side.folder_id for side in part.sides)
            elif isinstance(part, BlockPart):  # P1: materials cited only in an answer block count too
                for source in part.sources:
                    if isinstance(source, MaterialSource):
                        record = self.kb.material_repo.get(source.material_id)
                        if record is not None:
                            folders.append(record.folder_id)
        return folders

    # -- stopping ---------------------------------------------------------------------

    async def stop(self, chat_id: str, message_id: str) -> Message:
        await self._chat(chat_id)
        key = (chat_id, message_id)
        save = self._saves.get(key)
        if save is not None:
            self._cancel_shaping(key, save)
            await drain_on_cancel(asyncio.gather(save, return_exceptions=True))
        run = self._runs.get(chat_id)
        if run is not None and run.message.id == message_id:
            await self._stop_run(run)
        return await self._message(chat_id, message_id)

    async def _cancel_waits(self, run_id: str, *, closing: bool = False, stopped: bool = True) -> None:
        """What the run still waits for (permissions, questions) ends as cancelled; the agent learns it."""
        reason = RESTARTED if closing else STOPPED_WAIT
        try:
            if self.permissions is not None:
                await self.permissions.cancel_run(run_id, reason)
            if self.questions is not None:
                await self.questions.cancel_run(run_id)
            if self.web is not None:
                await self.web.cancel_run(run_id, reason,
                                          execution="stopped" if stopped and not closing else "unknown")
        except Exception as error:
            log.error("Cancelling the requests of chat answer %s failed: %s", run_id, error_note(error))

    def run_input(self, ref: RunRef) -> MessageInput | None:
        run = self._runs.get(ref.chat_id)
        if (run and run.run_id == ref.run_id and not (run.stopping or run.closing or run.finishing)
                and run.question):
            return run.question.input
        return None

    def history_origin(self, run_id: str) -> tuple[str, int] | None:
        """Resolve identity from the admitted run, never from tool arguments."""
        ref = self.run_ref(run_id)
        if ref is None or self.run_input(ref) is None:
            return None
        run = self._runs[ref.chat_id]
        if (run.question is None or run.deleted or run.history_library is None
                or run.history_library != self.kb.material_access_stamp()):
            return None
        return run.chat_id, run.question.seq

    def run_ref(self, run_id: str) -> RunRef | None:
        """The chat answer an agent run belongs to (tools learn their chat this way)."""
        for run in self._runs.values():
            if run.run_id == run_id:
                return RunRef(
                    run.run_id, run.chat_id, run.message.id, run.engine.id,
                    clarification_message_ids=tuple(message.id for message in run.absorbed),
                )
        return None

    async def _stop_run(self, run: _Run) -> None:
        run.stopping = True
        task = run.task
        await self._cancel_waits(run.run_id)
        with contextlib.suppress(Exception):
            await run.engine.interrupt(run.run_id)
        if task is None:
            return
        try:
            await asyncio.wait_for(asyncio.shield(task), self._stop_timeout_s)
        except TimeoutError:
            task.cancel()  # the engine ignored the interrupt: stop waiting for it
            await asyncio.gather(task, return_exceptions=True)
        except Exception as error:
            log.error("Stopping chat answer %s failed: %s", run.run_id, error_note(error))

    async def close(self) -> None:
        """App shutdown: every answer ends as interrupted (resumable) with the text it streamed so far,
        within ``close_stop_s`` per answer, before the database closes."""
        self._closing = True
        self._frame_pins.close()
        saves = self._saves.copy()
        for key, save in saves.items():
            self._cancel_shaping(key, save)
        await drain_on_cancel(asyncio.gather(*saves.values(), return_exceptions=True))
        runs = list(self._runs.values())
        for run in runs:
            run.closing = True
        await asyncio.gather(*(self._close_run(run) for run in runs), *self._manual_followups,
                             return_exceptions=True)
        if self._delete_timer is not None:
            self._delete_timer.cancel()
            self._delete_timer = None
        for task in (self._deleting, self._sweeping):
            if task is not None and not task.done():  # what is left stays queued for the next start
                task.cancel()
                await asyncio.wait({task}, timeout=self._close_stop_s)

    async def _close_run(self, run: _Run) -> None:
        run.stopping = True
        await self._cancel_waits(run.run_id, closing=True)
        with contextlib.suppress(Exception):
            await asyncio.wait_for(run.engine.interrupt(run.run_id), self._close_stop_s)
        task = run.task
        if task is None:
            return
        done, _ = await asyncio.wait({task}, timeout=self._close_stop_s)  # never cancels the answer itself
        if done:
            return
        # The engine ignored the interrupt: keep what was streamed, honestly marked, before cancelling.
        interrupted = replace(run.message, state="interrupted", failure=Failure("other", RESTART_REASON),
                              parts=tuple(finish_drawing(run.message.parts)))  # P1: no block left drawing
        try:
            await disk_call(self.repo.save_message, interrupted)
        except Exception as error:
            log.error("Saving interrupted chat answer %s failed: %s", run.run_id, error_note(error))
        task.cancel()
        done, _ = await asyncio.wait({task}, timeout=self._close_stop_s / 2)
        if not done:
            log.warning("chat answer %s was still running at shutdown (saved as interrupted)", run.run_id)

    def active_runs(self) -> set[str]:
        return {run.run_id for run in self._runs.values()}

    # -- wiki and export ------------------------------------------------------------

    def _writer(self) -> AnalysisWriter:
        settings = read_settings(self.kb.settings)
        return AnalysisWriter(self.kb, MaterialReader(self.kb, self._text_layer()), settings.language)

    def _cancel_shaping(self, key: tuple[str, str], task: asyncio.Task[_SaveResult]) -> None:
        # A commit must finish its backlink. A shaping turn already unwinding must finish its interrupt.
        if key not in self._committing_saves and not task.cancelling():
            task.cancel()

    async def save_message(self, chat_id: str, message_id: str) -> _SaveResult:
        """The answer as an analysis page; a repeated (also a concurrent) save is 409 ``ALREADY_SAVED``
        naming the page the first one wrote. The notice discloses alternate use and omissions."""
        if self._closing:
            raise ChatConflict("SKAZ is closing. Try again after restart.", "CLOSING")
        key = (chat_id, message_id)
        task = self._saves.get(key)
        first = task is None
        if task is None:
            task = asyncio.create_task(self._save_message(chat_id, message_id))
            self._saves[key] = task

            def settled(done: asyncio.Task[_SaveResult]) -> None:
                self._saves.pop(key)
                if not done.cancelled():
                    error = done.exception()  # the caller may already have left
                    if error is not None and not isinstance(error, KnowledgeError):
                        log.error("Saving chat answer %s failed: %s", message_id, error_note(error))

            task.add_done_callback(settled)
        try:
            result = await asyncio.shield(task)
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current and current.cancelling():
                if first:
                    self._cancel_shaping(key, task)
                raise
            raise ChatConflict("Wiki shaping was cancelled.", "CANCELLED") from None
        if first:
            return result
        raise ChatConflict("This answer is already saved in the wiki.", "ALREADY_SAVED",
                           saved_page_id=result[0])

    async def _shaping_target(
        self, engine_id: EngineId, model: str | None,
    ) -> tuple[AgentEngine, str | None, str]:
        """Resolve one model to pass to the turn and disclose if it shapes the page."""
        registry = self.registry
        use_default = not model or (engine_id == "claude_code" and model == "default")
        view = await registry.require_view(engine_id, refresh=use_default)
        engine = registry.engine(engine_id)
        if not use_default:
            return engine, model, f"{view.name} ({model})"
        # A catalog lists choices. Pin only a current model that the adapter reports and can select.
        current = view.current_model
        if (not current or (engine_id == "claude_code" and current == "default")
                or not any(option.id == current for option in view.models)):
            current = None
        detail = f"reported as {current}" if current else "model not reported"
        return engine, current, f"{view.name} (engine default, {detail})"

    async def _shape_turn(self, engine: AgentEngine, model: str | None, effort: str | None,
                          edit: shaping.AnalysisEdit) -> tuple[str, Failed | None]:
        await self._check_model(engine.id, model, effort)
        turn = AgentTurn(new_id("shape"), (TurnMessage("user", edit.prompt),), shaping.INSTRUCTIONS,
                         tools=None, model=model, effort=effort, response_schema=shaping.SCHEMA)
        try:
            result = await collect(engine.run(turn))
        except asyncio.CancelledError:
            with contextlib.suppress(Exception):
                await engine.interrupt(turn.run_id)
            raise
        except Exception as error:
            raise AnalysisRefused("The agent stopped while shaping the wiki page. Try again.") from error
        return result.text, result.terminal if isinstance(result.terminal, Failed) else None

    async def _shape_analysis(self, chat: Chat, message: Message,
                              edit: shaping.AnalysisEdit) -> tuple[str, str | None]:
        primary = message.engine or chat.engine
        model = message.model if message.engine else chat.model
        effort = message.effort if message.engine else chat.effort
        engine, chat_model, _ = await self._shaping_target(primary, model)
        text, failure = await self._shape_turn(engine, chat_model, effort, edit)
        if failure is None:
            return text, None
        if failure.kind != "limit" or failure.transient:
            raise AnalysisRefused(failure.message)
        settings = await disk_call(read_settings, self.kb.settings)
        alternate = settings.engine or self.registry.default()
        limit = f"Chat model reached its limit. {failure.message}"
        if alternate in await disk_call(read_engine_pauses, self.kb.settings):
            raise ChatConflict(limit + " The wiki agent is paused on a quota limit.", "ENGINE_LIMIT")
        label = f"{ENGINE_NAMES[alternate]} ({settings.model or 'engine default'})"
        try:
            wiki_engine, wiki_model, label = await self._shaping_target(alternate, settings.model)
            if alternate == primary and (not chat_model or not wiki_model or chat_model == wiki_model):
                raise ChatConflict(limit + " No distinct wiki model is available.", "ENGINE_LIMIT")
            text, failure = await self._shape_turn(wiki_engine, wiki_model, settings.effort, edit)
        except ChatConflict:
            raise
        except KnowledgeError as error:
            raise ChatConflict(f"{limit} Wiki LLM {label}: {error.message}", "WIKI_UNAVAILABLE") from error
        if failure is not None:
            code = "ENGINE_LIMIT" if failure.kind == "limit" else "WIKI_UNAVAILABLE"
            raise ChatConflict(f"{limit} Wiki LLM {label}: {failure.message}", code)
        return text, label

    async def _save_message(self, chat_id: str, message_id: str) -> _SaveResult:
        chat = await self._chat(chat_id)
        message = await self._message(chat_id, message_id)
        if message.role != "assistant" or message.state != "done":
            raise ChatConflict("Only a finished answer can be saved to the wiki.", "NOT_FINISHED")
        # A retry after a crash between the page write and backlink finds the original page by id.
        page_id = f"pg-analysis-{message.id}"
        saved = await disk_call(self.kb.page_repo.get, page_id)
        if saved is None and message.saved_page_id and message.saved_page_id != page_id:
            saved = await disk_call(self.kb.page_repo.get, message.saved_page_id)
        if saved is not None:
            if saved.id != message.saved_page_id:
                async with self._parts.hold(message_id):
                    updated = replace(await self._message(chat_id, message_id), saved_page_id=saved.id)
                    await disk_call(self.repo.save_message, updated)
                    self._feed(chat_id).emit("state", updated.id, message=updated)
            raise ChatConflict("This answer is already saved in the wiki.", "ALREADY_SAVED",
                               saved_page_id=saved.id)
        question = await disk_call(self.repo.message, chat_id, message.reply_to or "")
        given = question.input if question is not None else None
        question_text = given.text if given is not None else ""
        edit = await disk_call(self._analysis_edit, question_text, message, given)
        response, alternate = await self._shape_analysis(chat, message, edit)
        try:
            items = edit.apply(response)
        except AnalysisRefused as error:
            if alternate:
                reason = f"Chat model reached its limit. Wiki LLM {alternate}: {error.message}"
                raise AnalysisRefused(reason) from error
            raise
        async with self._parts.hold(message_id):
            latest = await self._message(chat_id, message_id)
            # Page creation and the message backlink settle together even on request cancellation.
            def commit() -> tuple[Message, str, str, str, str | None]:
                with self.kb.writing():
                    writer = self._writer()
                    parts = writer.section_blocks(question_text, items)
                    record = writer.save_blocks([question_text, chat.title], parts, chat_id, page_id=page_id)
                updated = replace(latest, saved_page_id=record.id)
                self.repo.save_message(updated)
                notice = (f"Chat model reached its limit. Shaped with Wiki LLM: {alternate}."
                          if alternate else None)
                warning = " ".join(item for item in (notice, writer.warning) if item)
                return updated, record.id, record.kind, record.title, warning or None

            key = (chat_id, message_id)
            self._committing_saves.add(key)
            try:
                updated, page_id, kind, title, warning = await disk_call(commit)
            finally:
                self._committing_saves.discard(key)
        self._feed(chat_id).emit("state", updated.id, message=updated)
        return page_id, kind, title, warning

    def _analysis_edit(
        self, question: str, message: Message, given: MessageInput | None,
    ) -> shaping.AnalysisEdit:
        writer = self._writer()
        parts = self._legacy_frame_parts(message, given) if given is not None else message.parts
        chunks = writer.chunks(parts)
        # Apply the original instruction and content checks before sending anything to an agent.
        if not writer.section_blocks(question, chunks):
            raise AnalysisRefused(ONLY_UNCITED_DIAGRAMS if writer.left_out_diagrams else NOTHING_TO_SAVE)
        return shaping.AnalysisEdit(chunks)

    def _legacy_frame_parts(self, message: Message, given: MessageInput) -> tuple[Part, ...]:
        """Recover a pre-provenance link only when retained evidence identifies this answer and text span."""
        texts = {i: part for i, part in enumerate(message.parts) if isinstance(part, TextPart)}
        if any(part.frame_citations for part in texts.values()) or not any(
            "[Video frame at " in part.text for part in texts.values()
        ):
            return message.parts
        candidates = (*given.attachments, *(ref.id for ref in given.mentions if ref.type == "material"),
                      given.context.material_id)
        sources = self._sources()
        owned: dict[str, set[tuple[str, int]]] = {}
        for material_id in dict.fromkeys(candidates):
            material = self.kb.material_repo.get(material_id) if material_id else None
            if material is None or material.kind != "video_link":
                continue
            try:
                retained = sources.list_retained_frames(material.id)
            except (KnowledgeError, OSError):
                continue
            for record in retained:
                loc = record.locator
                if ("cited" not in record.retained_because or message.id not in record.citation_refs
                        or loc.kind != "video_frame" or loc.material_id != material.id
                        or loc.timestamp_ms is None or not loc.source_url):
                    continue
                with contextlib.suppress(ValueError):
                    link = frame_citation(loc.source_url, loc.timestamp_ms)
                    owned.setdefault(link, set()).add((material.id, loc.timestamp_ms))

        found: dict[int, list[FrameCitation]] = {}
        for link, origins in owned.items():
            hits = [(i, part.text.count(link)) for i, part in texts.items() if link in part.text]
            if len(origins) != 1 or len(hits) != 1 or hits[0][1] != 1:
                continue
            (material_id, timestamp), = origins
            index, _ = hits[0]
            frame = FrameCitation(material_id, timestamp, link, texts[index].text.index(link))
            found.setdefault(index, []).append(frame)
        parts = list(message.parts)
        for index, frames in found.items():
            ordered = tuple(sorted(frames, key=lambda frame: frame.offset))
            parts[index] = replace(texts[index], frame_citations=ordered)
        return tuple(parts)

    async def save_chat(self, chat_id: str) -> tuple[str, str, str, str | None]:
        chat = await self._chat(chat_id)
        messages = self._live(await disk_call(self.repo.messages, chat_id))
        answers: dict[str, Message] = {}
        for message in messages:
            if message.role == "assistant" and message.state == "done" and message.reply_to:
                answers[message.reply_to] = message  # the latest finished answer to each question
        sections = [Section(message.input.text, answers[message.id].parts) for message in messages
                    if message.role == "user" and message.input is not None and message.id in answers]
        writer = self._writer()
        record = await disk_call(writer.save, [chat.title], sections, chat_id)
        return record.id, record.kind, record.title, writer.warning

    async def export(self, chat_id: str) -> ChatExport:
        chat = await self._chat(chat_id)
        messages = self._live(await disk_call(self.repo.messages, chat_id))
        return await disk_call(export_chat, self.kb, chat, messages, utc_now)

    # -- @-mentions -------------------------------------------------------------------

    def mentions(self, query: str, limit: int = MENTION_LIMIT) -> MentionResults:
        # Every word of the query must be in the name, in any order ("B5 qual" → "B5 · quality check").
        words = name_key(query).split()

        def hit(*names: str | None) -> bool:
            return not words or any(name and all(word in name_key(name) for word in words) for name in names)

        # N4-8: an archived test is hidden from lists, this one too.
        archived = self.study.shelf.archived_ids() if self.study is not None else set()
        pages = [(page.id, page.kind, page.title) for page in self.kb.page_repo.list_all()
                 if page.id not in archived and hit(page.title, page.original, *page.aliases)][:limit]
        materials = [(record.id, record.title) for record in self.kb.materials() if hit(record.title)][:limit]
        chats = [(chat.id, chat.title) for chat in self.repo.list_all() if hit(chat.title)][:limit]
        return MentionResults(tuple(pages), tuple(materials), tuple(chats))


#: The id field of each part kind that can be changed in place (``ChatService.update_part``).
_PART_IDS: dict[type, str] = {MemoryPart: "edit_id", PermissionPart: "permission_id",
                              QuestionPart: "question_id", StudyPart: "study_id", WebSearchPart: "search_id",
                              WikiFixPart: "fix_id", ResearchPart: "permission_id"}



def memory_view(kb: KnowledgeService, part: MemoryPart) -> tuple[str, str]:
    """(skill title, summary) of a «Я» chip as shown. The stored part holds a generic label only (the
    chat database is plain SQLite); the edit's own words come from the «Я» vault — or the generic ones
    once the vault no longer has the edit (trimmed, erased). Blocking: call it off the event loop."""
    if graph_store(kb) is not None:
        return "Me", "Saved to Me"
    try:
        edit = me_store(kb).edit(part.edit_id)
    except MeError:
        return part.skill_title, part.summary
    return edit.skill_title or part.skill_title, edit.summary or part.summary

def _same_part(a: Part, b: Part) -> bool:
    field = _PART_IDS.get(type(a))
    return field is not None and type(a) is type(b) and getattr(a, field) == getattr(b, field)


def _swap_part(parts: Sequence[Part], part: Part) -> tuple[Part, ...]:
    if type(part) not in _PART_IDS:
        raise ValueError(f"A {type(part).__name__} can't be changed in place.")
    return tuple(part if _same_part(old, part) else old for old in parts)


def _outcome(terminal: Completed | Failed | None) -> tuple[MessageState, Failure | None]:
    if isinstance(terminal, Completed):
        return "done", None
    if terminal is None:
        return "failed", Failure("other", NO_TERMINAL)
    retry_at = None
    if terminal.retry_at is not None:
        moment = terminal.retry_at if terminal.retry_at.tzinfo else terminal.retry_at.replace(tzinfo=UTC)
        retry_at = moment.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    failure = Failure(terminal.kind, terminal.message, retry_at, terminal.code)
    if terminal.kind == "cancelled":
        return "cancelled", failure
    if terminal.code is not None and terminal.permanent:
        return "failed", failure
    if terminal.kind in _INTERRUPTING:
        return "interrupted", failure
    return "failed", failure
