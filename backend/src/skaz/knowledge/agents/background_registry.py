"""Select the exact background agent with a verified no-tools policy."""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from typing import Protocol

from .background import BackgroundEngine
from .engine import AgentEngine, AgentEvent, AgentTurn, EngineId, EngineStatus, Failed, ModelOption
from .registry import (
    DEFAULT_ENGINE,
    AgentView,
    EngineRegistry,
    EngineUnavailable,
    SettingsStore,
    configured_default,
    confirmed_default,
)
from .runtime_mode import bb_desktop_mode

EXCLUDED_CLAUDE = "Claude Code is not included in this SKAZ release. Choose a supported agent for this task."
LEGACY_BACKGROUND_REASONS = {
    "codex": "Packaged bb does not expose a tool-free Codex session policy.",
    "hermes": "Hermes ACP toolsets apply to the native profile, not an individual bb thread.",
    "opencode": "The packaged session cannot attest restrictive OpenCode tool policies.",
}


class BackgroundLookup(Protocol):
    @property
    def settings(self) -> SettingsStore: ...

    def default(self) -> EngineId: ...
    def last_view(self, engine: EngineId) -> AgentView | None: ...
    async def require_known(self, engine: EngineId) -> AgentEngine: ...


def job_default(registry: BackgroundLookup) -> EngineId:
    return confirmed_default(registry.settings) if bb_desktop_mode() else registry.default()


def background_routes() -> list[dict[str, str]]:
    return [
        {"engine": engine, "route": "legacy", "reason": reason}
        for engine, reason in LEGACY_BACKGROUND_REASONS.items()
    ] + [{"engine": "claude_code", "route": "unavailable", "reason": EXCLUDED_CLAUDE}]


class _ExcludedClaude:
    @property
    def id(self) -> EngineId:
        return "claude_code"

    async def status(self) -> EngineStatus:
        return EngineStatus(self.id, installed=False, reason=EXCLUDED_CLAUDE)

    async def models(self) -> Sequence[ModelOption]:
        return ()

    async def run(self, turn: AgentTurn) -> AsyncIterator[AgentEvent]:
        yield Failed(turn.run_id, "incompatible", EXCLUDED_CLAUDE, unsent=True, permanent=True)

    async def interrupt(self, run_id: str) -> None:
        return None


class BackgroundAgentRegistry:
    """Keep each existing adapter until its BB replacement enforces the same tools."""

    def __init__(
        self,
        legacy: Callable[[], EngineRegistry],
        admitted: Mapping[EngineId, BackgroundEngine] | None = None,
        *,
        release: bool = True,
    ) -> None:
        self._legacy = legacy
        self._release = release
        self._admitted = dict(admitted or {})
        if any(engine == "claude_code" or adapter.id != engine for engine, adapter in self._admitted.items()):
            raise ValueError("Every admitted BB engine must be supported and match the original engine")
        self._excluded = _ExcludedClaude()

    def select(self, engine: AgentEngine) -> AgentEngine:
        if self._release and engine.id == "claude_code":
            return self._excluded
        return self._admitted.get(engine.id) or engine

    @property
    def settings(self) -> SettingsStore:
        return self._legacy().settings

    @property
    def engines(self) -> dict[EngineId, AgentEngine]:
        return {ident: self.select(engine) for ident, engine in self._legacy().engines.items()}

    def configured_default(self) -> EngineId | None:
        return configured_default(self.settings, desktop=self._release)

    def default(self) -> EngineId:
        return self.configured_default() or DEFAULT_ENGINE

    def last_view(self, engine: EngineId) -> AgentView | None:
        return None if self._release and engine == "claude_code" else self._legacy().last_view(engine)

    def engine(self, engine: EngineId) -> AgentEngine:
        return self.select(self._legacy().engine(engine))

    async def require_known(self, engine: EngineId) -> AgentEngine:
        if self._release and engine == "claude_code":
            raise EngineUnavailable(engine, EXCLUDED_CLAUDE, "check")
        replacement = self._admitted.get(engine)
        if replacement is None:
            try:
                return await self._legacy().require_known(engine)
            except EngineUnavailable as error:
                if not self._release:
                    raise
                raise EngineUnavailable(
                    engine,
                    f"{error.message} Choose an available background model in Settings → Defaults.",
                    error.action,
                ) from error
        if not (await replacement.status()).ready:
            raise EngineUnavailable(engine, "The selected background agent is unavailable.", "check")
        return replacement
