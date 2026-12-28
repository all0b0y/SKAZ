"""Explicitly approved writes of a user's own BB chat statement to their existing Me vault, and the
Me block every BB turn carries (BB sessions are told nothing else of Me: their rules sit in a plain grant
file, so no Me text goes there)."""
from __future__ import annotations

import asyncio
import hashlib
import threading
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

from ...native_io import disk_call, drain_on_cancel
from ..agents.tools import SkazTool, ToolContext, ToolInputError
from ..api.chats import to_input
from ..api.schemas_chats import KbMessageInput, KbOpenContext, KbSend
from ..chats.model import Message, MessageInput
from ..errors import storage_failure
from ..extensions.intent import setup_tool, tool_settings_intent
from ..me import MeError, MeNotFound
from ..me.adapters import CHAT_WINDOW
from ..me.graph import Area, GraphEdit, GraphState, MeGraphStore
from ..me.observations import Admission
from ..me.policy import (
    NotOwnWords,
    Projection,
    ProjectionReader,
    TurnContext,
    destination,
    own_span,
    resolve,
    saved_text,
    search_replies,
    task_for,
)
from ..me.prompt import EDIT_TOOL
from ..me.tools import (
    ME_OFF,
    OWN_MESSAGE_ONLY,
    SAVE_DESCRIPTION,
    SAVED_AREAS,
    SaveToMeArgs,
    SearchExperienceArgs,
)
from ..me.turn import StudyLookup, format_directive, turn_context
from ..permissions.broker import PermissionBroker
from ..permissions.store import PermissionRecord, RunRef
from .bb_setup_mode import is_setup

MeEffect = tuple[str, GraphEdit]
PREVIEW_KIND = "bb_me_source"
NOT_AVAILABLE = "Me can save only from the user's own current message in this chat."
SAVED_ALREADY = "This message already has a Me save."


@dataclass(frozen=True)
class _Turn:
    """The user's current message in a BB chat: what the agent may propose to save comes from it."""

    source_id: str
    text: str = field(repr=False)
    epoch: str
    request_id: str


@dataclass
class _Proposal:
    quote: str = field(repr=False)
    kind: str
    scope: str


def turn_profile(state: GraphState, chat_id: str, given: MessageInput) -> str:
    """Apply the same named procedures and aggregate chat evidence as the local chat policy."""
    return resolve(state, turn_context(state, chat_id, given)).block


class BbMeEdits:
    history_limit = CHAT_WINDOW

    @staticmethod
    def inline_profile(projection: Projection) -> str:
        """BB transports its permitted format and the turn data as a single block."""
        return "\n\n".join(filter(None, (projection.block, format_directive(projection))))

    def __init__(self, graph: MeGraphStore, broker: PermissionBroker,
                 runs: Callable[[str], RunRef | None]) -> None:
        self.graph = graph
        self.broker = broker
        self.runs = runs
        self._lock = threading.Lock()
        self._previews: dict[str, _Proposal] = {}
        self.reader = ProjectionReader()

    def _turn(self, ref: RunRef, *, search: bool = False) -> _Turn:
        with self.broker.store.db.read() as connection:
            row = connection.execute(
                "SELECT i.request_id, i.user_input, i.me_epoch, i.open_context FROM bb_chat_activations a "
                "JOIN bb_chat_turn_inputs i ON i.chat_id = a.chat_id AND i.request_id = a.read_message_id "
                "WHERE a.id = ? AND a.chat_id = ? AND a.revoked = 0 AND i.answer_id IS NULL",
                (ref.run_id, ref.chat_id),
            ).fetchone()
        if not row:
            raise ToolInputError(NOT_AVAILABLE)
        if search and any(KbOpenContext.model_validate_json(row["open_context"]).model_dump().values()):
            raise ToolInputError(NOT_AVAILABLE)
        given = KbMessageInput.model_validate_json(row["user_input"])
        setting = tool_settings_intent(given.text)
        if tool := setup_tool(given.text):
            raise ToolInputError(f"This is not a memory. Nothing was saved. Use {tool} for this request.")
        if setting:
            destination = {
                "humanizer": "Skills > Humanizer",
                "skill": "Skills",
                "mcp": "Connections",
            }[setting]
            raise ToolInputError(
                "This setting requires a manual change. No confirmation is pending and no setting or "
                f"memory was changed. The user can open Settings > Tools > {destination} in SKAZ. "
                "Retrying a memory write cannot change that setting."
            )
        if not row["me_epoch"]:
            raise ToolInputError(NOT_AVAILABLE)
        if given.quotes or given.attachments or given.mentions or given.selection or not given.text.strip():
            raise ToolInputError(OWN_MESSAGE_ONLY)
        source = hashlib.sha256(f"{ref.chat_id}|{row['request_id'].lower()}".encode()).hexdigest()
        return _Turn("bb-note-" + source, given.text, row["me_epoch"], row["request_id"])

    def render(self, state: GraphState, chat_id: str, given: KbSend, *,
               prior: Sequence[Message] = (),
               admitted: frozenset[Admission] | None = None,
               study: StudyLookup | None = None, available_bytes: int | None = None) -> Projection:
        author = to_input(given)
        # An unsent selection supplies the turn context only. Observation requires complete_turn.
        current = (Message("", chat_id, prior[-1].seq + 1, "user", "done", "", input=author)
                   if prior and author.selection is not None else None)
        ctx = turn_context(state, chat_id, author, study=study, available_bytes=available_bytes,
                           question=current, prior=prior)
        return self.reader.read(state, ctx, self.graph.admitted if admitted is None else admitted)

    def profile(self, chat_id: str, given: KbSend) -> tuple[str | None, str | None]:
        """A single snapshot supplies both the text and its revocation epoch."""
        if is_setup(given):
            return None, None  # what the user told SKAZ about themselves stays out of a setup answer
        try:
            state = self.graph.open()
        except MeError:
            return None, None
        return self.render(state, chat_id, given).block or None, state.controls.epoch

    def _proposal(self, record: PermissionRecord) -> _Proposal | None:
        source = record.preview.get(PREVIEW_KIND)
        return self._previews.get(source) if isinstance(source, str) else None

    def preview(self, record: PermissionRecord) -> str | None:
        with self._lock:
            proposal = self._proposal(record)
            return proposal.quote if proposal else None

    def consent(self, record: PermissionRecord) -> dict[str, str] | None:
        with self._lock:
            proposal = self._proposal(record)
            if proposal is None:
                return None
            return {"kind": proposal.kind, "scope": proposal.scope, "retention": "until_deleted"}

    def choose(self, record: PermissionRecord, choice: str | None) -> bool:
        with self._lock:
            proposal = self._proposal(record)
            if proposal is None:
                return False
            if proposal.scope == "choose":
                if choice not in ("this_chat", "all_chats"):
                    return False
                proposal.scope = choice
            return choice is None or choice == proposal.scope

    def _take(self, ref: RunRef, args: SaveToMeArgs) -> tuple[_Turn, _Proposal]:
        turn = self._turn(ref)
        try:
            start, end = own_span(turn.text, args.text)
        except NotOwnWords as error:
            raise ToolInputError(str(error)) from error
        proposal = _Proposal(turn.text[start:end], args.kind, destination(turn.text, start, end))
        try:
            state = self.graph.open()
        except MeError as error:
            raise ToolInputError(ME_OFF) from error
        scopes = {"all_chats": (None,), "this_chat": (ref.chat_id,), "choose": (None, ref.chat_id)}
        if any(self.graph.contains(state, saved_text(proposal.quote), SAVED_AREAS[args.kind], scope)
               for scope in scopes[proposal.scope]):
            raise ToolInputError("This instruction or fact is already in Me.")
        with self._lock:
            if turn.source_id in self._previews:
                raise ToolInputError(SAVED_ALREADY)
            with self.broker.store.db.read() as connection:
                prior = connection.execute(
                    "SELECT 1 FROM permission_requests WHERE chat_id = ? "
                    "AND json_extract(preview, '$.bb_me_source') = ?",
                    (ref.chat_id, turn.source_id),
                ).fetchone()
            if prior is not None:
                raise ToolInputError(SAVED_ALREADY)
            return turn, proposal

    def _write(self, ref: RunRef, turn: _Turn, text: str, area: Area, scoped: bool) -> str:
        if not ref.same_run(self.runs(ref.run_id)) or turn != self._turn(ref):
            raise ToolInputError(NOT_AVAILABLE)
        return self.graph.remember(
            text=text, area=area, chat_id=ref.chat_id, source_id=turn.source_id,
            answer_id=ref.message_id, epoch=turn.epoch, scoped=scoped,
        )

    async def _propose(self, context: ToolContext | None, args: SaveToMeArgs) -> dict[str, Any]:
        ref = await disk_call(self.runs, context.run_id) if context is not None else None
        if ref is None:
            raise ToolInputError(NOT_AVAILABLE)
        source, proposal = await disk_call(self._take, ref, args)
        with self._lock:
            if source.source_id in self._previews:
                raise ToolInputError(SAVED_ALREADY)
            self._previews[source.source_id] = proposal
        try:
            try:
                async with asyncio.timeout(240) as deadline:
                    verdict = await self.broker.request(
                        ref, "mcp_call", page_id=None, title="Save in Me",
                        preview={PREVIEW_KIND: source.source_id}, honor_chat_grant=False,
                        deadline=deadline,
                    )
            except TimeoutError:
                return {"status": "cancelled", "reason": "This approval expired."}
            if verdict.status != "allowed":
                return {"status": verdict.status}
            return await drain_on_cancel(self._commit(verdict.permission, ref, source, proposal))
        finally:
            with self._lock:
                self._previews.pop(source.source_id, None)

    async def _commit(self, record: PermissionRecord, ref: RunRef, source: _Turn,
                      proposal: _Proposal) -> dict[str, Any]:
        try:
            if proposal.scope == "choose":
                raise ToolInputError(NOT_AVAILABLE)
            text = saved_text(proposal.quote)
            edit_id = await disk_call(self._write, ref, source, text, SAVED_AREAS[proposal.kind],
                                      proposal.scope == "this_chat")
        except (MeError, ToolInputError, OSError) as error:
            reason = storage_failure(error) if isinstance(error, OSError) else str(error)
            await self.broker.settle(record.id, reason=reason)
            return {"status": "failed", "reason": reason}
        await self.broker.settle(record.id, applied=True, undo={"edit_id": edit_id})
        return {"status": "saved", "saved": text}

    def tool(self) -> SkazTool:
        return SkazTool(
            EDIT_TOOL,
            SAVE_DESCRIPTION + " The user approves each save in SKAZ first; never retry a denial.",
            SaveToMeArgs, run=self._propose, timeout_s=None,
        )

    async def _search(self, context: ToolContext | None, args: SearchExperienceArgs) -> dict[str, Any]:
        ref = await disk_call(self.runs, context.run_id) if context is not None else None
        if ref is None:
            raise ToolInputError(NOT_AVAILABLE)

        def lookup() -> list[str]:
            source = self._turn(ref, search=True)
            admitted = self.graph.admitted
            try:
                state = self.graph.open()
                if not state.controls.learning_epoch("chat") or state.controls.epoch != source.epoch:
                    raise ToolInputError(ME_OFF)
                turn = TurnContext(ref.chat_id, source.text, task_for(source.text), False)
                observations = search_replies(state, args.query, turn, admitted)
                # A grant may remain live for several messages. Verify the original dispatch
                # as well as the graph after expensive ranking, without taking BB's lock inside it.
                if not ref.same_run(self.runs(ref.run_id)) or self._turn(ref, search=True) != source:
                    raise ToolInputError(NOT_AVAILABLE)
                current = self.graph.open()
                if (current.generation != state.generation or current.revision != state.revision
                        or current.controls != state.controls or self.graph.admitted != admitted):
                    raise ToolInputError(ME_OFF)
                return observations
            except MeError as error:
                raise ToolInputError(ME_OFF) from error

        try:
            observations = await disk_call(lookup)
        except ToolInputError:
            self.reader.invalidate()
            raise
        return {"observations": observations}

    def search_tool(self) -> SkazTool:
        return SkazTool(
            "skaz_me_search",
            "Find observed response formats for a paraphrase of this chat task. Read only. "
            "Returns abstract counts and counterexamples. Use only when the context is insufficient.",
            SearchExperienceArgs, run=self._search,
        )

    def effects(self, records: Iterable[PermissionRecord]) -> dict[str, MeEffect]:
        """Resolve a page of decisions against a single vault snapshot, without their Undo data."""
        wanted = {
            (record.chat_id, record.message_id, source): record.id
            for record in records
            if record.status in ("allowed", "undone")
            and isinstance(source := record.preview.get(PREVIEW_KIND), str)
        }
        if not wanted:
            return {}
        try:
            state = self.graph.open()
        except MeError:
            return {}
        # The vault commits the effect and its edit together. Read it back if SKAZ stopped before
        # attaching the returned edit ID to the separate permission row.
        result: dict[str, MeEffect] = {}
        for edit_id, edit in state.edits.items():
            for item in state.entries.get(edit.entry_id, ()):
                if not item.source_ref:
                    continue
                record_id = wanted.get((edit.chat_id, edit.message_id, item.source_ref))
                if record_id is not None:
                    result[record_id] = edit_id, edit
                    break
        return result

    def effect(self, record: PermissionRecord) -> MeEffect | None:
        return self.effects([record]).get(record.id)

    async def undo(self, record: PermissionRecord) -> None:
        effect = await disk_call(self.effect, record)
        if effect is None:
            raise MeNotFound("This change can no longer be undone.")
        await disk_call(self.graph.undo, effect[0])
        await self.broker.settle(record.id, status="undone")
