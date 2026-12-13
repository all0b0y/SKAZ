"""Explicitly approved writes of a user's own BB chat declaration to their existing Me vault."""
from __future__ import annotations

import asyncio
import hashlib
import secrets
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from pydantic import Field

from ...native_io import disk_call
from ..agents.tools import SkazTool, ToolContext, ToolInputError, _Args
from ..me import MeError, MeNotFound
from ..me.graph import Area, GraphEdit, MeGraphStore
from ..me.policy import declaration
from ..me.prompt import EDIT_TOOL
from ..permissions.broker import PermissionBroker
from ..permissions.store import PermissionRecord, RunRef
from .bb_models import BbCompose

PREVIEW_KIND = "bb_me_source"
NOT_AVAILABLE = "A current, user-authored declaration is required to propose saving something in Me."
MAX_INTENTS = 128
INTENT_TTL_S = 20 * 60


class _IntentArgs(_Args):
    consent_ref: str = Field(pattern=r"^[A-Za-z0-9_-]{32}$")


@dataclass(frozen=True)
class _Intent:
    chat_id: str
    source_id: str
    text: str = field(repr=False)
    area: Area
    epoch: str
    expires: float


class BbMeEdits:
    def __init__(self, graph: MeGraphStore, broker: PermissionBroker,
                 runs: Callable[[str], RunRef | None]) -> None:
        self.graph = graph
        self.broker = broker
        self.runs = runs
        self._lock = threading.Lock()
        self._intents: dict[str, _Intent] = {}
        self._previews: dict[str, str] = {}

    def clear_chat(self, chat_id: str) -> None:
        with self._lock:
            self._intents = {key: val for key, val in self._intents.items() if val.chat_id != chat_id}

    def consent_note(self, request: BbCompose) -> str | None:
        given = request.input
        if (not request.request_id or given.quotes or given.attachments or given.mentions
                or given.selection or not given.text):
            return None
        clean = given.text.strip()
        offset = len(given.text) - len(given.text.lstrip())
        area = declaration(given.text, offset, offset + len(clean))
        if area is None:
            return None
        try:
            controls = self.graph.open().controls
        except MeError:
            return None
        if not controls.enabled:
            return None
        now = time.monotonic()
        source_id = "bb-note-" + hashlib.sha256(
            f"{request.chat_id}|{request.request_id}".encode(),
        ).hexdigest()
        with self._lock:
            self._intents = {
                key: val for key, val in self._intents.items()
                if val.expires > now and val.chat_id != request.chat_id
            }
            if len(self._intents) >= MAX_INTENTS:
                return None
            consent_ref = secrets.token_urlsafe(24)
            self._intents[consent_ref] = _Intent(
                request.chat_id, source_id, clean, area, controls.epoch, now + INTENT_TTL_S,
            )
        return (
            "The user wrote a lasting declaration in this message. You can use skaz_me_edit with "
            f'consent_ref="{consent_ref}" to propose saving the exact declaration. '
            "An explicit SKAZ approval is required. Never reuse a consent reference from another message."
        )

    def preview(self, record: PermissionRecord) -> str | None:
        source = record.preview.get(PREVIEW_KIND)
        if not isinstance(source, str):
            return None
        with self._lock:
            return self._previews.get(source)

    def _take(self, ref: RunRef, consent_ref: str) -> _Intent | None:
        with self._lock:
            source = self._intents.get(consent_ref)
            if (source is None or source.chat_id != ref.chat_id or source.expires <= time.monotonic()
                    or source.source_id in self._previews):
                return None
            with self.broker.store.db.read() as connection:
                prior = connection.execute(
                    "SELECT 1 FROM permission_requests WHERE chat_id = ? "
                    "AND json_extract(preview, '$.bb_me_source') = ?",
                    (ref.chat_id, source.source_id),
                ).fetchone()
            if prior is not None:
                return None
            del self._intents[consent_ref]
            self._previews[source.source_id] = source.text
            return source

    def _write(self, ref: RunRef, source: _Intent) -> str:
        if self.runs(ref.run_id) != ref:
            raise ToolInputError(NOT_AVAILABLE)
        return self.graph.remember(
            text=source.text, area=source.area, chat_id=ref.chat_id, source_id=source.source_id,
            answer_id=ref.message_id, epoch=source.epoch,
        )

    async def _propose(self, context: ToolContext | None, args: _IntentArgs) -> dict[str, Any]:
        ref = await disk_call(self.runs, context.run_id) if context is not None else None
        source = await disk_call(self._take, ref, args.consent_ref) if ref is not None else None
        if source is None or ref is None:
            raise ToolInputError(NOT_AVAILABLE)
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
                edit_id = await disk_call(self._write, ref, source)
            except (MeError, ToolInputError):
                await self.broker.settle(verdict.permission.id, reason="The Me change could not be applied.")
                return {"status": "failed"}
            await self.broker.settle(verdict.permission.id, applied=True, undo={"edit_id": edit_id})
            return {"status": "saved"}
        finally:
            with self._lock:
                self._previews.pop(source.source_id, None)

    def tool(self) -> SkazTool:
        return SkazTool(
            EDIT_TOOL,
            "ONLY call when the current user turn supplies a consent_ref (the user wrote a lasting Me declaration). "
            "Proposes saving that exact declaration in Me (waits for explicit SKAZ approval). "
            "Do NOT invent or reuse a consent_ref from earlier turns.",
            _IntentArgs, run=self._propose, timeout_s=None,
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
