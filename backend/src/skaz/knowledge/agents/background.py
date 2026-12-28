"""AgentEngine adapter for consumers admitted to an isolated BB background session."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence

from ...native_io import disk_call
from .background_queue import BackgroundQueue, BackgroundRequest, BackgroundResult, Provider
from .engine import (
    AgentEvent,
    AgentTurn,
    Completed,
    EngineId,
    EngineStatus,
    Failed,
    FailureKind,
    ModelOption,
    TextDelta,
    Usage,
)
from .prompting import untrusted_block

BB_PROVIDERS: dict[EngineId, Provider] = {
    "codex": "codex",
    "hermes": "acp-hermes-agent",
    "opencode": "acp-opencode",
}


def _prompt(turn: AgentTurn) -> str:
    content = [turn.instructions, "Return the requested answer directly. Use no tools or commands."]
    content.extend(untrusted_block(message.role + " message", message.content) for message in turn.messages)
    if turn.response_schema is not None:
        content.append("Return a JSON value conforming to this schema:\n" +
                       json.dumps(dict(turn.response_schema), ensure_ascii=False, sort_keys=True))
    return "\n\n".join(content)


def _terminal(run_id: str, result: BackgroundResult) -> Completed | Failed:
    if result.status == "completed":
        return Completed(run_id, Usage(**result.usage.model_dump()) if result.usage is not None else None)
    kind: FailureKind
    if result.kind == "workspace":
        kind = "incompatible"
    elif result.kind is None or result.kind == "timeout" or result.kind == "indeterminate":
        kind = "other"
    else:
        kind = result.kind
    messages = {
        "auth": "Open Settings → Accounts & keys to sign in to the selected agent.",
        "cancelled": "The background task was stopped.",
        "context_limit": "The input exceeds the agent's context limit.",
        "incompatible": "This background job needs a supported agent and model. Check Settings → Models.",
        "indeterminate": "The background task's outcome could not be recovered safely.",
        "limit": "The chosen agent reported a usage limit.",
        "network": "The agent connection was interrupted.",
        "timeout": "The background task reached its deadline.",
        "other": "The agent did not complete the background task.",
        "workspace": "Make sure the Background folder in your SKAZ agent workspace is writable, then retry.",
    }
    return Failed(
        run_id, kind, messages[result.kind or "other"], unsent=result.unsent,
        permanent=result.unsent and result.retry_blocked, retry_blocked=result.retry_blocked,
    )


class BackgroundEngine:
    """Stateless calls only. The caller must explicitly admit a verified provider policy."""

    def __init__(
        self, engine: EngineId, queue: BackgroundQueue, *,
        status: Callable[[], Awaitable[EngineStatus]],
        models: Callable[[], Awaitable[Sequence[ModelOption]]],
        admit: Callable[[AgentTurn], bool],
        library_id: Callable[[], str | None] = lambda: "",
        timeout_ms: int = 300_000,
        poll_s: float = 0.2,
    ) -> None:
        self._id = engine
        self._queue = queue
        self._status = status
        self._models = models
        self._admit = admit
        self._library_id = library_id
        self._timeout_ms = timeout_ms
        self._poll_s = poll_s
        self._active: dict[str, str] = {}

    @property
    def id(self) -> EngineId:
        return self._id

    async def status(self) -> EngineStatus:
        return await self._status()

    async def models(self) -> Sequence[ModelOption]:
        return await self._models()

    async def run(self, turn: AgentTurn) -> AsyncIterator[AgentEvent]:
        provider = BB_PROVIDERS.get(self.id)
        library_id = self._library_id()
        if (
            provider is None or library_id is None or turn.session is not None or turn.web is not None
            or turn.visuals or turn.history_summary is not None or turn.tools or not self._admit(turn)
        ):
            yield Failed(
                turn.run_id, "incompatible", "The requested background tool policy is unavailable.",
                unsent=True, permanent=True,
            )
            return

        request = BackgroundRequest(
            provider=provider, library_id=library_id, run_id=turn.run_id,
            model=turn.model, effort=turn.effort,
            prompt=_prompt(turn),
        )
        # Keep the result of an in-flight enqueue on cancellation so it can be cancelled durably.
        enqueue = asyncio.create_task(disk_call(self._queue.enqueue, request, timeout_ms=self._timeout_ms))
        job = None
        terminal = False
        try:
            job = await asyncio.shield(enqueue)
            self._active[turn.run_id] = job
            after = 0
            while True:
                page = await disk_call(self._queue.read, job, after)
                for seq, text in page.chunks:
                    after = seq
                    yield TextDelta(turn.run_id, text)
                if page.result is not None:
                    terminal = True
                    yield _terminal(turn.run_id, page.result)
                    return
                if not page.chunks:
                    await asyncio.sleep(self._poll_s)
        finally:
            if not enqueue.cancelled() and (not enqueue.done() or enqueue.exception() is None):
                if job is None:
                    job = await enqueue
                if self._active.get(turn.run_id) == job:
                    del self._active[turn.run_id]
                if not terminal:
                    await disk_call(self._queue.cancel, job)

    async def interrupt(self, run_id: str) -> None:
        job = self._active.get(run_id)
        if job is not None:
            await disk_call(self._queue.cancel, job)
