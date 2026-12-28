"""Provider account contracts. Only the request types can hold credential material."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, SecretStr

AccountAgent = Literal["codex", "hermes", "opencode"]
AccountKind = Literal["key", "local", "signin"]
AccountId = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]+$", max_length=80)]
AGENTS: tuple[AccountAgent, ...] = ("codex", "hermes", "opencode")


class _Request(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class KbAccountPatch(_Request):
    label: str | None = Field(default=None, max_length=120)
    key: SecretStr | None = Field(default=None, max_length=4096, repr=False, exclude=True)
    base_url: str | None = Field(default=None, max_length=500)


class KbAccountCreate(KbAccountPatch):
    provider: AccountId
    kind: AccountKind
    agents: list[AccountAgent] = Field(default_factory=list, max_length=3)
    direct: bool | None = None


class KbAgentAccounts(_Request):
    account_ids: list[AccountId]
    select_id: AccountId | None = None


class KbAccount(BaseModel):
    model_config = ConfigDict(frozen=True)
    id: AccountId
    provider: str
    label: str
    kind: AccountKind
    base_url: str | None
    key_last4: str | None
    state: Literal["ok", "refused", "unchecked"]
    agent_states: dict[AccountAgent, Literal["ok", "refused", "unchecked"]] = Field(default_factory=dict)
    checked_at: str | None
    external_agent: AccountAgent | None = None
    external_count: int | None = None


class KbAccountProvider(BaseModel):
    id: str
    label: str
    kind: AccountKind
    agents: list[AccountAgent]


class AccountReadiness(BaseModel):
    ready: bool
    revision: str | None
    problem: str | None


class KbAccounts(BaseModel):
    accounts: list[KbAccount]
    providers: list[KbAccountProvider]
    agents: dict[AccountAgent, list[str]]
    active: dict[AccountAgent, dict[str, str]] = Field(default_factory=dict)
    applied: dict[AccountAgent, dict[str, str]] = Field(default_factory=dict)
    revision: str | None = None
    route_problems: dict[AccountAgent, dict[str, str]] = Field(default_factory=dict)
    direct: dict[str, str] = Field(default_factory=dict)
    direct_selected: dict[str, str] = Field(default_factory=dict)
    previous_shared: list[AccountAgent] = Field(default_factory=list)
    #: What an agent could not do with the saved accounts (no secrets): shown to the user.
    problems: dict[AccountAgent, str] = Field(default_factory=dict)
