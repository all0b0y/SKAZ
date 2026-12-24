"""Who makes decks and tests in Study and checks the answers in tests (Settings → Defaults → Study model).

Nothing chosen means the chats' choice: the default agent with the model and reasoning last chosen for
it in the message field. A choice of its own is kept in this profile's settings (``study.agent``).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Protocol, cast

from ..agents.engine import EngineId, ModelOption, background_effort
from ..agents.last_choice import LastChoice
from ..agents.registry import DEFAULT_ENGINE, DEFAULT_ENGINE_KEY, ENGINE_IDS

STUDY_AGENT_KEY = "study.agent"
UNAVAILABLE = "The Study model isn’t available. Choose another in Settings → Defaults → Study model."
NO_EFFORT = ("The Study model doesn’t support this reasoning. "
             "Choose another in Settings → Defaults → Study model.")


class _Settings(Protocol):
    def get(self, key: str, default: Any = None) -> Any: ...

    def set(self, key: str, value: Any) -> None: ...


@dataclass(frozen=True)
class StudyAgent:
    engine: EngineId
    model: str | None = None
    effort: str | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "effort", background_effort(self.engine, self.effort))


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def chosen(settings: _Settings, key: str = STUDY_AGENT_KEY) -> StudyAgent | None:
    """The Study model chosen in Settings; ``None``: as in chats. ``key``: the same choice of another job."""
    raw = settings.get(key)
    if not isinstance(raw, dict) or raw.get("engine") not in ENGINE_IDS:
        return None
    return StudyAgent(cast(EngineId, raw["engine"]), _text(raw.get("model")), _text(raw.get("effort")))


def choose(settings: _Settings, agent: StudyAgent | None, key: str = STUDY_AGENT_KEY) -> None:
    settings.set(key, None if agent is None else
                 {"engine": agent.engine, "model": agent.model, "effort": agent.effort})


def study_agent(settings: _Settings, key: str = STUDY_AGENT_KEY) -> StudyAgent:
    """The chosen Study model, else the chats' default agent with its last model and reasoning."""
    own = chosen(settings, key)
    if own is not None:
        return own
    value = settings.get(DEFAULT_ENGINE_KEY)
    engine = cast(EngineId, value) if value in ENGINE_IDS else DEFAULT_ENGINE
    model, effort = LastChoice(settings).get(engine) or (None, None)
    return StudyAgent(engine, model, effort)


def refusal(agent: StudyAgent, models: Sequence[ModelOption]) -> str | None:
    """Why the agent can't run this model, or ``None``.

    An agent that lists no models can't say: the choice stands, as the picker that offered it (BB's
    catalogue) is the one the user saw. OpenCode 2.4 lists none in SKAZ's own folder.
    """
    if agent.model is None or not models:
        return None
    option = next((model for model in models if model.id == agent.model), None)
    if option is None:
        return UNAVAILABLE
    if agent.effort is not None and agent.effort not in option.efforts:
        return NO_EFFORT
    return None
