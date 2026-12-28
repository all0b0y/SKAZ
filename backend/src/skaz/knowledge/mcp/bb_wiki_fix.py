"""A BB correction can propose a Wiki fix only for a page the marked answer item cited."""
from __future__ import annotations

import asyncio
import hashlib
import secrets
import sqlite3
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from pydantic import Field

from ...native_io import disk_call, drain_on_cancel
from ..agents.tools import SkazTool, ToolContext, ToolInputError
from ..answer_blocks.part import PageSource
from ..chats.fix_part import fix_from_json, fix_to_json
from ..chats.model import Message, Selection
from ..chats.selection import selected_sources
from ..chats.wiki_fix import FIX_TOOL, NOT_MARKED, FixArgs, WikiFixes
from ..errors import KnowledgeError, NotFound, storage_failure
from ..markdown.page import parse_page
from ..permissions.broker import PermissionBroker
from ..permissions.store import RunRef
from ..permissions.wiki_tools import FileState
from ..wiki.pages_io import PageChanging, page_path
from .bb_models import BbCompose

FIX_PREVIEW_KIND = "bb_wiki_fix"
MAX_SOURCE_SELECTIONS = 128
REVIEW_TTL_S = 20 * 60


class BbFixArgs(FixArgs):
    review_ref: str = Field(pattern=r"^[A-Za-z0-9_-]{32}$")


@dataclass(frozen=True)
class _ReviewedSources:
    chat_id: str
    request_id: str
    pages: tuple[PageSource, ...]
    expires: float


class BbWikiFixes:
    def __init__(self, existing: WikiFixes, broker: PermissionBroker,
                 runs: Callable[[str, str], RunRef | None]) -> None:
        self.existing = existing
        self.broker = broker
        self.runs = runs
        self._references: dict[str, _ReviewedSources] = {}
        self._lock = threading.Lock()
        self._pending: set[str] = set()

    def clear_chat(self, chat_id: str, *, keep_request_id: str | None = None) -> None:
        with self._lock:
            self._references = {
                key: value for key, value in self._references.items()
                if value.chat_id != chat_id
                or (keep_request_id is not None and value.request_id == keep_request_id)
            }

    def note(self, request: BbCompose, answers: tuple[Message, ...], selection: Selection) -> str | None:
        if selection.intent != "wrong" or not request.request_id:
            return None
        cited = tuple(
            source for source in selected_sources(answers, selection)
            if isinstance(source, PageSource) and (selection.kind != "text" or source.block_id is not None)
        )
        if not cited:
            return None
        now = time.monotonic()
        with self._lock:
            self._references = {
                key: value for key, value in self._references.items()
                if value.expires > now and value.chat_id != request.chat_id
            }
            if len(self._references) >= MAX_SOURCE_SELECTIONS:
                return None
            nonce = secrets.token_urlsafe(24)
            self._references[nonce] = _ReviewedSources(
                request.chat_id, request.request_id, cited, now + REVIEW_TTL_S,
            )
        return (
            "The user marked the selected answer content as wrong. If a cited Wiki paragraph itself needs "
            f'correction, use skaz_wiki_propose_fix with review_ref="{nonce}". '
            "Only the checked selected sources are eligible, and SKAZ asks the user before changing a page."
        )

    def existing_note(
        self, request: BbCompose, answers: tuple[Message, ...], selection: Selection,
    ) -> str | None:
        if selection.intent != "wrong" or not request.request_id:
            return None
        now = time.monotonic()
        with self._lock:
            for nonce, value in self._references.items():
                if (
                    value.chat_id == request.chat_id
                    and value.request_id == request.request_id
                    and value.expires > now
                ):
                    return (
                        "The user marked the selected answer content as wrong. If a cited Wiki paragraph "
                        "itself needs correction, use skaz_wiki_propose_fix with "
                        f'review_ref="{nonce}". '
                        "Only the checked selected sources are eligible, and SKAZ asks the user before "
                        "changing a page."
                    )
        return self.note(request, answers, selection)

    def _plan(self, ref: RunRef, args: BbFixArgs) -> tuple[dict[str, Any], str]:
        with self._lock:
            source = self._references.get(args.review_ref)
            if source is None or source.chat_id != ref.chat_id or source.expires <= time.monotonic():
                raise ToolInputError(NOT_MARKED)
            key = hashlib.sha256(
                "\0".join((source.request_id, args.page_id, args.block_id)).encode(),
            ).hexdigest()
            if key in self._pending:
                raise ToolInputError("You already proposed a fix for this block in this answer.")
        with self.broker.store.db.read() as connection:
            prior = connection.execute(
                "SELECT 1 FROM permission_requests WHERE chat_id = ? "
                "AND json_extract(preview, '$.bb_wiki_review_id') = ?", (ref.chat_id, key),
            ).fetchone()
        if prior is not None:
            raise ToolInputError("You already proposed a fix for this block in this answer.")
        with self.existing.kb.writing():
            part = self.existing.checked_proposal(source.pages, args)
            _, path = page_path(self.existing.kb, part.page_id)
            block = parse_page(path.read_bytes().decode("utf-8")).block(part.block_id)
            if block is None:
                raise ToolInputError("The reviewed Wiki paragraph changed. Read the page again.")
        return {**fix_to_json(part), "block_sha": hashlib.sha256(block.render().encode()).hexdigest(),
                "citations_before": len(block.cites), "citations_after": len(block.cites)}, key

    async def _propose(self, context: ToolContext | None, args: BbFixArgs) -> dict[str, Any]:
        ref = await disk_call(self.runs, context.run_id, args.page_id) if context is not None else None
        if ref is None:
            raise ToolInputError(NOT_MARKED)
        try:
            preview, key = await disk_call(self._plan, ref, args)
        except KnowledgeError as error:
            raise ToolInputError(error.message) from error
        with self._lock:
            if key in self._pending:
                raise ToolInputError("You already proposed a fix for this block in this answer.")
            self._pending.add(key)
        try:
            try:
                async with asyncio.timeout(240) as deadline:
                    verdict = await self.broker.request(
                        ref, "edit", page_id=args.page_id, title=str(preview["page_title"]),
                        preview={FIX_PREVIEW_KIND: preview, "bb_wiki_review_id": key}, honor_chat_grant=False,
                        deadline=deadline,
                    )
            except TimeoutError:
                return {"status": "cancelled", "reason": "This approval expired."}
            if verdict.status != "allowed":
                return {"status": verdict.status}

            async def commit() -> dict[str, Any]:
                try:
                    snapshot = await disk_call(self._write, ref, preview)
                except (NotFound, PageChanging, FileNotFoundError):
                    snapshot = None
                except (OSError, sqlite3.Error) as error:
                    reason = storage_failure(error)
                    await self.broker.settle(verdict.permission.id, reason=reason)
                    return {"status": "failed", "reason": reason}
                if snapshot is None:
                    reason = "The reviewed Wiki paragraph changed. Read the page again."
                    await self.broker.settle(verdict.permission.id, reason=reason)
                    return {"status": "stale", "reason": reason}
                await self.broker.settle(verdict.permission.id, applied=True,
                                         undo={"files": [snapshot.to_json()]})
                return {"status": "applied"}

            return await drain_on_cancel(commit())
        finally:
            with self._lock:
                self._pending.discard(key)

    def _write(self, ref: RunRef, preview: dict[str, Any]) -> FileState | None:
        part = fix_from_json(preview)
        with self.existing.kb.writing():
            if not ref.same_run(self.runs(ref.run_id, part.page_id)):
                return None
            library, path = page_path(self.existing.kb, part.page_id)
            before = path.read_bytes()
            document = parse_page(before.decode("utf-8"))
            block = document.block(part.block_id)
            if (document.meta.skaz_id != part.page_id or block is None
                    or hashlib.sha256(block.render().encode()).hexdigest() != preview["block_sha"]):
                return None
            if not self.existing.write(part):
                return None
            return FileState(library.relative(path), before, hashlib.sha256(path.read_bytes()).hexdigest())

    def tool(self) -> SkazTool:
        return SkazTool(
            FIX_TOOL,
            "ONLY call when the current user turn supplies a review_ref (the user marked an "
            "answer item as wrong). "
            "Proposes a correction to a cited Wiki paragraph (waits for user Fix in Wiki click). "
            "Do NOT call without a current-turn review_ref; call skaz_read_page first for "
            "exact block_id and text. Without a cited Wiki paragraph, check the fact and answer normally "
            "without mentioning internal references, or use skaz_wiki_edit_page for a direct edit request.",
            BbFixArgs, run=self._propose, timeout_s=None,
        )
