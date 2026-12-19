"""Issue short-lived, revocable BB MCP grants from durable chat activations."""
from __future__ import annotations

import logging
import secrets
import sqlite3
import threading
import time
from collections import Counter, OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from typing import Any

from ...native_io import disk_call
from ..agents.context_parts import ContextKind, add_characters, record_context
from ..agents.library_reads import MAX_LIBRARY_READS
from ..agents.tools import TOOL_NAMES, ResultNarrowing, SkazTool, ToolContext, ToolRegistry
from ..chats.wiki_fix import FIX_TOOL
from ..errors import LibraryUnavailable, NotFound
from ..me.prompt import EDIT_TOOL
from ..permissions.ask_tool import ASK_TOOL
from ..permissions.source_scope import Narrowing, SourceScope, refuse_args
from ..permissions.store import RunRef
from ..permissions.web_read import WEB_READ_TOOL
from ..permissions.web_tool import WEB_TOOL
from ..permissions.wiki_tools import WIKI_TOOL_NAMES
from ..service import KnowledgeService
from ..skills import SKILL_READER
from ..study.tools import STUDY_TOOL_NAMES
from .bb_bindings import _ENGINES, BbBindingConflict, BbChatBindings, ResolvedBinding
from .bb_models import BbActivate, BbBinding, BbRevoke, BbThread
from .bb_plan import PLAN, PLANNERS
from .server import McpServer, _bearer
from .tokens import McpRunScope, McpTokens

GRANT_TTL_S = 20 * 60
#: The user's words of recently composed messages (consent for study items from the agent's knowledge).
MAX_REQUESTS = 512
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
class _Session:
    thread: BbThread
    activation_id: str
    expires_at_ms: int
    grant: str = field(repr=False)
    dispatch_key: str = field(repr=False)
    instruction_characters: int = 0


def _wall_time_ms() -> int:
    return time.time_ns() // 1_000_000


class BbChatMcp:
    def __init__(self, kb: KnowledgeService, *, port: int, ttl_s: float = GRANT_TTL_S,
                 clock_ms: Callable[[], int] = _wall_time_ms) -> None:
        self.bindings = BbChatBindings(kb)
        self.port = port
        self._ttl_ms = int(ttl_s * 1000)
        self._clock_ms = clock_ms
        self._lock = threading.RLock()
        self._sessions: dict[str, _Session] = {}
        # Compose precedes queuing. Count only receipts that actually dispatch. No message bodies
        # or instructions are retained, and abandoned queues cannot grow this cache indefinitely.
        self._turn_sizes: OrderedDict[tuple[str, str], Counter[ContextKind] | None] = OrderedDict()
        self._tokens = McpTokens(ttl_s=ttl_s, prefix="")
        self._wiki_tools: frozenset[str] = frozenset()
        self._wiki_fix_tools: frozenset[str] = frozenset()
        self._web_tools: frozenset[str] = frozenset()
        self._me_tools: frozenset[str] = frozenset()
        self._question_tools: frozenset[str] = frozenset()
        self._study_tools: frozenset[str] = frozenset()
        self._external_tools: frozenset[str] = frozenset()
        self._on_forget: list[Callable[[str], None]] = []
        #: (chat, request id) → the user's own words of that message, kept from compose to dispatch.
        self._requests: OrderedDict[tuple[str, str], str] = OrderedDict()
        registry = ToolRegistry(kb)
        registry.add((PLAN,))
        registry.scope = self._tool_scope
        registry.count_context = self._count_tool_context
        registry.library_reads.persistent = self._reserve_read
        self.server = McpServer(registry, self._tokens)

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
        self.server.registry.add((search, read))
        self._web_tools = frozenset({search.name, read.name})

    def register_science_tool(self, tool: SkazTool) -> None:
        if tool.name != "skaz_science_search":
            raise ValueError("Unexpected scholarly search tool.")
        self.server.registry.add((tool,))
        self._web_tools = self._web_tools | {tool.name}

    @property
    def has_science_tool(self) -> bool:
        return "skaz_science_search" in self._web_tools

    def register_ask_tool(self, tool: SkazTool) -> None:
        if tool.name != ASK_TOOL:
            raise ValueError("Unexpected BB question tool.")
        self.server.registry.add((tool,))
        self._question_tools = frozenset({tool.name})

    def register_study_tools(self, tools: tuple[SkazTool, ...]) -> None:
        names = frozenset(tool.name for tool in tools)
        if names != frozenset(STUDY_TOOL_NAMES):
            raise ValueError("The BB study tool set does not match the study tools.")
        self.server.registry.add(tools)
        self._study_tools = names

    def for_chat(self, chat_id: str) -> SourceScope | None:
        """The sources a BB chat's tools may use (``None``: the whole library); a plain read."""
        return self.bindings.resolve_chat(chat_id).sources

    def remember_request(self, chat_id: str, request_id: str, text: str) -> None:
        """Keep the user's words of a composed message until its run asks (``turn_request``)."""
        with self._lock:
            key = chat_id, request_id.lower()
            self._requests[key] = text
            self._requests.move_to_end(key)
            while len(self._requests) > MAX_REQUESTS:
                self._requests.popitem(last=False)

    def turn_request(self, ref: RunRef) -> str | None:
        """The user's words of the message the BB run ``ref`` answers now: the one BB dispatched to it.
        ``None`` for any other run, or before a dispatch (a client without receipts)."""
        resolved = self._active(ref.run_id)
        if resolved is None or resolved.binding.chat_id != ref.chat_id:
            return None
        with self.bindings.kb.db.read() as connection:
            row = connection.execute(
                "SELECT read_message_id FROM bb_chat_activations "
                "WHERE id = ? AND chat_id = ? AND revoked = 0",
                (ref.run_id, ref.chat_id),
            ).fetchone()
        if row is None or row["read_message_id"] is None:
            return None
        with self._lock:
            return self._requests.get((ref.chat_id, str(row["read_message_id"]).lower()))

    def register_me_tool(self, tool: SkazTool) -> None:
        if tool.name not in (EDIT_TOOL, "skaz_me_search"):
            raise ValueError("The BB Me tool does not match its consent contract.")
        self.server.registry.add((tool,))
        self._me_tools = self._me_tools | {tool.name}

    def register_external_tools(self, tools: tuple[SkazTool, ...]) -> None:
        names = frozenset(tool.name for tool in tools)
        if names != frozenset({"skaz_mcp_list", "skaz_mcp_call", SKILL_READER}):
            raise ValueError("The BB external tool set does not match the approved tools.")
        self.server.registry.add(tools)
        self._external_tools = names

    def owns_activation(self, activation_id: str, chat_id: str) -> bool:
        with self.bindings.kb.db.read() as connection:
            return connection.execute(
                "SELECT 1 FROM bb_chat_activations WHERE id = ? AND chat_id = ?", (activation_id, chat_id),
            ).fetchone() is not None

    def product_ref(self, activation_id: str, *, full_scope: bool = False) -> RunRef | None:
        resolved = self._active(activation_id)
        if resolved is None or (full_scope and resolved.sources is not None):
            return None
        binding = resolved.binding
        return RunRef(activation_id, binding.chat_id, activation_id, _ENGINES[binding.provider_id])

    def wiki_fix_ref(self, activation_id: str, page_id: str) -> RunRef | None:
        resolved = self._active(activation_id)
        if resolved is None or (resolved.sources is not None and not resolved.sources.allows(page_id)):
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
            "SELECT id, scope_revision, expires_at_ms, revoked FROM bb_chat_activations "
            "WHERE chat_id = ? AND request_id = ?", (request.chat_id, request.request_id),
        ).fetchone()
        if prior is not None:
            if (prior["revoked"] or prior["expires_at_ms"] <= now
                    or prior["scope_revision"] != bound.grant_revision):
                raise BbBindingConflict("BB_ACTIVATION_STALE")
            expires = int(prior["expires_at_ms"])
            if expires - now < self._ttl_ms // 2:
                expires = now + self._ttl_ms
                connection.execute("UPDATE bb_chat_activations SET expires_at_ms = ? WHERE id = ?",
                                   (expires, prior["id"]))
                self._tokens.extend_run(str(prior["id"]))
            return str(prior["id"]), expires
        active = connection.execute(
            "SELECT id, scope_revision, expires_at_ms FROM bb_chat_activations "
            "WHERE chat_id = ? AND revoked = 0", (request.chat_id,),
        ).fetchone()
        if active is not None:
            if (
                not request.replace_active
                and active["scope_revision"] == bound.grant_revision
                and active["expires_at_ms"] > now
            ):
                raise BbBindingConflict("BB_ACTIVATION_ACTIVE")
            connection.execute("UPDATE bb_chat_activations SET revoked = 1 WHERE id = ?", (active["id"],))
        activation_id = secrets.token_urlsafe(24)
        expires = now + self._ttl_ms
        connection.execute(
            "INSERT INTO bb_chat_activations (id, chat_id, request_id, scope_revision, expires_at_ms) "
            "VALUES (?, ?, ?, ?, ?)", (activation_id, request.chat_id, request.request_id,
                                      bound.grant_revision, expires),
        )
        return activation_id, expires

    def activate(self, request: BbActivate, *, instructions: Callable[[bool], str] | None = None) -> BbGrant:
        now = self._clock_ms()
        with self._lock:
            with self.bindings.kb.db.write() as connection:
                bound = self.bindings.resolve(connection, request)
                activation_id, expires = self._obtain_activation(connection, request, bound, now)
                prompt = instructions(bound.sources is None) if instructions else ""
                if request.dispatch_message_id is not None:
                    self._dispatch(connection, activation_id, request.dispatch_message_id, now, len(prompt))
            for session in tuple(self._sessions.values()):
                replaced = (session.thread.chat_id == request.chat_id
                            and session.activation_id != activation_id)
                if replaced or session.expires_at_ms <= now:
                    self._forget(session.activation_id)
            live = self._sessions.get(activation_id)
            if live is None or self._tokens.resolve(live.grant) is None:
                self.server.revoke_run(activation_id)
                tool_names = (frozenset(TOOL_NAMES) | self._web_tools | self._me_tools
                              | self._wiki_fix_tools | self._question_tools | self._study_tools
                              | self._external_tools)
                if PLANNERS[bound.binding.provider_id] == PLAN.name:
                    tool_names |= {PLAN.name}
                # The existing folder inventory is library-wide metadata. Restricted
                # chats use the scoped material/wiki inventory instead.
                if bound.sources is not None:
                    tool_names -= {"skaz_list_folders"}
                else:
                    tool_names |= self._wiki_tools
                token = self.server.issue_mcp_token(McpRunScope(activation_id, tool_names))
                thread = BbThread(**{name: getattr(request, name) for name in BbThread.model_fields})
                live = _Session(thread, activation_id, expires, token, secrets.token_urlsafe(32))
            self._sessions[activation_id] = replace(
                live, expires_at_ms=expires, instruction_characters=len(prompt),
            )
            return BbGrant(
                bound.binding, activation_id, expires, live.grant, live.dispatch_key,
                library_wide=bound.sources is None, instructions=prompt,
            )

    def on_forget(self, callback: Callable[[str], None]) -> None:
        self._on_forget.append(callback)

    def _forget(self, activation_id: str) -> None:
        self._sessions.pop(activation_id, None)
        self.server.revoke_run(activation_id)
        for callback in list(self._on_forget):
            callback(activation_id)

    def forget_chat(self, chat_id: str) -> None:
        with self._lock:
            for key in tuple(self._turn_sizes):
                if key[0] == chat_id:
                    del self._turn_sizes[key]
            for key in tuple(self._requests):
                if key[0] == chat_id:
                    del self._requests[key]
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

    def _active(self, activation_id: str, *, thread_id: str | None = None) -> ResolvedBinding | None:
        with self._lock:
            session = self._sessions.get(activation_id)
            if session is None or (thread_id is not None and session.thread.thread_id != thread_id):
                return None
            if self._clock_ms() >= session.expires_at_ms:
                self._forget(activation_id)
                return None
            try:
                with self.bindings.kb.db.read() as connection:
                    active = connection.execute(
                        "SELECT scope_revision FROM bb_chat_activations WHERE id = ? AND revoked = 0",
                        (activation_id,),
                    ).fetchone()
                    if active is not None:
                        resolved = self.bindings.resolve(connection, session.thread)
                        if active["scope_revision"] == resolved.grant_revision:
                            return resolved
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
                self._turn_sizes.move_to_end(key)
            if len(self._turn_sizes) > 512:
                self._turn_sizes.popitem(last=False)

    def dispatch_message(self, thread_id: str, headers: Mapping[str, str], message_id: str) -> bool:
        """Only the BB dispatch hook gets this second credential. MCP clients cannot select a budget."""
        token = _bearer(headers.get("authorization"))
        proof = headers.get("x-skaz-dispatch-key", "")
        if not token or len(token) != 43 or len(proof) != 43 or not proof.isascii():
            return False
        scope = self._tokens.resolve(token)
        with self._lock:
            session = self._sessions.get(scope.run_id) if scope else None
            if session is None or not secrets.compare_digest(session.dispatch_key, proof):
                return False
            if self._active(session.activation_id, thread_id=thread_id) is None:
                return False
            with self.bindings.kb.db.write() as connection:
                return self._dispatch(connection, session.activation_id, message_id, self._clock_ms(),
                                      session.instruction_characters)

    def _dispatch(self, connection: sqlite3.Connection, activation_id: str, message_id: str,
                  now: int, instruction_characters: int) -> bool:
        # Reusing a grant for a new message invalidates the old tools' in-flight research leases.
        # A retry for the same receipt keeps both the notes and its durable library budget.
        row = connection.execute(
            "SELECT chat_id, read_message_id FROM bb_chat_activations "
            "WHERE id = ? AND revoked = 0 AND expires_at_ms > ?", (activation_id, now),
        ).fetchone()
        if row is None:
            return False
        if row["read_message_id"] != message_id:
            chat_id = row["chat_id"]
            # A timed-out question stays actionable until a new message actually dispatches.
            # Merely composing, queueing or failing to deliver must leave its card intact.
            connection.execute(
                "UPDATE agent_questions SET status = 'cancelled' WHERE chat_id = ? AND status = 'superseded' "
                "AND run_id IN (SELECT id FROM bb_chat_activations WHERE chat_id = ?)",
                (chat_id, chat_id),
            )
            key = chat_id, message_id.lower()
            counts = self._turn_sizes.get(key) or Counter()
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
            connection.execute(
                "UPDATE bb_chat_activations SET read_message_id = ?, expires_at_ms = ? WHERE id = ?",
                (message_id, expires, activation_id),
            )
            session = self._sessions.get(activation_id)
            if session is not None:
                self._sessions[activation_id] = replace(session, expires_at_ms=expires)
            self._tokens.extend_run(activation_id)
            self._tokens.reset_run_calls(activation_id)
            self.server.registry.research.forget(activation_id)
        return True

    async def _count_tool_context(self, run_id: str, kind: ContextKind, characters: int) -> None:
        def save() -> None:
            ref = self.product_ref(run_id)
            if ref is not None:
                record_context(self.bindings.kb.db, ref.chat_id, {kind: characters})

        await disk_call(save)

    async def _reserve_read(self, activation_id: str) -> int | None:
        # A grant may span multiple messages. The receipt survives reconnects, including
        # after expiry. A client without receipts uses the activation as its unit of work.
        def reserve() -> int | None:
            with self.bindings.kb.db.write() as connection:
                now = self._clock_ms()
                row = connection.execute(
                    "INSERT INTO bb_chat_read_counts(chat_id, message_id, reads) "
                    "SELECT chat_id, COALESCE(read_message_id, id), 1 FROM bb_chat_activations "
                    "WHERE id = ? AND revoked = 0 AND expires_at_ms > ? "
                    "ON CONFLICT(chat_id, message_id) DO UPDATE SET reads = reads + 1 WHERE reads < ? "
                    "RETURNING reads", (activation_id, now, MAX_LIBRARY_READS),
                ).fetchone()
                if row is not None:
                    return int(row[0])
                active = connection.execute(
                    "SELECT 1 FROM bb_chat_activations WHERE id = ? AND revoked = 0 AND expires_at_ms > ?",
                    (activation_id, now),
                ).fetchone()
                return 0 if active is not None else None

        try:
            return await disk_call(reserve)
        except (LibraryUnavailable, sqlite3.Error):
            return None

    async def _tool_scope(self, name: str, args: Any,
                          context: ToolContext | None) -> tuple[str | None, ResultNarrowing | None]:
        if context is None:
            return "The BB MCP grant is unavailable.", None
        resolved = await disk_call(self._active, context.run_id)
        if resolved is None:
            return "The BB MCP grant is unavailable.", None
        if resolved.sources is None:
            return None, None
        if name in self._wiki_tools:
            return "Wiki editing requires full library access for this chat.", None
        refusal = refuse_args(name, args, resolved.sources)
        return (refusal, None) if refusal is not None else (None, Narrowing(name, resolved.sources))
