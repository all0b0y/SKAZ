"""Explicitly approved writes of a user's own BB chat statement to their existing Me vault, and the
Me block every BB turn carries (BB sessions are told nothing else of Me: their rules sit in a plain grant
file, so no Me text goes there)."""
from __future__ import annotations

import asyncio
import hashlib
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from ...native_io import disk_call
from ..agents.tools import SkazTool, ToolContext, ToolInputError
from ..me import MeError, MeNotFound
from ..me.experience import ranked
from ..me.graph import Area, GraphEdit, MeGraphStore
from ..me.policy import NotOwnWords, own_span, profile_block, saved_text
from ..me.prompt import EDIT_TOOL
from ..me.tools import (
    ME_OFF,
    OWN_MESSAGE_ONLY,
    SAVE_DESCRIPTION,
    SAVED_AREAS,
    SaveToMeArgs,
    SearchExperienceArgs,
)
from ..permissions.broker import PermissionBroker
from ..permissions.store import PermissionRecord, RunRef
from .bb_models import BbCompose

PREVIEW_KIND = "bb_me_source"
NOT_AVAILABLE = "Me can save only from the user's own current message in this chat."
SAVED_ALREADY = "This message already has a Me save."
MAX_INTENTS = 128
INTENT_TTL_S = 20 * 60


@dataclass(frozen=True)
class _Turn:
    """The user's current message in a BB chat: what the agent may propose to save comes from it."""

    source_id: str
    text: str = field(repr=False)
    epoch: str
    expires: float


class BbMeEdits:
    def __init__(self, graph: MeGraphStore, broker: PermissionBroker,
                 runs: Callable[[str], RunRef | None]) -> None:
        self.graph = graph
        self.broker = broker
        self.runs = runs
        self._lock = threading.Lock()
        #: The latest own message of each chat, by chat id: a newer turn replaces it.
        self._turns: dict[str, _Turn | None] = {}
        self._previews: dict[str, str] = {}

    def clear_chat(self, chat_id: str) -> None:
        with self._lock:
            self._turns.pop(chat_id, None)

    def register(self, request: BbCompose) -> None:
        """Remember the turn's message for a save the agent may propose in it. A message with quotes,
        attachments, mentions or a selection is no source: the agent is refused and told why."""
        given = request.input
        own = not (given.quotes or given.attachments or given.mentions or given.selection)
        if not request.request_id or not given.text.strip():
            return
        try:
            controls = self.graph.open().controls
        except MeError:
            return
        if not controls.enabled:
            return
        now = time.monotonic()
        source_id = "bb-note-" + hashlib.sha256(
            f"{request.chat_id}|{request.request_id}".encode(),
        ).hexdigest()
        with self._lock:
            self._turns = {key: val for key, val in self._turns.items()
                           if val is not None and val.expires > now and key != request.chat_id}
            if len(self._turns) >= MAX_INTENTS:
                return
            self._turns[request.chat_id] = (
                _Turn(source_id, given.text, controls.epoch, now + INTENT_TTL_S) if own else None)

    def profile(self, chat_id: str) -> str | None:
        """The Me block of a turn in this chat (:func:`~skaz.knowledge.me.policy.profile_block`)."""
        try:
            state = self.graph.open()
        except MeError:
            return None
        return profile_block(state, chat_id) or None

    def preview(self, record: PermissionRecord) -> str | None:
        source = record.preview.get(PREVIEW_KIND)
        if not isinstance(source, str):
            return None
        with self._lock:
            return self._previews.get(source)

    def _take(self, ref: RunRef, words: str) -> tuple[_Turn, str]:
        with self._lock:
            if ref.chat_id in self._turns and self._turns[ref.chat_id] is None:
                raise ToolInputError(OWN_MESSAGE_ONLY)
            turn = self._turns.get(ref.chat_id)
            if turn is None or turn.expires <= time.monotonic() or turn.source_id in self._previews:
                raise ToolInputError(NOT_AVAILABLE)
            try:
                start, end = own_span(turn.text, words)
            except NotOwnWords as error:
                raise ToolInputError(str(error)) from error
            with self.broker.store.db.read() as connection:
                prior = connection.execute(
                    "SELECT 1 FROM permission_requests WHERE chat_id = ? "
                    "AND json_extract(preview, '$.bb_me_source') = ?",
                    (ref.chat_id, turn.source_id),
                ).fetchone()
            if prior is not None:
                raise ToolInputError(SAVED_ALREADY)
            del self._turns[ref.chat_id]
            text = saved_text(turn.text[start:end])
            self._previews[turn.source_id] = text
            return turn, text

    def _write(self, ref: RunRef, turn: _Turn, text: str, area: Area, scoped: bool) -> str:
        if not ref.same_run(self.runs(ref.run_id)):
            raise ToolInputError(NOT_AVAILABLE)
        return self.graph.remember(
            text=text, area=area, chat_id=ref.chat_id, source_id=turn.source_id,
            answer_id=ref.message_id, epoch=turn.epoch, scoped=scoped,
        )

    async def _propose(self, context: ToolContext | None, args: SaveToMeArgs) -> dict[str, Any]:
        ref = await disk_call(self.runs, context.run_id) if context is not None else None
        if ref is None:
            raise ToolInputError(NOT_AVAILABLE)
        source, text = await disk_call(self._take, ref, args.text)
        try:
            try:
                async with asyncio.timeout(240):
                    verdict = await self.broker.request(
                        ref, "mcp_call", page_id=None, title="Save in Me",
                        preview={PREVIEW_KIND: source.source_id}, honor_chat_grant=False,
                    )
            except TimeoutError:
                return {"status": "cancelled"}
            if verdict.status != "allowed":
                return {"status": verdict.status}
            try:
                edit_id = await disk_call(self._write, ref, source, text, SAVED_AREAS[args.kind],
                                          args.scope == "this_chat")
            except asyncio.CancelledError:
                await asyncio.shield(self.broker.settle(
                    verdict.permission.id, status="cancelled", reason="The answer was stopped.",
                ))
                raise
            except (MeError, ToolInputError):
                await self.broker.settle(verdict.permission.id, reason="The Me change could not be applied.")
                return {"status": "failed"}
            await self.broker.settle(verdict.permission.id, applied=True, undo={"edit_id": edit_id})
            return {"status": "saved", "saved": text}
        finally:
            with self._lock:
                self._previews.pop(source.source_id, None)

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
            try:
                state = self.graph.open()
            except MeError as error:
                raise ToolInputError(ME_OFF) from error
            if not state.controls.learning_epoch("chat"):
                raise ToolInputError(ME_OFF)
            return ranked(state.replies, args.query)

        return {"observations": await disk_call(lookup)}

    def search_tool(self) -> SkazTool:
        return SkazTool(
            "skaz_me_search",
            "Find observed response formats for a paraphrase of this chat task. Read only. "
            "Returns abstract counts and counterexamples. Use only when the context is insufficient.",
            SearchExperienceArgs, run=self._search,
        )

    def effect(self, record: PermissionRecord) -> tuple[str, GraphEdit] | None:
        source_id = record.preview.get(PREVIEW_KIND)
        if not isinstance(source_id, str) or record.status not in ("allowed", "undone"):
            return None
        try:
            state = self.graph.open()
        except MeError:
            return None
        undo = record.undo.get("edit_id") if record.undo else None
        if isinstance(undo, str) and (edit := state.edits.get(undo)) is not None:
            if edit.chat_id == record.chat_id and edit.message_id == record.message_id:
                return undo, edit
            return None
        # The vault commits the effect and its edit together. Read it back if SKAZ stopped before
        # attaching the returned edit ID to the separate permission row.
        for edit_id, edit in state.edits.items():
            if edit.chat_id == record.chat_id and edit.message_id == record.message_id:
                rows = state.entries.get(edit.entry_id, ())
                if any(item.source_ref == source_id for item in rows):
                    return edit_id, edit
        return None

    async def undo(self, record: PermissionRecord) -> None:
        effect = await disk_call(self.effect, record)
        if effect is None:
            raise MeNotFound("This change can no longer be undone.")
        await disk_call(self.graph.undo, effect[0])
        await self.broker.settle(record.id, status="undone")
