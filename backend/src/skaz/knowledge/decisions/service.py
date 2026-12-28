"""``runtime.kb_decisions``: which decider answers wiki decisions, its state, consent and journal.

The user picks the provider (``off``, ``openrouter_jev``, ``local``, ``subscription``) like the
speech provider, and within it the model. ``layer()`` returns the chosen ``DecisionLayer`` or ``None``
when the layer is off — callers then ask the writing agent directly. Nothing
switches providers on its own: a missing key, a missing download or a failed
start answers ``Undecided`` with the reason, which the caller hands to the
writing agent and the journal counts.

The cloud provider needs the user's consent to send wiki text to OpenRouter
(stored in the knowledge database settings, like the Soniox cloud consent);
without it the cloud decider is never constructed and never called.
"""
from __future__ import annotations

import contextlib
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, cast

import httpx

from ...activity import ActivityLog
from ...native_io import disk_call
from ..agents.engine import AgentEngine, EngineId, background_effort
from ..agents.prompting import untrusted_block
from ..agents.registry import ENGINE_IDS
from ..errors import KnowledgeError
from ..store.database import KnowledgeDatabase
from ..store.repositories import SettingsRepository
from .catalog import CloudModel, DecisionCatalog
from .llama import LlamaClient
from .local import (
    LOCAL_MODEL,
    LOCAL_MODELS,
    LlamaServerManager,
    LocalDecider,
    LocalModel,
    LocalStatus,
    LocalUnavailable,
    ServerBuild,
)
from .policy import Thresholds, top_probability
from .protocol import Answer, ChoiceAnswer, ChoiceQuestion, DeciderId, DecisionLayer, Undecided
from .subscription import DecisionAgent, SubscriptionDecider
from .systemone import JEV_MODEL, OPENROUTER_SECRET, DecisionObserver, OpenRouterDecider

DecisionProvider = Literal["off", "openrouter_jev", "local", "subscription"]
PROVIDERS: tuple[DecisionProvider, ...] = ("off", "openrouter_jev", "local", "subscription")
PROVIDER_KEY = "decisions.provider"
CONSENT_KEY = "decisions.cloud_consent"
CLOUD_MODEL_KEY = "decisions.cloud_model"
LOCAL_MODEL_KEY = "decisions.local_model"
AGENT_KEY = "decisions.agent"

#: The cloud models' calibration is not measured on SKAZ data (no key in development): a conservative cut.
CLOUD_THRESHOLDS = Thresholds(choice=0.8, noul=0.8, score=0.5)

CONSENT_REQUIRED = "Allow sending wiki text to OpenRouter before choosing it for decisions."
AGENT_REQUIRED = "Choose which model of your subscriptions decides."
UNKNOWN_LOCAL_MODEL = "SKAZ doesn't know this local decision model."
LAYER_OFF = "The decision layer is off."

#: The «Check» probe: authored text, no user data.
TEST_OPTIONS = (
    "Electrical resistance and Ohm's law — opposition to current; I = U/R",
    "Photosynthesis — light-driven synthesis of sugars in plants",
    "None of these — create a new page",
)
TEST_QUESTION = ChoiceQuestion(
    state=untrusted_block("material", (
        "New concept from the material \"Physics, lecture 3\": \"Ohm's law\" — the current through a "
        "conductor is proportional to the voltage across it.")),
    question="Which existing wiki page should this concept be added to?",
    options=TEST_OPTIONS,
)


class DecisionSettingsConflict(KnowledgeError):
    status_code = 409


@dataclass(frozen=True)
class DecisionStats:
    decided: int
    #: Undecided answers: each one went to the writing model.
    undecided: int


@dataclass(frozen=True)
class LocalChoice:
    model: LocalModel
    downloaded: bool


@dataclass(frozen=True)
class DecisionsView:
    provider: DecisionProvider
    cloud_consent: bool
    openrouter_key: bool
    cloud_model: str
    local: LocalStatus
    local_model: LocalModel
    local_server: ServerBuild
    local_models: tuple[LocalChoice, ...]
    #: The model of a subscription that decides; ``None`` until the user picked one.
    agent: DecisionAgent | None
    stats: DecisionStats


@dataclass(frozen=True)
class TestResult:
    provider: DecisionProvider
    decided: bool
    answer: str | None
    probability: float | None
    reason: str | None
    elapsed_ms: int


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _local_model(model_id: str) -> LocalModel:
    model = next((model for model in LOCAL_MODELS if model.id == model_id), None)
    if model is None:
        raise DecisionSettingsConflict(UNKNOWN_LOCAL_MODEL)
    return model


class DecisionJournal:
    """Counts decided/undecided per decider; never stores question or answer text."""

    def __init__(self, db: KnowledgeDatabase, activity: ActivityLog | None,
                 model: Callable[[DeciderId], str] = str) -> None:
        self.db = db
        self.activity = activity
        #: The model behind a decider, for the activity log.
        self._model = model

    def record(self, decider: DeciderId, primitive: str, answer: Answer, elapsed_ms: int) -> None:
        undecided = isinstance(answer, Undecided)
        outcome = "undecided" if undecided else "decided"
        reason = answer.reason if isinstance(answer, Undecided) else None
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO decision_events(at, decider, primitive, outcome, reason, elapsed_ms) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (datetime.now(UTC).isoformat(timespec="milliseconds"), decider, primitive, outcome, reason,
                 max(0, elapsed_ms)),
            )
        if self.activity is not None:
            self.activity.append({
                "operation": f"kb_decision_{primitive}", "provider": decider,
                "model": self._model(decider),
                "attempt": 1, "elapsed_ms": max(0, elapsed_ms),
                "outcome": "ok" if not undecided else "handed_to_writer",
            })

    def stats(self) -> DecisionStats:
        with self.db.read() as connection:
            rows = dict(connection.execute(
                "SELECT outcome, COUNT(*) FROM decision_events GROUP BY outcome").fetchall())
        return DecisionStats(decided=int(rows.get("decided", 0)), undecided=int(rows.get("undecided", 0)))


class DecisionService:
    def __init__(
        self,
        db: KnowledgeDatabase,
        settings: SettingsRepository,
        *,
        data_dir: Path,
        http: httpx.AsyncClient,
        api_key: Callable[[], str | None],
        activity: ActivityLog | None = None,
        manager: LlamaServerManager | None = None,
        engine: Callable[[EngineId], Awaitable[AgentEngine]] | None = None,
    ) -> None:
        self.settings = settings
        self.http = http
        self._api_key = api_key
        self._engine = engine
        self.journal = DecisionJournal(db, activity, self.model_name)
        self.manager = manager or LlamaServerManager(data_dir / "decisions", http)
        if manager is None:
            self.manager.model = self._stored_local_model()
        self.llama = LlamaClient(http)
        self.catalog = DecisionCatalog(http)

    # -- settings -----------------------------------------------------------

    def provider(self) -> DecisionProvider:
        value = self.settings.get(PROVIDER_KEY, "off")
        return value if value in PROVIDERS else "off"

    def cloud_consent(self) -> bool:
        return self.settings.get(CONSENT_KEY, False) is True

    def cloud_model(self) -> str:
        value = self.settings.get(CLOUD_MODEL_KEY)
        return value if isinstance(value, str) and value else JEV_MODEL

    def agent(self) -> DecisionAgent | None:
        raw = self.settings.get(AGENT_KEY)
        if not isinstance(raw, dict) or raw.get("engine") not in ENGINE_IDS:
            return None
        engine = cast(EngineId, raw["engine"])
        effort = background_effort(engine, _text(raw.get("effort")))
        return DecisionAgent(engine, _text(raw.get("model")), effort)

    def _stored_local_model(self) -> LocalModel:
        """The chosen model. A choice SKAZ no longer offers falls back to one that is downloaded, then to
        the one it suggests."""
        stored = self.settings.get(LOCAL_MODEL_KEY)
        chosen = next((model for model in LOCAL_MODELS if model.id == stored), None)
        if chosen is not None:
            return chosen
        return next((model for model in LOCAL_MODELS if self.manager.has_model(model)), LOCAL_MODEL)

    def model_name(self, decider: DeciderId) -> str:
        if decider == "openrouter_jev":
            return self.cloud_model()
        if decider == "local":
            return self.manager.model.id
        agent = self.agent()
        return "" if agent is None else agent.model or agent.engine

    def configure(self, provider: DecisionProvider, cloud_consent: bool | None = None,
                  cloud_model: str | None = None, agent: DecisionAgent | None = None) -> None:
        """``None`` keeps what is stored."""
        consent = self.cloud_consent() if cloud_consent is None else cloud_consent
        if provider == "openrouter_jev" and not consent:
            raise DecisionSettingsConflict(CONSENT_REQUIRED)
        if provider == "subscription" and (agent or self.agent()) is None:
            raise DecisionSettingsConflict(AGENT_REQUIRED)
        if cloud_consent is not None:
            self.settings.set(CONSENT_KEY, cloud_consent)
        if cloud_model is not None:
            self.settings.set(CLOUD_MODEL_KEY, cloud_model)
        if agent is not None:
            self.settings.set(AGENT_KEY, {"engine": agent.engine, "model": agent.model,
                                          "effort": agent.effort})
        self.settings.set(PROVIDER_KEY, provider)

    async def on_start(self) -> None:
        """Whoever decided with the retired model gets the one SKAZ suggests: its download begins by itself,
        goes on after a restart, and the old files leave when it is ready. Nobody else downloads anything."""
        if await disk_call(self._replaces_retired):
            with contextlib.suppress(LocalUnavailable):  # downloads are off for this run
                self.manager.download()
        else:
            await disk_call(self.manager.drop_retired)

    def _replaces_retired(self) -> bool:
        return (self.provider() == "local" and self.manager.has_retired()
                and not self.manager.installed())

    async def cancel_download(self) -> LocalStatus:
        """The user stops it, so it does not begin by itself again. What was fetched stays."""
        status = await self.manager.cancel()
        await disk_call(self.manager.drop_retired)
        return status

    async def choose_local(self, model_id: str) -> None:
        await self.manager.select(_local_model(model_id))
        await disk_call(self.settings.set, LOCAL_MODEL_KEY, model_id)

    async def remove_local(self, model_id: str | None = None) -> None:
        """One downloaded model, or everything the local layer keeps on disk."""
        if model_id is None:
            await self.manager.delete()
        else:
            await self.manager.remove(_local_model(model_id))

    async def cloud_models(self) -> list[CloudModel]:
        return await self.catalog.models()

    def ready(self) -> bool:
        """The chosen layer can answer: the local model is downloaded, or the cloud has consent and a key."""
        provider = self.provider()
        if provider == "local":
            return self.manager.installed()
        if provider == "openrouter_jev":
            return self.cloud_consent() and bool(self._api_key())
        return provider == "subscription" and self._engine is not None and self.agent() is not None

    # -- layer --------------------------------------------------------------

    def layer(self) -> DecisionLayer | None:
        """The decider the user chose, or ``None`` when decisions are off."""
        if self.provider() == "openrouter_jev" and not self.cloud_consent():
            return None
        return self._decider(self.journal.record)

    def _decider(self, observer: DecisionObserver | None) -> DecisionLayer | None:
        provider = self.provider()
        if provider == "local":
            return LocalDecider(self.manager, self.llama, observer=observer)
        if provider == "openrouter_jev":
            return OpenRouterDecider(self.http, api_key=self._api_key, consent=self.cloud_consent,
                                     thresholds=CLOUD_THRESHOLDS, model=self.cloud_model(), observer=observer)
        agent = self.agent()
        if provider == "subscription" and agent is not None and self._engine is not None:
            return SubscriptionDecider(self._engine, agent, observer=observer)
        return None

    async def test(self) -> TestResult:
        """One authored probe question for «Check»; not counted in the journal."""
        provider = self.provider()
        layer = self._decider(None)
        if layer is None:
            raise DecisionSettingsConflict(LAYER_OFF)
        if provider == "local":
            # Loading the model takes seconds once; what matters here is how fast it answers. A model
            # that can't start says so in its answer.
            with contextlib.suppress(LocalUnavailable):
                await self.manager.ensure_running()
        started = time.monotonic()
        answer = await layer.ask(TEST_QUESTION)
        elapsed = int((time.monotonic() - started) * 1000)
        if isinstance(answer, Undecided):
            return TestResult(provider, False, None, None, answer.reason, elapsed)
        option = answer.option if isinstance(answer, ChoiceAnswer) else None
        return TestResult(provider, True, option, top_probability(answer), None, elapsed)

    # -- view and lifecycle -------------------------------------------------

    async def view(self) -> DecisionsView:
        provider, consent = await disk_call(lambda: (self.provider(), self.cloud_consent()))
        stats = await disk_call(self.journal.stats)
        local = await disk_call(self.manager.status)
        cloud_model, agent = await disk_call(lambda: (self.cloud_model(), self.agent()))
        choices = await disk_call(lambda: tuple(
            LocalChoice(model, self.manager.has_model(model)) for model in LOCAL_MODELS))
        return DecisionsView(
            provider=provider, cloud_consent=consent, openrouter_key=bool(self._api_key()),
            cloud_model=cloud_model, local=local, local_model=self.manager.model,
            local_server=self.manager.server, local_models=choices, agent=agent, stats=stats,
        )

    async def aclose(self) -> None:
        await self.manager.aclose()

    def kill_now(self) -> None:
        """Synchronous last resort at runtime close (the lifespan normally stopped the server already)."""
        self.manager.kill_now()


__all__ = ["OPENROUTER_SECRET", "DecisionService", "DecisionsView", "TestResult"]
