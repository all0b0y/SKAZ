"""Desktop defaults distinguish a display placeholder from permission to send to an agent."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from pathlib import Path
from secrets import token_urlsafe
from typing import Any

import httpx
import pytest

from skaz.gateways.codex_connection import CodexConnection
from skaz.knowledge import account_service
from skaz.knowledge.agents.background_registry import BackgroundAgentRegistry
from skaz.knowledge.agents.codex import CodexEngine
from skaz.knowledge.agents.engine import AgentTurn, Completed, EngineId, Failed, TurnMessage, collect
from skaz.knowledge.agents.fake import FakeEngine
from skaz.knowledge.agents.hermes import HermesEngine
from skaz.knowledge.agents.hub import build_agents_hub
from skaz.knowledge.agents.opencode import OpenCodeEngine
from skaz.knowledge.agents.redraw_choice import RedrawChoice
from skaz.knowledge.agents.registry import DEFAULT_ENGINE_KEY, EngineUnavailable
from skaz.knowledge.memory.service import AGENT_KEY
from skaz.knowledge.store.database import KnowledgeDatabase
from skaz.knowledge.store.repositories import SettingsRepository
from skaz.knowledge.study.agent import StudyAgent, choose, study_agent
from skaz.knowledge.study.judge import offered


@pytest.fixture
def desktop(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")


@pytest.fixture
def agent_settings() -> Iterator[SettingsRepository]:
    db = KnowledgeDatabase(":memory:")
    try:
        yield SettingsRepository(db)
    finally:
        assert db.close()


@pytest.mark.usefixtures("desktop")
async def test_old_default_requires_consent_before_background_use(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    runtime = kb_app.state.runtime
    settings = runtime.kb.settings
    settings.set(DEFAULT_ENGINE_KEY, "claude_code")
    prefs = (await kb_client.get("/kb/agents/prefs")).json()
    assert prefs["default"] == runtime.kb_background_agents.default() == "codex"
    assert prefs["requires_agent_choice"]
    assert settings.get(DEFAULT_ENGINE_KEY) == "claude_code"
    assert runtime.kb_ingest.engines(None) is None
    assert runtime.kb_ingest.engines("opencode").id == "opencode"
    with pytest.raises(EngineUnavailable, match="Settings"):
        study_agent(settings)
    with pytest.raises(EngineUnavailable, match="Settings"):
        study_agent(settings, AGENT_KEY)
    choose(settings, StudyAgent("hermes", "an-explicit-model"))
    assert study_agent(settings).engine == "hermes"
    flows = (await kb_client.get("/kb/settings/privacy")).json()["flows"]
    assert not any(f["where"].startswith("Codex") and f["enabled"] for f in flows)
    assert any("Settings" in f["where"] for f in flows)
    changed = await kb_client.put("/kb/agents/prefs/default", json={"engine": "codex"})
    assert changed.status_code == 200
    assert not changed.json()["requires_agent_choice"]
    assert runtime.kb_ingest.engines(None).id == study_agent(settings, AGENT_KEY).engine == "codex"
    assert study_agent(settings).engine == "hermes"


@pytest.mark.usefixtures("desktop")
async def test_new_desktop_has_no_migration_prompt(kb_client: httpx.AsyncClient) -> None:
    prefs = (await kb_client.get("/kb/agents/prefs")).json()
    assert prefs["default"] == "codex" and not prefs["requires_agent_choice"]
    assert (await kb_client.put("/kb/agents/default", json={"engine": "claude_code"})).status_code == 422


@pytest.mark.usefixtures("desktop")
@pytest.mark.parametrize(("name", "model"), [
    ("codex", "gpt"), ("hermes", "openrouter:example"), ("opencode", "deepseek/example"),
])
async def test_background_rechecks_the_exact_account_after_waiting_and_while_cached(
    agent_settings: SettingsRepository, tmp_path: Path, name: EngineId, model: str,
) -> None:
    engines: dict[EngineId, FakeEngine] = {
        agent: FakeEngine(agent) for agent in ("codex", "hermes", "opencode", "claude_code")
    }
    checks = []
    issue: str | None = None

    async def check(agent: str, request_model: str | None) -> str | None:
        checks.append((agent, request_model))
        return issue

    data = tmp_path / "data"
    hub = build_agents_hub(data, settings=agent_settings, codex=CodexConnection(data / "codex" / "account"),
                           engines=engines, route_problem=check)
    agent = await BackgroundAgentRegistry(lambda: hub.registry).require_known(name)
    turn = AgentTurn("queued", (), "", None, model=model)
    assert hub.gate
    async with hub.gate.exclusive(name):
        task = asyncio.create_task(collect(agent.run(turn)))
        await asyncio.sleep(0)
        assert not checks
        issue = "Select your account again."
    failed = (await task).terminal
    assert isinstance(failed, Failed) and failed.unsent and failed.permanent
    assert failed.message == issue and not engines[name].turns
    issue = None
    next_turn = AgentTurn("retry", (), "", None, model=model)
    assert isinstance((await collect(agent.run(next_turn))).terminal, Completed)
    assert engines[name].turns == [next_turn]
    assert checks == [(name, model), (name, model)]


@pytest.mark.usefixtures("desktop")
async def test_background_check_failure_cannot_send_or_disclose_secrets(
    kb_app: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = kb_app.state.runtime
    marker = token_urlsafe()
    checked = []

    async def unavailable(agent: str, model: str | None) -> str | None:
        checked.append((agent, model))
        raise OSError(marker)

    monkeypatch.setattr(runtime.accounts, "route_problem", unavailable)
    engine = runtime.kb_ingest.engines("codex")
    result = (await collect(engine.run(AgentTurn("wiki", (), "", None, model="gpt")))).terminal
    assert checked == [("codex", "gpt")]
    assert isinstance(result, Failed) and result.unsent and result.permanent and marker not in result.message


@pytest.mark.usefixtures("desktop")
@pytest.mark.parametrize("name", ["hermes", "opencode"])
@pytest.mark.parametrize("change", [False, True])
async def test_native_background_default_is_checked_against_the_acp_recipient(
    tmp_path: Path, agent_settings: SettingsRepository, name: EngineId, change: bool,
) -> None:
    from tests.knowledge.agent_fakes import FakeCli
    from tests.knowledge.opencode_fake import FakeOpenCode
    from tests.knowledge.test_agent_hermes import scenario
    from tests.knowledge.test_agent_opencode import V2_ID, v2_scenario

    checks = []

    async def check(agent: str, model: str | None) -> str | None:
        checks.append((agent, model))
        return None if change else "Reconnect the selected account."

    async def revision() -> str:
        return "changed" if change and checks else "initial"

    fake: FakeCli | FakeOpenCode
    if name == "hermes":
        expected = "custom:probe-model"
        fake = FakeCli(tmp_path / "bin", "hermes", scenario())
    else:
        expected = V2_ID
        plan = v2_scenario()
        for option in plan["session_new"]["configOptions"]:
            if option["category"] == "model":
                option["currentValue"] = expected
        fake = FakeOpenCode(tmp_path / "bin", plan)
    data = tmp_path / "data"
    hub = build_agents_hub(data, settings=agent_settings, codex=CodexConnection(data / "codex" / "account"),
                           user_home=tmp_path / "home", locate_cli=fake.locate, route_problem=check,
                           route_revision=revision)
    agent = hub.registry.engine(name)
    assert isinstance(agent, (HermesEngine, OpenCodeEngine))
    if isinstance(agent, HermesEngine):
        agent.mark_checked()
    turn = AgentTurn("native", (TurnMessage("user", "Test request"),), "Private task instructions.", None)
    events = [event async for event in agent.run(turn)]
    await agent.settle_history()
    assert checks == [(name, expected)]
    assert len(events) == 1 and isinstance(events[0], Failed)
    assert events[0].unsent and events[0].permanent
    assert ("changed" if change else "Reconnect") in events[0].message
    for item in fake.records("received"):
        if item["message"].get("method") == "session/prompt":
            assert name == "hermes" and item["message"]["params"]["prompt"][0]["text"] == "/tools"


@pytest.mark.usefixtures("desktop")
@pytest.mark.parametrize("unreadable", [False, True])
async def test_codex_rechecks_account_revision_before_turn_start(
    tmp_path: Path, agent_settings: SettingsRepository, unreadable: bool,
) -> None:
    from tests.knowledge.test_codex_engine import FakeConnection

    connection = FakeConnection(tmp_path)
    marker = token_urlsafe()

    async def revision() -> str | None:
        if not connection.spawned:
            return None
        if unreadable:
            raise OSError(marker)
        return "changed"

    data = tmp_path / "data"
    hub = build_agents_hub(data, settings=agent_settings, codex=CodexConnection(data / "codex" / "account"),
                           codex_engine=CodexEngine(connection, None), route_revision=revision)
    turn = AgentTurn("wiki", (TurnMessage("user", "case:stream"),), "Private task.", None)
    result = (await collect(hub.registry.engine("codex").run(turn))).terminal
    assert isinstance(result, Failed) and result.unsent and result.permanent
    assert marker not in result.message and not connection.received("turn/start")
    assert connection.spawned == 1


@pytest.mark.usefixtures("desktop")
@pytest.mark.parametrize("effective", ["another-provider/other", None])
async def test_opencode_does_not_prompt_when_the_selected_model_was_not_applied(
    tmp_path: Path, effective: str | None,
) -> None:
    from tests.knowledge.test_agent_opencode import V2_ID, drain, engine_for, turn, v2_scenario

    plan = v2_scenario(applied_model=effective)
    if not effective:
        plan["set_model"]["configOptions"] = []
    agent, fake = engine_for(tmp_path, plan)
    events = await drain(agent, turn(model=V2_ID, effort=None, tools=None))
    assert isinstance(events[-1], Failed) and events[-1].unsent
    assert fake.received("session/set_config_option") and not fake.received("session/prompt")


@pytest.mark.usefixtures("desktop")
async def test_unlisted_study_and_explore_model_does_not_switch_the_provider(
    agent_settings: SettingsRepository, tmp_path: Path,
) -> None:
    from skaz.knowledge.errors import KnowledgeError

    engines: dict[EngineId, FakeEngine] = {
        agent: FakeEngine(agent) for agent in ("codex", "hermes", "opencode", "claude_code")
    }
    data = tmp_path / "data"
    hub = build_agents_hub(data, settings=agent_settings, codex=CodexConnection(data / "codex" / "account"),
                           engines=engines)
    background = BackgroundAgentRegistry(lambda: hub.registry)
    await background.require_known("opencode")
    with pytest.raises(KnowledgeError, match="model"):
        offered(background, "opencode", "former-provider/model", None)


@pytest.mark.usefixtures("desktop")
async def test_privacy_uses_the_explicit_redraw_and_study_routes(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    settings = kb_app.state.runtime.kb.settings
    choose(settings, StudyAgent("hermes", "study-model"))
    RedrawChoice(engine="opencode", model="diagram-model").save(settings)
    flows = (await kb_client.get("/kb/settings/privacy")).json()["flows"]
    assert any("Study" in f["when"] and f["where"].startswith("Hermes") and f["enabled"] for f in flows)
    assert any("redraw" in f["when"] and f["where"].startswith("OpenCode") and f["enabled"] for f in flows)


@pytest.mark.usefixtures("desktop")
async def test_privacy_distinguishes_the_chat_from_background_routes_and_storage(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def check(*args: object) -> str:
        return "ok"

    async def signed_in(*args: object) -> bool:
        return True

    monkeypatch.setattr(account_service, "check_provider", check)
    monkeypatch.setattr(account_service, "signin_state", signed_in)
    key = token_urlsafe()
    created = await kb_client.post("/kb/accounts", json={
        "kind": "key", "provider": "openai", "key": key, "agents": ["codex"],
    })
    assert created.status_code == 200
    signed = await kb_client.post("/kb/accounts", json={
        "kind": "signin", "provider": "chatgpt", "agents": ["codex"],
    })
    assert signed.status_code == 200
    response = await kb_client.get("/kb/settings/privacy")
    assert key not in response.text and key[-4:] not in response.text
    flows = response.json()["flows"]
    assert any("encrypted" in f["what"] and "copies" in f["what"] for f in flows)
    assert any("this chat" in f["where"] for f in flows)
    assert not any("Claude Code" in f["where"] for f in flows)
    assert any("Codex" in f["where"] and "API key" in f["where"] for f in flows)
    assert "ChatGPT" not in response.text
    selected = await kb_client.put("/kb/agents/codex/accounts", json={
        "account_ids": list(reversed(signed.json()["agents"]["codex"])),
    })
    assert selected.status_code == 200
    changed = await kb_client.get("/kb/settings/privacy")
    assert "ChatGPT" in changed.text
    assert "OpenAI (API key)" not in changed.text
