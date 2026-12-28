"""A separately persisted, image-capable background route for user-initiated redraws."""
from __future__ import annotations

import asyncio
from collections.abc import Sequence
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, ValidationInfo, field_validator

from ...native_io import disk_call
from ...visual_transport041.capabilities import AdapterTransportProbe, evaluate_visual_capability
from ...visual_transport041.runtime import model_visual_metadata, probe_engine_visual_transport
from ..errors import KnowledgeError
from .background_registry import BackgroundAgentRegistry
from .engine import AgentEngine, ModelOption, background_effort
from .model_prefs import ModelPrefs
from .registry import ENGINE_NAMES, SettingsStore

_PREFERENCE = "reader.diagram.model"
_SELECT = "Select an image-capable redraw model in Settings → Defaults."


class DiagramAgentError(KnowledgeError):
    status_code = 422


RedrawEngine = Literal["codex", "opencode", "hermes"]


class RedrawChoice(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    engine: RedrawEngine
    model: str = Field(min_length=1, max_length=1024)
    effort: str | None = Field(default=None, max_length=80)

    @field_validator("effort")
    @classmethod
    def normalize_effort(cls, value: str | None, info: ValidationInfo) -> str | None:
        return background_effort(info.data.get("engine"), value)

    @property
    def name(self) -> str:
        return ENGINE_NAMES[self.engine]

    def save(self, settings: SettingsStore) -> None:
        settings.set(_PREFERENCE, self.model_dump())


class RedrawSettings(BaseModel):
    choice: RedrawChoice | None
    reason: str | None


def saved(settings: SettingsStore) -> RedrawChoice | None:
    try:
        return RedrawChoice.model_validate(settings.get(_PREFERENCE))
    except ValidationError:
        return None


def selected(settings: SettingsStore) -> RedrawChoice:
    choice = saved(settings)
    if choice is None:
        raise DiagramAgentError(_SELECT)
    return choice


def _model(
    agents: BackgroundAgentRegistry, choice: RedrawChoice, models: Sequence[ModelOption],
) -> ModelOption:
    prefs = ModelPrefs(agents.settings).agent(choice.engine, models, choice.name)
    row = next((item for item in prefs.models if item.option.id == choice.model), None)
    if row is None:
        raise DiagramAgentError(f"{choice.name} does not list {choice.model} for background tasks.")
    if not prefs.visible or not row.visible:
        raise DiagramAgentError(f"Show {choice.model} in Settings → Agents and accounts to use it.")
    if choice.effort and choice.effort not in row.option.efforts:
        raise DiagramAgentError(f"{choice.name} does not offer {choice.effort} for {choice.model}.")
    return row.option


async def _catalog(
    agents: BackgroundAgentRegistry, engine_id: RedrawEngine,
) -> tuple[AgentEngine, Sequence[ModelOption], AdapterTransportProbe]:
    name = ENGINE_NAMES[engine_id]
    try:
        async with asyncio.timeout(35):
            # Check the selected route only, without opening sessions on the other agents.
            engine = agents.engine(engine_id)
            if engine.id != engine_id or not (await engine.status()).ready:
                raise DiagramAgentError(f"Check the {name} connection in Settings.")
            options = await engine.models()
            return engine, options, await probe_engine_visual_transport(engine)
    except DiagramAgentError:
        raise
    except TimeoutError:
        raise DiagramAgentError(f"Checking {name} timed out. Try again.") from None
    except Exception:
        raise DiagramAgentError(f"Check the {name} connection in Settings.") from None


def _supported(engine: RedrawEngine, option: ModelOption, transport: AdapterTransportProbe) -> bool:
    return transport.engine == engine and evaluate_visual_capability(
        engine, option.id, transport, model_visual_metadata(engine, option)
    ).supported


async def available_models(
    agents: BackgroundAgentRegistry, engine_id: RedrawEngine,
) -> dict[str, list[str]]:
    _, options, probe = await _catalog(agents, engine_id)
    prefs = await disk_call(ModelPrefs(agents.settings).agent, engine_id, options, ENGINE_NAMES[engine_id])
    return {
        row.option.id: list(row.option.efforts)
        for row in prefs.models
        if prefs.visible and row.visible and _supported(engine_id, row.option, probe)
    }


async def resolve(
    agents: BackgroundAgentRegistry, choice: RedrawChoice,
) -> tuple[AgentEngine, ModelOption, AdapterTransportProbe]:
    # A previous chat or listing may have a stale successful check. Verify again before
    # saving a preference and before releasing any pixels.
    engine, options, transport = await _catalog(agents, choice.engine)
    option = await disk_call(_model, agents, choice, options)
    if not _supported(choice.engine, option, transport):
        raise DiagramAgentError(f"{choice.name} cannot send images to this model. {_SELECT}")
    return engine, option, transport


async def settings_view(agents: BackgroundAgentRegistry) -> RedrawSettings:
    choice = await disk_call(saved, agents.settings)
    if not choice:
        return RedrawSettings(choice=None, reason=_SELECT)
    try:
        await resolve(agents, choice)
    except DiagramAgentError as exc:
        return RedrawSettings(choice=choice, reason=exc.message)
    return RedrawSettings(choice=choice, reason=None)
