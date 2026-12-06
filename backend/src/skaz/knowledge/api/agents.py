"""``/kb/agents``: the agent catalogue, chat choice, and desktop-only setup."""
from __future__ import annotations

import asyncio
import platform
import sys
from collections.abc import Mapping
from typing import Annotated, Any, cast

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from ...gateways.codex_connection import MIN_CODEX_VERSION
from ...native_io import disk_call
from ..agents.claude_code import MIN_CLAUDE_VERSION
from ..agents.engine import BuiltinEngineId, EngineId
from ..agents.hermes import CHECKING_NOTE, MIN_HERMES_VERSION
from ..agents.hub import AgentsHub
from ..agents.last_choice import LastChoice
from ..agents.model_prefs import Change, ModelPrefs, PrefsError
from ..agents.opencode import MIN_OPENCODE_VERSION
from ..agents.registry import NO_SIGN_OUT, AgentView, EngineUnavailable
from ..agents.web import TOOL_WEB, web_support
from ..agents.web_runner import known_searcher
from ..errors import KnowledgeError
from ..install.recipes import Recipe
from ..install.system import dotted
from ..install.tasks import InstallTask
from ..permissions.ask_tool import NATIVE_QUESTIONS
from .schemas_agents import (
    KbAgent,
    KbAgentDefault,
    KbAgentFirstRun,
    KbAgentInstallInfo,
    KbAgentLastChoice,
    KbAgentLogin,
    KbAgentLoginResult,
    KbAgentModel,
    KbAgentProvider,
    KbAgentRow,
    KbAgents,
    KbAgentSignIn,
    KbAgentWebSearch,
    KbAgentWithManualInstall,
    KbChatEngineId,
    KbEngineId,
    KbFavoriteModel,
    KbInstallLine,
    KbInstallStage,
    KbInstallStart,
    KbInstallTask,
    KbManualAgentInstall,
    KbModelChanges,
    KbRegisterAcp,
)

router = APIRouter(prefix="/kb/agents", tags=["kb"])
MIN_VERSIONS: dict[EngineId, str] = {
    "codex": dotted(MIN_CODEX_VERSION), "claude_code": dotted(MIN_CLAUDE_VERSION),
    "hermes": dotted(MIN_HERMES_VERSION), "opencode": dotted(MIN_OPENCODE_VERSION),
}
MAX_WAIT_S = 25.0
# Static display text checked on 2026-12-03. Do not feed these strings to the installer or an adapter.
_MANUAL_INSTALL = {
    "pi": ("curl -fsSL https://pi.dev/install.sh | sh", "https://docs.pi.dev/latest/quickstart"),
    "cursor": ("curl https://cursor.com/install -fsS | bash",
               "https://docs.grok.com/build/agents-window/help/ai-features/self-hosted-machines"),
    "omp": ("curl -fsSL https://omp.sh/install | sh", "https://github.com/can1357/oh-my-pi#install"),
    "grok": ("curl -fsSL https://x.ai/cli/unified/install.sh | bash", "https://docs.grok.com/build/overview"),
}


def get_hub(request: Request) -> AgentsHub:
    return cast(AgentsHub, request.app.state.runtime.kb_agents)


HubDep = Annotated[AgentsHub, Depends(get_hub)]


def _http(error: KnowledgeError) -> HTTPException:
    return HTTPException(status_code=error.status_code, detail=error.message)


def _install_info(recipe: Recipe) -> KbAgentInstallInfo:
    return KbAgentInstallInfo(docs_url=recipe.docs_url, manual_command=recipe.manual_command,
                              checked_on=recipe.checked_on)


def _manual_install(engine: EngineId) -> KbManualAgentInstall | None:
    entry = _MANUAL_INSTALL.get(engine)
    if entry is None:
        return None
    command, docs_url = entry
    supported = sys.platform == "darwin" and platform.machine().lower() == "arm64"
    return KbManualAgentInstall(
        platform="darwin", architecture="arm64", docs_url=docs_url, checked_on="2026-12-03",
        command=command if supported else None,
        message=("Copy this command and run it yourself in Terminal. Installing does not register it in SKAZ."
                 if supported else "No installation command has been verified for this platform. "
                 "Only macOS on Apple silicon (arm64) has been checked."),
    )


#: Key of each agent's last chat choice inside the data :func:`read_prefs` returns.
LAST_CHOICES = "_last_chat"


def agent_view(hub: AgentsHub, view: AgentView, prefs: Mapping[str, Any] | None = None) -> KbAgent:
    """``prefs``: ``ModelPrefs.raw()`` read off the event loop (:func:`read_prefs`), else read here."""
    status = view.status
    running = hub.installs.running_for(view.engine)
    state, action = hub.state(view)
    first = view.first_run
    listed = ModelPrefs(hub.registry.settings).agent(view.engine, view.models, view.name, prefs)
    remembered = prefs.get(LAST_CHOICES) if prefs is not None else None
    choices = remembered if isinstance(remembered, dict) else LastChoice(hub.registry.settings).all()
    last = choices.get(view.engine)
    recipe = hub.installs.recipes.get(view.engine)
    manual = _manual_install(view.engine) if status.missing else None
    row_type = KbAgentWithManualInstall if manual is not None else KbAgent
    manual_fields = {"manual_install": manual} if manual is not None else {}
    return row_type(
        id=view.engine, name=view.name, state=state, installed=status.installed, version=status.version,
        personal_profile_available=status.installed and view.engine in hub.registry.personal,
        min_version=MIN_VERSIONS.get(view.engine, 'ACP 1'), signed_in=status.signed_in,
        incompatible=status.incompatible,
        reason=CHECKING_NOTE if state == "preparing" else status.reason, action=action,
        first_run=(KbAgentFirstRun(checked=first.checked, note=first.note) if first is not None else None),
        models=[KbAgentModel(id=m.option.id, label=m.option.label, efforts=list(m.option.efforts),
                             default_effort=m.option.default_effort, provider=m.display.provider,
                             provider_label=m.display.provider_label, name=m.display.name, tag=m.display.tag,
                             visible=m.visible, selected=m.selected, default_visible=m.default_visible,
                             favorite=m.favorite,
                             supports_image=m.option.supports_image,
                             input_modalities=list(m.option.input_modalities))
                for m in listed.models],
        visible=listed.visible,
        providers=[KbAgentProvider(id=p.id, label=p.label, visible=p.visible, shown=p.shown, total=p.total)
                   for p in listed.providers],
        current_model=view.current_model, install=_install_info(recipe) if recipe is not None else None,
        install_task=running.id if running else None, checked_at=view.checked_at,
        questions="native" if view.engine in NATIVE_QUESTIONS else "skaz",
        last_choice=KbAgentLastChoice(model=last[0], effort=last[1]) if last is not None else None,
        web_search=_web_search(hub, view.engine),
        visual_transport=_visual_transport(hub, view.engine)[0],
        visual_transport_reason=_visual_transport(hub, view.engine)[1],
        **manual_fields,
    )


def _visual_transport(hub: AgentsHub, engine_id: str) -> tuple[bool | None, str | None]:
    engines = getattr(hub.registry, "engines", None)
    engine = engines.get(engine_id) if isinstance(engines, dict) else None
    if engine is None:
        return None, None
    probe = getattr(engine, "_transport_probe", None) or getattr(engine, "visual_transport_probe", None)
    if probe is None:
        return None, None
    return bool(getattr(probe, "transport_supports_image", False)), getattr(probe, "reason", None)


def _web_search(hub: AgentsHub, engine_id: str) -> KbAgentWebSearch:
    """W-2: the engine itself (it may have turned its web search off) or, without one, its id.
    W-3b: Codex, Hermes and OpenCode — through the searcher the latest checks show connected."""
    engines = getattr(hub.registry, "engines", None)
    engine = engines.get(engine_id, engine_id) if isinstance(engines, dict) else engine_id
    searcher = known_searcher(hub.registry, engine_id) if engine_id in TOOL_WEB else None
    support = web_support(engine, searcher)
    return KbAgentWebSearch(available=support.available, reason=support.reason,
                            through=cast(Any, support.through))


def task_view(task: InstallTask, after: int) -> KbInstallTask:
    lines = task.after(after)
    cursor = lines[-1].seq if lines else max(after, 0)
    return KbInstallTask(
        id=task.id, engine=cast(BuiltinEngineId, task.engine), action=task.action, state=task.state,
        lines=[KbInstallLine(seq=line.seq, text=line.text, at=line.at) for line in lines], cursor=cursor,
        dropped=task.dropped, reason=task.reason, version=task.version, install=_install_info(task.recipe),
        started_at=task.started_at, finished_at=task.finished_at,
        stages=[KbInstallStage(label=stage.label, state=stage.state) for stage in task.stages],
        manual_command=task.manual_command,
    )


async def read_prefs(hub: AgentsHub) -> dict[str, Any]:
    """Picker preferences and each agent's last chat choice, read off the event loop (database reads)."""
    def read() -> dict[str, Any]:
        data = ModelPrefs(hub.registry.settings).raw()
        data[LAST_CHOICES] = LastChoice(hub.registry.settings).all()
        return data
    return await disk_call(read)


@router.get("")
async def list_agents(hub: HubDep) -> KbAgents:
    views = await hub.registry.views()
    default = await disk_call(hub.registry.chat_default)
    prefs = ModelPrefs(hub.registry.settings)
    data = await read_prefs(hub)
    favorites = prefs.favorites(data)
    return KbAgents(agents=[agent_view(hub, view, data) for view in views], default=default,
                    favorites=[KbFavoriteModel(engine=cast(BuiltinEngineId, engine), model=model)
                               for engine, model in favorites if engine in MIN_VERSIONS
                               and prefs.blocked_route(engine, model, data) is None])


@router.put("/default")
async def set_default_agent(body: KbAgentDefault, hub: HubDep) -> KbAgents:
    try:
        await disk_call(hub.registry.set_default, body.engine)
    except KnowledgeError as error:
        raise _http(error) from error
    # The default agent is always in the picker (0.3.1 K2).
    await disk_call(ModelPrefs(hub.registry.settings).apply, [Change("agent", body.engine, value=True)],
                    default_engine=body.engine, models={}, names={})
    return await list_agents(hub)


@router.patch("/models")
async def change_models(body: KbModelChanges, hub: HubDep) -> KbAgents:
    """Show / hide agents, providers and models in the picker; star models; Show defaults / Hide all."""
    refresh = {item.engine for item in body.changes if item.kind == "provider" and item.value}
    views = await asyncio.gather(*(hub.registry.view(engine, refresh=engine in refresh)
                                   for engine in MIN_VERSIONS))
    default = await disk_call(hub.registry.default)
    changes = [Change(item.kind, item.engine, item.provider, item.model, item.value) for item in body.changes]
    try:
        await disk_call(ModelPrefs(hub.registry.settings).apply, changes, default_engine=default,
                        models={view.engine: view.models for view in views},
                        names={view.engine: view.name for view in views})
    except PrefsError as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error
    return await list_agents(hub)


@router.post("/{engine}/check")
async def check_agent(engine: KbChatEngineId, hub: HubDep) -> KbAgentRow:
    try:
        view = await hub.registry.view(engine, refresh=True)
    except KnowledgeError as error:
        raise _http(error) from error
    return agent_view(hub, view, await read_prefs(hub))


@router.post('/acp', status_code=201)
async def register_acp(body: KbRegisterAcp, hub: HubDep) -> KbAgent:
    """The app bearer and an explicit desktop confirmation are required; never called by a tool."""
    if not body.confirm_local_execution:
        raise HTTPException(422, 'Confirm the local executable and its exact arguments before registration.')
    try:
        ident = await hub.register_acp(body.name, body.executable, body.arguments, body.slot)
        return await check_agent(ident, hub)
    except KnowledgeError as error:
        raise _http(error) from error


@router.delete('/acp/{engine}', status_code=204)
async def revoke_acp(engine: KbChatEngineId, hub: HubDep) -> None:
    try:
        await hub.revoke_acp(engine)
    except KnowledgeError as error:
        raise _http(error) from error


@router.post("/{engine}/install", status_code=202)
async def install_agent(engine: KbEngineId, hub: HubDep, body: KbInstallStart | None = None) -> KbInstallTask:
    try:
        task = hub.installs.start(engine, body.action if body else "install")
    except KnowledgeError as error:
        raise _http(error) from error
    hub.registry.forget(engine)
    return task_view(task, 0)


@router.get("/install/{task_id}")
async def install_progress(task_id: str, hub: HubDep, after: Annotated[int, Query(ge=0)] = 0,
                           wait: Annotated[float, Query(ge=0, le=MAX_WAIT_S)] = 0) -> KbInstallTask:
    try:
        task = hub.installs.get(task_id)
    except KnowledgeError as error:
        raise _http(error) from error
    await task.wait_change(after, wait)
    return task_view(task, after)


@router.post("/install/{task_id}/cancel")
async def cancel_install(task_id: str, hub: HubDep) -> KbInstallTask:
    try:
        task = await hub.installs.cancel(task_id)
    except KnowledgeError as error:
        raise _http(error) from error
    return task_view(task, 0)


@router.post("/{engine}/login")
async def login_agent(engine: KbEngineId, hub: HubDep,
                      body: KbAgentLogin | None = None) -> KbAgentLoginResult:
    try:
        outcome = await hub.registry.login(engine, consent=bool(body and body.consent))
    except EngineUnavailable as error:
        raise _http(error) from error
    return KbAgentLoginResult(engine=engine, method=outcome.method, url=outcome.url,
                              message=outcome.message)


@router.get("/{engine}/sign-in")
async def sign_in_progress(engine: KbEngineId, hub: HubDep,
                           wait: Annotated[float, Query(ge=0, le=MAX_WAIT_S)] = 0) -> KbAgentSignIn:
    """The sign-in started from SKAZ (no agent command runs): waits up to ``wait`` s while it is open."""
    view = await hub.registry.wait_sign_in(engine, wait)
    return KbAgentSignIn(engine=engine, method=view.method, state=view.state)


@router.post("/{engine}/logout")
async def logout_agent(engine: KbEngineId, hub: HubDep, request: Request) -> KbAgent:
    """Sign out of an agent in SKAZ's own folder only, then check it again: Codex (``account/logout``
    in SKAZ's ``CODEX_HOME``), OpenCode (``opencode auth logout`` per provider in SKAZ's folder) and
    Claude Code (``claude auth logout`` in SKAZ's ``CLAUDE_CONFIG_DIR``; Claude Code elsewhere on this Mac
    stays signed in). Hermes signs in per provider: 409 with the reason.
    N6 (decision 9): the chats' live sessions with the agent are deleted first (what can't be deleted
    now stays queued and is retried).
    """
    chats = getattr(request.app.state.runtime, "kb_chats", None)
    if chats is not None and engine not in NO_SIGN_OUT:
        await chats.end_sessions(engine)
    try:
        view = await hub.registry.logout(engine)
    except EngineUnavailable as error:
        raise _http(error) from error
    return agent_view(hub, view, await read_prefs(hub))
