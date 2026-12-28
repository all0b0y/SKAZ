"""Issue short-lived, revocable BB MCP grants from durable chat activations."""
from __future__ import annotations

import logging
import re
import secrets
import sqlite3
import threading
import time
from collections import Counter, OrderedDict
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field, replace
from typing import Any

from ...native_io import disk_call
from ..agents.context_parts import ContextKind, add_characters, record_context
from ..agents.library_reads import MAX_LIBRARY_READS
from ..agents.tools import (
    SOURCE_FILTER,
    TOOL_NAMES,
    AsyncHandler,
    ResultNarrowing,
    SkazTool,
    ToolContext,
    ToolInputError,
    ToolRegistry,
)
from ..api.schemas_chats import KbMessageInput
from ..chats.model import MessageInput
from ..chats.wiki_fix import FIX_TOOL
from ..errors import KnowledgeError, LibraryUnavailable, NotFound
from ..me.prompt import EDIT_TOOL
from ..memory.switch import MemoryAccess, memory_access
from ..permissions.ask_tool import ASK_TOOL
from ..permissions.source_scope import Narrowing, SourceScope, refuse_args
from ..permissions.store import RunRef
from ..permissions.web_read import WEB_READ_TOOL, WebReadArgs
from ..permissions.web_tool import WEB_TOOL
from ..permissions.wiki_tools import WIKI_TOOL_NAMES
from ..research.collect import Evidence
from ..research.intent import SEARCH_FIELDS, UNFAMILIAR, Grounds, ResearchPlan, plan, vocabulary
from ..research.intent import refusal as search_refusal
from ..service import KnowledgeService
from ..skills import SKILL_READER
from ..study.checks import Dropped
from ..study.tools import BB_STUDY_TOOL_NAMES
from .bb_adoptions import active_library_id
from .bb_bindings import _ENGINES, BbBindingConflict, BbChatBindings, ResolvedBinding
from .bb_calculation import CALCULATE, calculation_tool
from .bb_explore import EXPLORE_TOOLS, MAIN_TOOLS, SPECIALIST_TOOLS
from .bb_files import READ_FILE, read_file_tool
from .bb_history import CHAT_HISTORY, chat_history_tool, history_enabled
from .bb_me import BbMeEdits
from .bb_models import BbActivate, BbBinding, BbCheckDispatch, BbRevoke, BbThread
from .bb_plan import PLAN, PLANNERS
from .bb_setup_mode import SetupMode, SetupReadArgs
from .bb_study_access import study_scope, visible_page
from .bb_turns import cancel_input, guard_dispatch, materialize_profile
from .server import McpServer, _bearer
from .tokens import McpRunScope, McpTokens

GRANT_TTL_S = 20 * 60
#: Allowance for refused searches of one answer. A presumed value costs twice an unfamiliar word.
REFUSED_SEARCHES = 4
EARLIER_QUESTIONS = 6
_ATTACHED = re.compile(
    r'<untrusted-data label="(?:attached|mentioned) (?:material|file)[^"]*">\n(.*?)\n</untrusted-data>',
    re.DOTALL)
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class BbGrant:
    binding: BbBinding
    activation_id: str
    expires_at_ms: int
    grant: str = field(repr=False)
    dispatch_key: str = field(repr=False)
    #: A chat over the whole library: only its session holds the wiki edit tools and the folder inventory.
    library_wide: bool = True
    instructions: str = field(default="", repr=False)


@dataclass(frozen=True)
class ProductAccess:
    run_id: str
    message_id: str
    sources: SourceScope | None


@dataclass(frozen=True)
class _Session:
    thread: BbThread
    activation_id: str
    expires_at_ms: int
    grant: str = field(repr=False)
    dispatch_key: str = field(repr=False)
    instruction_characters: int = 0
    message_id: str | None = None


def _wall_time_ms() -> int:
    return time.time_ns() // 1_000_000


def _strings(data: object) -> Iterator[str]:
    """The words of an attached passage or selection, without its addresses."""
    if isinstance(data, Mapping):
        for key, value in data.items():
            if key not in ("id", "type", "source", "kind", "message_id", "block_id", "intent"):
                yield from _strings(value)
    elif isinstance(data, (list, tuple)):
        for value in data:
            yield from _strings(value)
    elif isinstance(data, str):
        yield data


@dataclass
class _Turn:
    key: tuple[object, ...]
    binding: ResolvedBinding
    ref: RunRef
    given: KbMessageInput | None
    earlier: list[str] | None = None
    task: ResearchPlan | None = None


class BbChatMcp:
    def __init__(self, kb: KnowledgeService, *, port: int, ttl_s: float = GRANT_TTL_S,
                 clock_ms: Callable[[], int] = _wall_time_ms) -> None:
        self.bindings = BbChatBindings(kb)
        self.port = port
        self._ttl_ms = int(ttl_s * 1000)
        self._clock_ms = clock_ms
        self._lock = threading.RLock()
        self._sessions: dict[str, _Session] = {}
        self._turns: dict[str, _Turn] = {}
        # Compose precedes queuing. Count only receipts that actually dispatch. No message bodies
        # or instructions are retained, and abandoned queues cannot grow this cache indefinitely.
        self._turn_sizes: OrderedDict[tuple[str, str], Counter[ContextKind] | None] = OrderedDict()
        self._profile_sizes: dict[tuple[str, str], int] = {}
        self._rejected_searches: Counter[str] = Counter()
        # What SKAZ itself read before the answer began, as words and ids. The same limits as above.
        self._prepared: OrderedDict[tuple[str, str], tuple[frozenset[str], frozenset[str]]] = OrderedDict()
        self._tokens = McpTokens(ttl_s=ttl_s, prefix="")
        self._wiki_tools: frozenset[str] = frozenset()
        self._wiki_fix_tools: frozenset[str] = frozenset()
        self._web_tools: frozenset[str] = frozenset()
        self._me_tools: frozenset[str] = frozenset()
        self._question_tools: frozenset[str] = frozenset()
        self._study_tools: frozenset[str] = frozenset()
        self._external_tools: frozenset[str] = frozenset()
        self._explore_tools: frozenset[str] = frozenset()
        self._on_forget: list[Callable[[str], None]] = []
        self.product_ended: Callable[[str, str | None, tuple[str, ...]], None] | None = None
        self._files_used = False
        #: Closes the user's data to an answer that installs or connects something.
        self.setup = SetupMode(kb, question=self._setup_input, earlier=self._earlier)
        registry = ToolRegistry(kb)
        registry.add((PLAN, calculation_tool(self.turn_ref), read_file_tool(kb, self.turn_ref),
                      chat_history_tool(kb, self.wiki_ref)))
        registry.scope = self._tool_scope
        registry.check_result = self._check_result
        registry.current_message = self._current_message
        registry.count_context = self._count_tool_context
        registry.library_reads.persistent = self._reserve_read
        self.server = McpServer(registry, self._tokens)

    def first_file(self) -> bool:
        """Old chat files are looked for once per start, when files are used at all."""
        with self._lock:
            first, self._files_used = not self._files_used, True
            return first

    def register_wiki_tools(self, tools: tuple[SkazTool, ...]) -> None:
        names = frozenset(tool.name for tool in tools)
        if names != frozenset(WIKI_TOOL_NAMES):
            raise ValueError("The BB wiki tool set does not match the reviewed write tools.")
        self.server.registry.add(tools)
        self._wiki_tools = names

    def register_wiki_fix(self, tool: SkazTool) -> None:
        if tool.name != FIX_TOOL:
            raise ValueError("The BB Wiki fix tool does not match the reviewed proposal.")
        self.server.registry.add((tool,))
        self._wiki_fix_tools = frozenset({tool.name})

    def register_web_tools(self, search: SkazTool, read: SkazTool) -> None:
        if (search.name, read.name) != (WEB_TOOL, WEB_READ_TOOL):
            raise ValueError("The BB web tool set does not match the approved search tools.")
        args = SetupReadArgs if read.args is WebReadArgs else read.args
        self.server.registry.add((search, replace(read, args=args, run=self._setup_reading(read))))
        self._web_tools = frozenset({search.name, read.name})

    def _setup_reading(self, usual: SkazTool) -> AsyncHandler:
        """One tool for the agent. A setup answer reads links it was given, not only search results."""
        async def run(context: ToolContext | None, args: Any) -> dict[str, Any]:
            assert usual.run is not None
            if context is None:
                return await usual.run(context, args)
            try:
                page = await self.setup.read(context.run_id, args)
            except KnowledgeError as error:
                raise ToolInputError(error.message) from error
            if page is None and isinstance(args, SetupReadArgs) and (args.follow or args.find):
                raise ToolInputError("This reader supports find and follow only during setup.")
            return page if page is not None else await usual.run(context, args)

        return run

    def register_science_tool(self, tool: SkazTool) -> None:
        if tool.name != "skaz_science_search":
            raise ValueError("Unexpected scholarly search tool.")
        self.server.registry.add((tool,))
        self._web_tools = self._web_tools | {tool.name}

    @property
    def has_science_tool(self) -> bool:
        return "skaz_science_search" in self._web_tools

    def register_explore_tools(self, tools: tuple[SkazTool, ...]) -> None:
        names = frozenset(tool.name for tool in tools)
        if names != EXPLORE_TOOLS:
            raise ValueError("The Explore tool set does not match the reviewed tools.")
        self.server.registry.add(tools)
        self._explore_tools = names

    def register_ask_tool(self, tool: SkazTool) -> None:
        if tool.name != ASK_TOOL:
            raise ValueError("Unexpected BB question tool.")
        self.server.registry.add((tool,))
        self._question_tools = frozenset({tool.name})

    def register_study_tools(self, tools: tuple[SkazTool, ...]) -> None:
        names = frozenset(tool.name for tool in tools)
        if names != frozenset(BB_STUDY_TOOL_NAMES):
            raise ValueError("The BB study tool set does not match the study tools.")
        self.server.registry.add(tools)
        self._study_tools = names

    def for_chat(self, chat_id: str) -> SourceScope:
        """Keep the caller's own grant even if the next turn starts while Study reads history."""
        scope = SOURCE_FILTER.get()
        if not isinstance(scope, SourceScope):
            raise ToolInputError("This chat turn has ended.")
        return scope

    def _current_turn(self, run_id: str) -> _Turn | None:
        with self._lock:
            call = ToolContext(run_id, message_id=self._current_message(run_id))
            if self._active(run_id, call=call) is None:
                return None
            return self._turns.get(run_id)

    def turn_ref(self, activation_id: str) -> RunRef | None:
        """Identify one immutable receipt even when the activation serves many turns."""
        turn = self._current_turn(activation_id)
        return turn.ref if turn else None

    def _setup_input(self, run_id: str) -> tuple[RunRef, KbMessageInput] | None:
        turn = self._current_turn(run_id)
        if not turn or not turn.given or turn.binding.binding.scope.kind in ("topic", "explore"):
            return None
        return turn.ref, turn.given

    def turn_request(self, ref: RunRef) -> str | None:
        given = self._turn_input(ref)
        return given.text if given else None

    def _turn_input(self, ref: RunRef) -> KbMessageInput | None:
        turn = self._current_turn(ref.run_id)
        return turn.given if turn and turn.ref == ref else None

    def _earlier(self, ref: RunRef) -> list[str]:
        with self._lock:
            turn = self._turns.get(ref.run_id)
            if not turn or turn.ref != ref:
                return []
            if turn.earlier is None:
                turn.earlier = self._load_earlier(ref)
            return turn.earlier

    def _load_earlier(self, ref: RunRef) -> list[str]:
        with self.bindings.kb.db.read() as connection:
            rows = connection.execute(
                "SELECT user_input FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id != ? "
                "AND dispatched_at IS NOT NULL AND user_input != '{}' ORDER BY id DESC LIMIT ?",
                (ref.chat_id, ref.message_id, EARLIER_QUESTIONS),
            ).fetchall()
        return [KbMessageInput.model_validate_json(row["user_input"]).text for row in rows]

    def setup_turn(self, ref: RunRef) -> MessageInput | None:
        """The message a skill or connection is requested in. ``None`` once the turn is over."""
        turn = self.turn_ref(ref.run_id)
        given = self._turn_input(turn) if turn and turn.chat_id == ref.chat_id else None
        return MessageInput(text=given.text, attachments=tuple(given.attachments)) if given else None

    def setup_earlier(self, ref: RunRef) -> list[str]:
        turn = self.turn_ref(ref.run_id)
        return self._earlier(turn) if turn and turn.chat_id == ref.chat_id else []

    def _grounds(self, ref: RunRef, given: KbMessageInput) -> Grounds:
        """The user's side of the conversation plus the sources of this answer. Never earlier answers."""
        # A guess set aside in an earlier question must not come back as its subject.
        earlier = (plan(text).question for text in self._earlier(ref))
        attached = given.model_dump(include={"quotes", "mentions", "selection"})
        key = ref.chat_id, ref.message_id.lower()
        words, materials = self._prepared.get(key, (frozenset(), frozenset()))
        read, found = self.server.registry.research.grounds(ref.run_id)
        chosen = {*given.attachments, *(ref.id for ref in given.mentions if ref.type == "material")}
        return Grounds(" ".join(_strings(attached)), " ".join(earlier), words | read,
                       materials | found | chosen)

    def register_me_tool(self, tool: SkazTool) -> None:
        if tool.name not in (EDIT_TOOL, "skaz_me_search"):
            raise ValueError("The BB Me tool does not match its consent contract.")
        self.server.registry.add((tool,))
        self._me_tools = self._me_tools | {tool.name}

    def register_external_tools(self, tools: tuple[SkazTool, ...]) -> None:
        names = frozenset(tool.name for tool in tools)
        if names != frozenset({"skaz_mcp_list", "skaz_mcp_call", "skaz_mcp_propose",
                               "skaz_skill_install", SKILL_READER}):
            raise ValueError("The BB external tool set does not match the approved tools.")
        self.server.registry.add(tools)
        self._external_tools = names

    def owns_activation(self, activation_id: str, chat_id: str) -> bool:
        with self.bindings.kb.db.read() as connection:
            return connection.execute(
                "SELECT 1 FROM bb_chat_activations WHERE id = ? AND chat_id = ?", (activation_id, chat_id),
            ).fetchone() is not None

    def product_access(self, chat_id: str) -> ProductAccess | None:
        """Activation replaces the previous session of this chat. Check it once for a list page."""
        with self._lock:
            session = next((s for s in self._sessions.values() if s.thread.chat_id == chat_id), None)
            if session is None:
                return None
            resolved = self._active(session.activation_id)
            if resolved is None:
                return None
            return ProductAccess(session.activation_id, session.message_id or session.activation_id,
                                 resolved.sources)

    def product_ref(self, activation_id: str, *, full_scope: bool = False) -> RunRef | None:
        resolved = self._active(activation_id)
        if resolved is None or (full_scope and resolved.sources is not None):
            return None
        binding = resolved.binding
        return RunRef(activation_id, binding.chat_id, activation_id, _ENGINES[binding.provider_id])

    def wiki_fix_ref(self, activation_id: str, page_id: str) -> RunRef | None:
        resolved = self._active(activation_id)
        if resolved is None:
            return None
        if resolved.sources is not None and not resolved.sources.allows(page_id):
            return None
        binding = resolved.binding
        return RunRef(activation_id, binding.chat_id, activation_id, _ENGINES[binding.provider_id])

    def wiki_ref(self, activation_id: str) -> RunRef | None:
        return self.product_ref(activation_id, full_scope=True)

    def _obtain_activation(self, connection: sqlite3.Connection, request: BbActivate,
                           bound: ResolvedBinding, now: int) -> tuple[str, int]:
        if request.expected_scope_revision not in (None, bound.binding.scope_revision):
            raise BbBindingConflict("BB_SCOPE_CHANGED")
        prior = connection.execute(
            "SELECT id, scope_revision, source_snapshot, expires_at_ms, revoked FROM bb_chat_activations "
            "WHERE chat_id = ? AND request_id = ?", (request.chat_id, request.request_id),
        ).fetchone()
        if prior is not None:
            if (prior["revoked"] or prior["expires_at_ms"] <= now
                    or bound.at_grant(connection, prior) is None):
                raise BbBindingConflict("BB_ACTIVATION_STALE")
            expires = int(prior["expires_at_ms"])
            if expires - now < self._ttl_ms // 2:
                expires = now + self._ttl_ms
                connection.execute("UPDATE bb_chat_activations SET expires_at_ms = ? WHERE id = ?",
                                   (expires, prior["id"]))
                self._tokens.extend_run(str(prior["id"]))
            return str(prior["id"]), expires
        active = connection.execute(
            "SELECT id, scope_revision, source_snapshot, expires_at_ms FROM bb_chat_activations "
            "WHERE chat_id = ? AND revoked = 0", (request.chat_id,),
        ).fetchone()
        if active is not None:
            if (
                not request.replace_active
                and active["scope_revision"] == bound.grant_revision
                and (granted := bound.at_grant(connection, active)) is not None
                and granted.snapshot == bound.snapshot
                and active["expires_at_ms"] > now
            ):
                # A settings refresh may have a fresh request id. Independent simultaneous
                # activations with unchanged tools still compete for the single grant.
                live = self._sessions.get(active["id"])
                old = self._tokens.resolve(live.grant) if live else None
                if old and old.tools != self._granted(granted) and not request.dispatch_message_id:
                    return str(active["id"]), int(active["expires_at_ms"])
                raise BbBindingConflict("BB_ACTIVATION_ACTIVE")
            connection.execute("UPDATE bb_chat_activations SET revoked = 1 WHERE id = ?", (active["id"],))
        activation_id = secrets.token_urlsafe(24)
        expires = now + self._ttl_ms
        receipt = connection.execute(
            "SELECT scope_revision, source_snapshot FROM bb_chat_turn_inputs "
            "WHERE chat_id=? AND request_id=?",
            (request.chat_id, request.request_id),
        ).fetchone()
        if receipt and bound.at_grant(connection, receipt) is None:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
        connection.execute(
            "INSERT INTO bb_chat_activations "
            "(id, chat_id, request_id, scope_revision, expires_at_ms, source_snapshot) "
            "VALUES (?, ?, ?, ?, ?, ?)", (activation_id, request.chat_id, request.request_id,
                                         receipt["scope_revision"] if receipt else bound.grant_revision,
                                         expires, receipt["source_snapshot"] if receipt else
                                         bound.snapshot_key(connection)),
        )
        return activation_id, expires

    def _granted(self, bound: ResolvedBinding) -> frozenset[str]:
        """The tools of a chat. The server refuses every other name, whatever the agent asks for."""
        kind = bound.binding.scope.kind
        always = self._me_tools | self._question_tools | {CALCULATE}
        if PLANNERS[bound.binding.provider_id] == PLAN.name:
            always |= {PLAN.name}
        history: frozenset[str] = frozenset()
        if bound.sources is None and history_enabled(self.bindings.kb):
            history = frozenset({CHAT_HISTORY})
        if kind == "topic":
            return always | SPECIALIST_TOOLS
        if kind == "explore":
            return always | MAIN_TOOLS | history
        names = (always | frozenset(TOOL_NAMES) | {READ_FILE} | self._web_tools | self._wiki_fix_tools
                 | self._study_tools | self._external_tools)
        # The existing folder inventory is library-wide metadata. Restricted
        # chats use the scoped material/wiki inventory instead.
        if bound.sources is not None:
            return names - {"skaz_list_folders"}
        return names | self._wiki_tools | history

    def activate(self, request: BbActivate, *,
                 instructions: Callable[[ResolvedBinding], str] | None = None) -> BbGrant:
        now = self._clock_ms()
        with self._lock:
            kb = self.bindings.kb
            with memory_access(kb, protect=True) as access, kb.db.write() as connection:
                bound = self.bindings.resolve(connection, request)
                if bound.binding.continuation_leaf_id:
                    raise BbBindingConflict("BB_ACTIVATION_STALE")
                activation_id, expires = self._obtain_activation(connection, request, bound, now)
                # An activation retry (including after restart) must advertise only the original
                # tool privileges. A queued dispatch has its own, possibly narrower, receipt.
                grant = connection.execute(
                    "SELECT scope_revision, source_snapshot FROM bb_chat_turn_inputs "
                    "WHERE chat_id=? AND request_id=?", (request.chat_id, request.dispatch_message_id),
                ).fetchone() if request.dispatch_message_id is not None else None
                if grant is None:
                    grant = connection.execute(
                        "SELECT scope_revision, source_snapshot FROM bb_chat_activations WHERE id=?",
                        (activation_id,),
                    ).fetchone()
                granted = bound.at_grant(connection, grant)
                if granted is None:
                    raise BbBindingConflict("BB_SCOPE_CHANGED")
                bound = granted
                scope = McpRunScope(activation_id, self._granted(bound))
                prompt = instructions(bound) if instructions else ""
                if request.dispatch_message_id is not None:
                    self._dispatch(connection, activation_id, request.dispatch_message_id, now,
                                   len(prompt), access, acknowledged=True)
                # Restore the receipt as well as the deadline on a retry or backend restart.
                expires, message_id = connection.execute(
                    "SELECT expires_at_ms, read_message_id FROM bb_chat_activations WHERE id = ?",
                    (activation_id,),
                ).fetchone()
            if request.dispatch_message_id:
                self.bindings.deliveries.dispatched(request.chat_id, request.dispatch_message_id)
            for session in tuple(self._sessions.values()):
                replaced = (session.thread.chat_id == request.chat_id
                            and session.activation_id != activation_id)
                if replaced or session.expires_at_ms <= now:
                    self._forget(session.activation_id)
            live = self._sessions.get(activation_id)
            if live is None or not self._tokens.refresh_tools(live.grant, scope):
                self.server.revoke_run(activation_id)
                token = self.server.issue_mcp_token(scope)
                thread = BbThread(**{name: getattr(request, name) for name in BbThread.model_fields})
                live = _Session(thread, activation_id, expires, token, secrets.token_urlsafe(32))
            self._sessions[activation_id] = replace(
                live, expires_at_ms=expires, instruction_characters=len(prompt), message_id=message_id,
            )
            return BbGrant(
                bound.binding, activation_id, expires, live.grant, live.dispatch_key,
                library_wide=bound.sources is None, instructions=prompt,
            )

    def on_forget(self, callback: Callable[[str], None]) -> None:
        self._on_forget.append(callback)

    def _forget(self, activation_id: str) -> None:
        self._turns.pop(activation_id, None)
        session = self._sessions.pop(activation_id, None)
        if session and self.product_ended:
            self.product_ended(session.thread.chat_id, session.message_id or activation_id, ())
        self._rejected_searches.pop(activation_id, None)
        self.setup.forget(activation_id)
        self.server.revoke_run(activation_id)
        for callback in list(self._on_forget):
            callback(activation_id)

    def forget_chat(self, chat_id: str) -> None:
        with self._lock:
            self.bindings.deliveries.forget(chat_id)
            for key in tuple(self._turn_sizes):
                if key[0] == chat_id:
                    del self._turn_sizes[key]
                    self._profile_sizes.pop(key, None)
            for key in tuple(self._prepared):
                if key[0] == chat_id:
                    del self._prepared[key]
            for session in tuple(self._sessions.values()):
                if session.thread.chat_id == chat_id:
                    self._forget(session.activation_id)

    def revoke(self, request: BbRevoke) -> None:
        with self._lock:
            with self.bindings.kb.db.write() as connection:
                self.bindings.matching_row(connection, request)
                found = connection.execute(
                    "SELECT 1 FROM bb_chat_activations WHERE id = ? AND chat_id = ?",
                    (request.activation_id, request.chat_id),
                ).fetchone()
                if found is None:
                    raise NotFound("BB chat activation was not found.")
                connection.execute("UPDATE bb_chat_activations SET revoked = 1 WHERE id = ?",
                                   (request.activation_id,))
            self._forget(request.activation_id)

    def _current_message(self, activation_id: str) -> str | None:
        # An immutable session snapshot before the tool's first await. SQLite confirms it on admission.
        session = self._sessions.get(activation_id)
        return session.message_id if session else None

    def _call_chat(self, connection: sqlite3.Connection, context: ToolContext) -> str | None:
        # Clients predating saved turns use the activation or a bare receipt as their message.
        # A new grant alone must not reopen a chat that already dispatched a saved turn.
        row = connection.execute(
            "SELECT a.chat_id FROM bb_chat_activations a LEFT JOIN bb_chat_turn_inputs t "
            "ON t.chat_id = a.chat_id AND t.request_id = a.read_message_id "
            "WHERE a.id = ? AND a.read_message_id IS ? AND a.revoked = 0 AND a.expires_at_ms > ? "
            "AND t.answer_id IS NULL AND (t.dispatched_at IS NOT NULL OR "
            "(t.request_id IS NULL AND NOT EXISTS (SELECT 1 FROM bb_chat_turn_inputs "
            "WHERE chat_id = a.chat_id AND dispatched_at IS NOT NULL)))",
            (context.run_id, context.message_id, self._clock_ms()),
        ).fetchone()
        return str(row[0]) if row else None

    def _active(self, activation_id: str, *, thread_id: str | None = None,
                call: ToolContext | None = None) -> ResolvedBinding | None:
        with self._lock:
            session = self._sessions.get(activation_id)
            if session is None or (thread_id is not None and session.thread.thread_id != thread_id):
                return None
            if self._clock_ms() >= session.expires_at_ms:
                self._forget(activation_id)
                return None
            try:
                with self.bindings.kb.db.read() as connection:
                    # Always check the live receipt, revocation and deadline. Scope changes (including
                    # direct SQL edits) advance a transactional revision even within the same turn.
                    active = connection.execute(
                        "SELECT a.chat_id,a.read_message_id,a.scope_revision,a.source_snapshot,"
                        "r.authority,s.revision,t.id,t.request_id,t.answer_id,t.dispatched_at "
                        "FROM bb_chat_activations a CROSS JOIN chat_context_revision r "
                        "CROSS JOIN search_revision s LEFT JOIN bb_chat_turn_inputs t "
                        "ON t.chat_id=a.chat_id AND t.request_id=a.read_message_id "
                        "WHERE a.id=? AND a.revoked=0 AND a.expires_at_ms>?",
                        (activation_id, self._clock_ms()),
                    ).fetchone()
                    if active is not None and active["chat_id"] == session.thread.chat_id:
                        if call is not None:
                            if (active["read_message_id"] != call.message_id
                                    or active["answer_id"] is not None):
                                return None
                            if not active["dispatched_at"] and self._call_chat(connection, call) is None:
                                return None
                        key = (*active, active_library_id(self.bindings.kb))
                        cached = self._turns.get(activation_id)
                        if cached and cached.key == key:
                            return cached.binding
                        resolved = self.bindings.resolve(connection, session.thread)
                        if (granted := resolved.at_grant(connection, active)) is not None:
                            binding = granted.binding
                            message = active["request_id"] or active["read_message_id"] or activation_id
                            ref = RunRef(activation_id, binding.chat_id, message,
                                         _ENGINES[binding.provider_id])
                            given = None
                            if active["dispatched_at"] and active["answer_id"] is None:
                                saved = connection.execute(
                                    "SELECT user_input FROM bb_chat_turn_inputs WHERE id=?", (active["id"],)
                                ).fetchone()
                                given = KbMessageInput.model_validate_json(saved[0])
                            if cached and cached.given != given:
                                self.setup.forget(activation_id)
                            self._turns[activation_id] = _Turn(key, granted, ref, given)
                            return granted
            except (BbBindingConflict, NotFound, LibraryUnavailable):
                pass
            self._forget(activation_id)
            return None

    def authorize(self, thread_id: str, headers: Mapping[str, str]) -> bool:
        token = _bearer(headers.get("authorization"))
        if token is None or len(token) != 43:
            return False
        scope = self._tokens.resolve(token)
        return scope is not None and self._active(scope.run_id, thread_id=thread_id) is not None

    def prepare_context(self, chat_id: str, message_id: str, counts: Counter[ContextKind]) -> None:
        with self._lock:
            key = chat_id, message_id.lower()
            if key not in self._turn_sizes or self._turn_sizes[key] is not None:
                self._turn_sizes[key] = counts
                self._profile_sizes.pop(key, None)
                self._turn_sizes.move_to_end(key)
            if len(self._turn_sizes) > 512:
                oldest, _ = self._turn_sizes.popitem(last=False)
                self._profile_sizes.pop(oldest, None)

    def prepare_evidence(self, chat_id: str, message_id: str, notes: str, evidence: Evidence | None) -> None:
        """Everything the agent is given to read with the question counts as read, attachments included."""
        texts = _ATTACHED.findall(notes)
        if evidence is not None:
            texts.extend(text for p in evidence.passages if p.rank < 2 for text in (p.title, p.text))
        with self._lock:
            key = chat_id, message_id.lower()
            self._prepared[key] = (frozenset(vocabulary(texts)),
                                   frozenset(evidence.read if evidence is not None else ()))
            self._prepared.move_to_end(key)
            if len(self._prepared) > 64:
                self._prepared.popitem(last=False)

    def cancel_queued(self, request: BbCheckDispatch) -> None:
        with self._lock:
            if cancel_input(self.bindings, request):
                self.bindings.deliveries.forget(request.chat_id, request.request_id)
                key = request.chat_id, request.request_id.lower()
                self._turn_sizes.pop(key, None)
                self._profile_sizes.pop(key, None)
                self._prepared.pop(key, None)

    def _dispatch_session(self, thread_id: str, headers: Mapping[str, str]) -> _Session | None:
        """Only the BB dispatch hook gets this second credential. MCP clients cannot select a budget."""
        token = _bearer(headers.get("authorization"))
        proof = headers.get("x-skaz-dispatch-key", "")
        if not token or len(token) != 43 or len(proof) != 43 or not proof.isascii():
            return None
        scope = self._tokens.resolve(token)
        with self._lock:
            session = self._sessions.get(scope.run_id) if scope else None
            if session is None or not secrets.compare_digest(session.dispatch_key, proof):
                return None
            if self._active(session.activation_id, thread_id=thread_id) is None:
                return None
            return session

    def release_profile(self, thread: BbThread, message_id: str, me: BbMeEdits | None) -> str:
        with self._lock:
            text = materialize_profile(self.bindings, thread, message_id, me)
            key = thread.chat_id, message_id.lower()
            if self._turn_sizes.get(key) is not None:
                self._profile_sizes[key] = len(text)
            return text

    def queued_profile(self, thread_id: str, headers: Mapping[str, str], message_id: str,
                       me: BbMeEdits | None) -> str | None:
        with self._lock:
            active = self._dispatch_session(thread_id, headers)
            return self.release_profile(active.thread, message_id, me) if active else None

    def dispatch_message(self, thread_id: str, headers: Mapping[str, str], message_id: str) -> bool:
        with self._lock:
            session = self._dispatch_session(thread_id, headers)
            if session is None:
                return False
            kb = self.bindings.kb
            with memory_access(kb, protect=True) as access, kb.db.write() as connection:
                sent = self._dispatch(connection, session.activation_id, message_id, self._clock_ms(),
                                      session.instruction_characters, access,
                                      payload_hash=headers.get("x-skaz-profile-hash"))
            if sent:
                self.bindings.deliveries.dispatched(session.thread.chat_id, message_id)
            return sent

    def _dispatch(self, connection: sqlite3.Connection, activation_id: str, message_id: str,
                  now: int, instruction_characters: int, access: MemoryAccess, *,
                  payload_hash: str | None = None, acknowledged: bool = False) -> bool:
        # Reusing a grant for a new message invalidates the old tools' in-flight research leases.
        # A retry for the same receipt keeps both the notes and its durable library budget.
        row = connection.execute(
            "SELECT chat_id, read_message_id, scope_revision, source_snapshot FROM bb_chat_activations "
            "WHERE id = ? AND revoked = 0 AND expires_at_ms > ?", (activation_id, now),
        ).fetchone()
        if row is None:
            return False
        bound = self.bindings.resolve_chat(row["chat_id"])
        if bound.at_grant(connection, row) is None:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
        guard_dispatch(connection, self.bindings, row["chat_id"], message_id, bound, access,
                       start=True, payload_hash=payload_hash, acknowledged=acknowledged)
        if row["read_message_id"] != message_id:
            chat_id = row["chat_id"]
            # A timed-out question stays actionable until a new message actually dispatches.
            # Merely composing, queueing or failing to deliver must leave its card intact.
            cancelled = connection.execute(
                "UPDATE agent_questions SET status = 'cancelled' WHERE chat_id = ? AND status = 'superseded' "
                "AND run_id IN (SELECT id FROM bb_chat_activations WHERE chat_id = ?) RETURNING id",
                (chat_id, chat_id),
            ).fetchall()
            if self.product_ended and (row["read_message_id"] or cancelled):
                self.product_ended(chat_id, row["read_message_id"], tuple(item[0] for item in cancelled))
            key = chat_id, message_id.lower()
            counts = self._turn_sizes.get(key) or Counter()
            if size := self._profile_sizes.pop(key, 0):
                counts["skills"] += size
            if counts:
                self._turn_sizes[key] = None  # previously dispatched, including after a repeated compose
            try:
                # Session instructions belong to the BB thread. Renewing its grant or sending a
                # queued follow-up does not send a second copy of that fixed prompt.
                if row["read_message_id"] is None and not connection.execute(
                    "SELECT 1 FROM bb_chat_activations "
                    "WHERE chat_id = ? AND read_message_id IS NOT NULL LIMIT 1",
                    (chat_id,),
                ).fetchone():
                    counts["skills"] += instruction_characters
                add_characters(connection, chat_id, counts)
            except sqlite3.Error:
                log.warning("Could not save BB instruction counts.")
            expires = now + self._ttl_ms
            # A new receipt advances the grant. Retrying the same one never refreshes its sources.
            receipt = connection.execute(
                "SELECT scope_revision, source_snapshot FROM bb_chat_turn_inputs "
                "WHERE chat_id = ? AND request_id = ?", (chat_id, message_id),
            ).fetchone()
            connection.execute(
                "UPDATE bb_chat_activations SET read_message_id = ?, expires_at_ms = ?, "
                "scope_revision = ?, source_snapshot = ? WHERE id = ?",
                (message_id, expires, receipt["scope_revision"] if receipt else bound.grant_revision,
                 receipt["source_snapshot"] if receipt else bound.snapshot_key(connection), activation_id),
            )
            session = self._sessions.get(activation_id)
            if session is not None:
                self._sessions[activation_id] = replace(session, expires_at_ms=expires, message_id=message_id)
            self._tokens.extend_run(activation_id)
            self._tokens.reset_run_calls(activation_id)
            self._turns.pop(activation_id, None)
            self._rejected_searches.pop(activation_id, None)
            self.server.calculations.end_turn(activation_id)
            self.server.registry.research.forget(activation_id)
        return True

    async def _count_tool_context(self, run_id: str, kind: ContextKind, characters: int) -> None:
        def save() -> None:
            ref = self.product_ref(run_id)
            if ref is not None:
                record_context(self.bindings.kb.db, ref.chat_id, {kind: characters})

        await disk_call(save)

    async def _reserve_read(self, context: ToolContext) -> int | None:
        # A grant may span multiple messages. The receipt survives reconnects, including
        # after expiry. A client without receipts uses the activation as its unit of work.
        def reserve() -> int | None:
            with self.bindings.kb.db.write() as connection:
                chat_id = self._call_chat(connection, context)
                if chat_id is None:
                    return None
                row = connection.execute(
                    "INSERT INTO bb_chat_read_counts(chat_id, message_id, reads) VALUES (?, ?, 1) "
                    "ON CONFLICT(chat_id, message_id) DO UPDATE SET reads = reads + 1 WHERE reads < ? "
                    "RETURNING reads", (chat_id, context.message_id or context.run_id, MAX_LIBRARY_READS),
                ).fetchone()
                return int(row[0]) if row else 0

        try:
            return await disk_call(reserve)
        except (LibraryUnavailable, sqlite3.Error):
            return None

    def _check_search(self, run_id: str, name: str, args: Any) -> str | None:
        # Serialise the final check with dispatch. Retrying a receipt cannot renew
        # this allowance, nor can switching from local search to a different route.
        with self._lock:
            current = self._current_turn(run_id)
            if not current or not current.given:
                return "RESEARCH_INACTIVE: search requires an active question. Do not retry elsewhere."
            turn, given = current.ref, current.given
            if current.task is None:
                current.task = plan(given.text)
            task = current.task
            stopped = self._rejected_searches[run_id] >= REFUSED_SEARCHES
            folder = getattr(args, "folder", None)
            selected = self.bindings.kb.folder_repo.get(folder) if folder and not stopped else None
            error = None if stopped else search_refusal(
                task, name, args, self._grounds(turn, given), folder_name=selected.name if selected else None,
            )
            if not stopped and error is None:
                return None
            if error is not None:
                if task.independent:
                    self._rejected_searches[run_id] += 1 if error.startswith(UNFAMILIAR) else 2
                log.info("RESEARCH_REFUSED route=%s used=%d", name, self._rejected_searches[run_id])
                if self._rejected_searches[run_id] < REFUSED_SEARCHES:
                    return "RESEARCH_REFUSED: " + error
            return ("RESEARCH_LIMIT: stop searching. Report only supported results and the missing evidence. "
                    "Do not switch channels or retry.")

    async def _check_result(self, context: ToolContext, scope: object) -> bool:
        current = await disk_call(self._active, context.run_id, call=context)
        if current is None:
            return False
        if current.sources is None:
            return True
        # Study can further narrow its selected pages. The original grant may never widen.
        return isinstance(scope, SourceScope) and scope.only == current.sources.only and (
            current.sources.excluded <= scope.excluded)

    async def _tool_scope(self, name: str, args: Any,
                          context: ToolContext | None) -> tuple[str | None, ResultNarrowing | None]:
        if context is None:
            return "The BB MCP grant is unavailable.", None
        resolved = await disk_call(self._active, context.run_id, call=context)
        if resolved is None:
            return "This chat turn has ended. Wait for a new message.", None
        if closed := await disk_call(self.setup.refusal, context.run_id, name, args):
            return closed, None
        if name in SEARCH_FIELDS and not await disk_call(self.setup.on, context.run_id):
            error = await disk_call(self._check_search, context.run_id, name, args)
            if error:
                return error, None
        if self._current_message(context.run_id) != context.message_id:
            return "This chat turn has ended. Wait for a new message.", None
        if name in self._wiki_tools and resolved.sources is not None:
            return "Wiki editing requires full library access for this chat.", None
        scope = resolved.sources
        if scope is None:
            if name in {"skaz_study_unclear", "skaz_study_past_questions", "skaz_study_mistakes"}:
                # An explicit all-sources filter lives only for this authorized call. Outside
                # the call for_chat still fails closed, even if a later turn has started.
                return None, Narrowing(name, SourceScope(None, frozenset()))
            return None, None
        if name in {"skaz_study_make_deck", "skaz_study_make_test"}:
            # Reject an out-of-scope citation before any material read, keeping independent items.
            items = args.cards if name == "skaz_study_make_deck" else args.questions
            for index, item in enumerate(items):
                if reason := refuse_args(name, item, scope):
                    items[index] = Dropped(index + 1, reason)
        if name in {"skaz_study_read", "skaz_study_show", "skaz_study_unclear",
                    "skaz_study_past_questions", "skaz_study_mistakes"}:
            scope = await disk_call(study_scope, self.bindings.kb, resolved.binding.chat_id,
                                    context.message_id or context.run_id, scope)
        if name in {"skaz_study_read", "skaz_study_show"}:
            pages = [args.page_id] if name == "skaz_study_read" else args.page_ids
            for page in pages:
                if not await disk_call(visible_page, self.bindings.kb, resolved.binding.chat_id, page, scope):
                    return "This Study page is outside this chat's sources.", None
            return None, Narrowing(name, scope)
        refusal = refuse_args(name, args, scope)
        return (refusal, None) if refusal is not None else (None, Narrowing(name, scope))
