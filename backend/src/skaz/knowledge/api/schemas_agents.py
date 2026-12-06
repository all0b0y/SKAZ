"""Pydantic models of ``/kb/agents`` (area A2). Response models have no defaults (exact TS types)."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool

KbEngineId = Literal["codex", "claude_code", "hermes", "opencode"]
KbChatEngineId = Annotated[str, Field(
    pattern=r'^(codex|claude_code|hermes|opencode|pi|cursor|omp|grok|acp-[a-f0-9]{12})$',
)]
LocalAcpSlot = Literal['pi', 'cursor', 'omp', 'grok']
#: ``preparing``: Hermes' first check is running (wire name kept; it no longer downloads anything).
KbAgentState = Literal["ready", "not_installed", "outdated", "signed_out", "unavailable", "preparing"]
#: ``first_check``: Hermes' one-time check with SKAZ's own folder; ``check``: look at the state again.
KbAgentAction = Literal["install", "update", "login", "check", "first_check", "repair"]
KbInstallAction = Literal["install", "update", "first_check", "repair"]
#: A task's action: also U1's ``upgrade`` (an offered update) and ``rollback`` (started by their own routes).
KbInstallTaskAction = Literal["install", "update", "first_check", "repair", "upgrade", "rollback"]
KbInstallState = Literal["running", "succeeded", "failed", "cancelled"]


class _Request(BaseModel):
    model_config = ConfigDict(extra="forbid")


class KbRegisterAcp(_Request):
    name: str = Field(min_length=1, max_length=100)
    executable: str = Field(min_length=1, max_length=4096)
    arguments: list[Annotated[str, Field(max_length=1024)]] = Field(default_factory=list, max_length=24)
    slot: LocalAcpSlot | None = None
    confirm_local_execution: StrictBool = False


class KbAgentModel(BaseModel):
    id: str
    label: str
    #: Empty when the agent has no reasoning levels (Hermes: set in Hermes itself).
    efforts: list[str]
    default_effort: str | None
    #: The provider section it is listed under (Hermes' provider; Codex/Claude Code: the agent itself).
    provider: str
    provider_label: str
    #: Human name ("Opus 5.5", "GPT-6.1 Sol") and a grey variant tag ("Fast", "1M"), 0.3.1 K4.
    name: str
    tag: str | None
    #: Shown in the picker; false while the provider is disabled even when selected.
    visible: bool
    #: Saved checkbox in Edit models, independent of the provider switch.
    selected: bool
    #: What the default rule alone would do ("Show defaults").
    default_visible: bool
    favorite: bool
    #: V4: verified adapter/catalog image modality capability (``null`` = undeclared).
    supports_image: bool | None = None
    input_modalities: list[str] = Field(default_factory=list)


class KbAgentProvider(BaseModel):
    id: str
    label: str
    #: Enabled in Edit models; a disabled provider cannot receive turns.
    visible: bool
    #: Models shown / all models of the provider.
    shown: int
    total: int


class KbAgentInstallInfo(BaseModel):
    docs_url: str
    #: For "How to install manually": paste into Terminal.
    manual_command: str
    #: When SKAZ last checked the official instructions (YYYY-MM-DD).
    checked_on: str


class KbManualAgentInstall(BaseModel):
    """Display text only: neither an installer recipe nor ACP registration."""

    #: The verified target, not a claim about the current host.
    platform: Literal["darwin"]
    architecture: Literal["arm64"]
    docs_url: str
    checked_on: str
    #: Copy verbatim when present. ``null`` means no verified command for the current host.
    command: str | None
    #: Short instruction, or the explanation when there is no command.
    message: str


class KbAgentFirstRun(BaseModel):
    """Hermes is checked once with SKAZ's own folder (B10); nothing starts until the user asks."""

    #: The one-time check passed; SKAZ may start Hermes.
    checked: bool
    #: What the check does (shown on the card before it runs).
    note: str


class KbAgentLastChoice(BaseModel):
    """The model and reasoning last chosen for this agent in the message field; ``model: null`` = as set
    in the agent. A new chat and a switch to this agent start from it (models screen v2)."""

    model: str | None
    effort: str | None


class KbAgentWebSearch(BaseModel):
    """W-2: whether this agent can search the web with the user's approval of each query; why not, in
    plain words. W-3b: Codex, Hermes and OpenCode search through SKAZ's ``skaz_web_search``, run by
    ``through``'s own search in a separate query-only run (available while a searcher is connected)."""

    available: bool
    reason: str | None
    through: Literal["codex", "claude_code"] | None = None


class KbAgent(BaseModel):
    id: KbChatEngineId
    personal_profile_available: bool = False
    name: str
    state: KbAgentState
    installed: bool
    version: str | None
    min_version: str
    signed_in: bool
    incompatible: bool
    #: Plain-English reason when not ready.
    reason: str | None
    #: What fixes it: install / update / login (Hermes: model setup) / check again.
    action: KbAgentAction | None
    models: list[KbAgentModel]
    #: The model chosen inside the agent (Hermes: in SKAZ's own Hermes folder).
    current_model: str | None
    install: KbAgentInstallInfo | None
    #: The running install/update/first-check task, if any.
    install_task: str | None
    checked_at: str
    #: Agents SKAZ starts only after a one-time check (Hermes); ``null`` for the others.
    first_run: KbAgentFirstRun | None
    #: How the agent asks the user a question: its own tool, or SKAZ's (the card says
    #: "Questions: through SKAZ" — known before a chat, not during it; Q-A1).
    questions: Literal["native", "skaz"] = "skaz"
    last_choice: KbAgentLastChoice | None = None
    #: Shown in the composer's agent picker (0.3.1 K2; the default agent always is).
    visible: bool
    #: Provider sections of its models, in the agent's order.
    providers: list[KbAgentProvider]
    #: W-2: the agent's own web search in chats (asked before each query), or why it is off.
    web_search: KbAgentWebSearch = KbAgentWebSearch(available=False, reason=None)
    #: V4: transport-level image capability probe (``null`` until probed).
    visual_transport: bool | None = None
    visual_transport_reason: str | None = None


class KbAgentWithManualInstall(KbAgent):
    #: Only offered in the curated missing slots; keep other agent rows unchanged.
    manual_install: KbManualAgentInstall


KbAgentRow = KbAgentWithManualInstall | KbAgent


class KbFavoriteModel(BaseModel):
    engine: KbEngineId
    model: str


class KbAgents(BaseModel):
    agents: list[KbAgentRow]
    #: Engine for new chats (Settings → Models).
    default: KbChatEngineId
    #: Starred models, in the order they were added (top of the picker).
    favorites: list[KbFavoriteModel]


KbModelChangeKind = Literal["agent", "provider", "model", "favorite", "defaults", "hide_all"]


class KbModelChange(_Request):
    kind: KbModelChangeKind
    engine: KbEngineId
    provider: str | None = Field(default=None, max_length=200)
    model: str | None = Field(default=None, max_length=300)
    #: agent / provider / model: shown; favorite: starred. Ignored by defaults / hide_all.
    value: bool = True


class KbModelChanges(_Request):
    changes: list[KbModelChange] = Field(min_length=1, max_length=500)


class KbAgentDefault(_Request):
    engine: KbChatEngineId


class KbInstallStart(_Request):
    #: ``first_check``: Hermes' one-time check with SKAZ's own folder, only on this explicit request.
    action: KbInstallAction = "install"


class KbInstallLine(BaseModel):
    seq: int
    text: str
    at: str


class KbInstallStage(BaseModel):
    #: A real recipe step or the final installed-agent check, never a simulated Download stage.
    label: str
    state: Literal["pending", "running", "done", "error", "stopped"]


class KbInstallTask(BaseModel):
    id: str
    engine: KbEngineId
    action: KbInstallTaskAction
    state: KbInstallState
    #: Log lines after the requested ``after`` cursor.
    lines: list[KbInstallLine]
    #: Pass as ``after`` to get only newer lines.
    cursor: int
    #: Lines dropped from the start of a very long log.
    dropped: int
    reason: str | None
    version: str | None
    install: KbAgentInstallInfo
    started_at: str
    finished_at: str | None
    stages: list[KbInstallStage] = []
    #: The last attempted step, with its exact argv safely quoted for Terminal.
    manual_command: str | None = None


class KbAgentLogin(_Request):
    #: Codex only: the ChatGPT privacy consent the existing sign-in flow requires.
    consent: bool = False


class KbAgentLoginResult(BaseModel):
    engine: KbEngineId
    #: ``terminal``: the agent's own sign-in/setup opened in Terminal; ``browser``: open ``url``.
    method: Literal["terminal", "browser"]
    url: str | None
    message: str


class KbAgentSignIn(BaseModel):
    """A sign-in started in this SKAZ: ``waiting`` while the browser page or Terminal window is open,
    then ``done`` (check the agent now) or ``failed``; ``idle`` when none was started."""

    engine: KbEngineId
    method: Literal["terminal", "browser"] | None
    state: Literal["idle", "waiting", "done", "failed"]


# -- Hermes providers (0.3.1 K1/K3) -----------------------------------------------------------

KbHermesProviderGroup = Literal["subscription", "api_key", "cloud"]
KbHermesCredentialState = Literal["ready", "limited", "signed_out", "error"]


class KbHermesCredential(BaseModel):
    """One credential Hermes keeps for a provider; never the key or token itself."""

    #: 1-based place in Hermes' list for the provider (its try order).
    index: int
    id: str
    label: str
    #: ``oauth`` (a sign-in) or ``api_key``.
    auth_type: str
    priority: int
    state: KbHermesCredentialState
    #: ``limited``: when Hermes tries it again (ISO-8601 UTC), if it said.
    until: str | None
    #: Hermes' own status words ("rate-limited (429)").
    detail: str | None
    #: Hermes' next pick for this provider.
    current: bool


class KbHermesProvider(BaseModel):
    id: str
    name: str
    credentials: list[KbHermesCredential]
    #: Hermes' free tier ("Free tier · <model>"), not a credential the user added.
    free_tier: str | None
    #: 0 = Hermes' main provider, 1.. = its fallback chain; ``null`` = not in Hermes' order.
    order: int | None


class KbHermesCatalogItem(BaseModel):
    id: str
    name: str
    group: KbHermesProviderGroup
    keywords: str


class KbHermesTerminal(BaseModel):
    """The Terminal window SKAZ opened for Hermes: still running, done, or stopped with an error."""

    provider: str | None
    title: str
    state: Literal["running", "done", "failed"]
    started_at: str


class KbHermesProviders(BaseModel):
    state: Literal["ready", "not_installed", "unavailable"]
    reason: str | None
    providers: list[KbHermesProvider]
    catalog: list[KbHermesCatalogItem]
    #: When the catalog was last checked against Hermes' own provider list.
    catalog_checked: str
    terminal: KbHermesTerminal | None
    read_at: str


class KbHermesProviderAdd(_Request):
    provider: str = Field(min_length=1, max_length=64)
    group: KbHermesProviderGroup


class KbHermesKeyAdd(_Request):
    #: The key's name in Hermes (``--label``); the key itself is pasted in Terminal, never sent here.
    label: str = Field(min_length=1, max_length=80)


class KbHermesCredentialMove(_Request):
    #: 0 = tried first.
    priority: int = Field(ge=0, le=100)
