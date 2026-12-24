"""Pydantic models of ``/kb/decisions`` (area D1).

Same rules as ``schemas.py``: ``Kb`` prefix, no defaults on response models.
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from ..agents.engine import EngineId

KbDecisionProvider = Literal["off", "openrouter_jev", "local", "subscription"]
KbLocalDecisionState = Literal["not_downloaded", "downloading", "failed", "ready", "running"]
KbLocalDecisionFailure = Literal["no_space", "no_network", "checksum", "start_failed"]


class KbLocalDecisions(BaseModel):
    state: KbLocalDecisionState
    #: 0..1 while downloading; ``null`` otherwise.
    progress: float | None
    downloaded_bytes: int
    total_bytes: int
    #: Set when ``state`` is ``failed``.
    reason: KbLocalDecisionFailure | None
    #: Plain-English explanation for ``failed``.
    message: str | None
    #: Free disk space the download still needs.
    required_bytes: int
    model_id: str
    model_title: str
    model_license: str
    model_url: str
    server_build: str
    server_license: str


class KbLocalDecisionModel(BaseModel):
    """A decision model the user can choose for this Mac."""

    id: str
    title: str
    #: What sets it apart, in one line.
    summary: str
    license: str
    url: str
    size_bytes: int
    downloaded: bool


class KbCloudDecisionModel(BaseModel):
    id: str
    name: str
    #: US dollars per million input tokens; ``null``: the catalogue doesn't say. 0 is free.
    price: float | None
    context: int


class KbCloudDecisionModels(BaseModel):
    models: list[KbCloudDecisionModel]


class KbDecisionAgent(BaseModel):
    """A model of an agent the user signed in to that makes the decisions."""

    model_config = ConfigDict(extra="forbid")

    engine: EngineId
    model: str | None = Field(default=None, min_length=1, max_length=1024)
    effort: str | None = Field(default=None, min_length=1, max_length=64)


class KbDecisionStats(BaseModel):
    #: Questions the decision layer answered itself.
    decided: int
    #: Questions it could not answer confidently; each went to the writing model.
    undecided: int


class KbDecisions(BaseModel):
    provider: KbDecisionProvider
    #: The user allowed sending wiki text to OpenRouter for decisions.
    cloud_consent: bool
    #: An OpenRouter key is stored (presence only).
    openrouter_key: bool
    cloud_model: str
    #: The chosen local model and its files.
    local: KbLocalDecisions
    local_models: list[KbLocalDecisionModel]
    #: ``null``: no model of a subscription chosen yet.
    agent: KbDecisionAgent | None
    stats: KbDecisionStats


class KbDecisionProviderUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: KbDecisionProvider
    #: ``null`` keeps the stored consent. ``openrouter_jev`` requires it to be (or become) true.
    cloud_consent: bool | None = Field(default=None)
    #: ``null`` keeps the chosen model. An id from ``GET /kb/decisions/cloud-models``.
    cloud_model: str | None = Field(default=None, min_length=3, max_length=200, pattern=r"^[\w.:/-]+$")
    #: ``null`` keeps the chosen one. ``subscription`` requires one.
    agent: KbDecisionAgent | None = Field(default=None)


class KbLocalDecisionChoice(BaseModel):
    model_config = ConfigDict(extra="forbid")

    model: str = Field(min_length=1, max_length=200)


class KbDecisionTest(BaseModel):
    provider: KbDecisionProvider
    #: False: the decider answered ``Undecided`` — see ``reason``.
    decided: bool
    answer: str | None
    probability: float | None
    reason: str | None
    elapsed_ms: int
