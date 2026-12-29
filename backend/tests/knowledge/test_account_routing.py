"""Account routing at the public API, with only disposable provider adapters."""

from __future__ import annotations

from secrets import token_urlsafe
from typing import Any

import httpx
import pytest

from skaz.knowledge import account_delivery, account_service
from tests.knowledge.test_opencode_keys import Store

ACCOUNTS = "/kb/accounts"


@pytest.fixture(autouse=True)
def desktop(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")


@pytest.fixture
def setup(kb_app: Any, monkeypatch: pytest.MonkeyPatch) -> Any:
    runtime = kb_app.state.runtime
    replies: dict[str, Any] = {"probe": "ok", "codex": True, "opencode": True}
    store = Store({})
    engine = runtime.kb_agents.registry.engines["opencode"]

    async def check(*args: object) -> str:
        return replies["probe"]

    async def status(_runtime: Any, agent: str, provider: str) -> bool | None:
        return replies.get(agent)

    async def external(_runtime: Any) -> list[tuple[str, str]]:
        return []

    monkeypatch.setattr(account_service, "check_provider", check)
    monkeypatch.setattr(account_service, "signin_state", status)
    monkeypatch.setattr(account_service, "external_accounts", external)
    monkeypatch.setattr(engine, "connections", store.connections)
    monkeypatch.setattr(engine, "change_credentials", store.change_credentials)
    return runtime, replies, store


async def add(client: httpx.AsyncClient, provider: str, agents: list[str], marker: str = "") -> str:
    method = {"kind": "key", "key": marker} if marker else {"kind": "signin"}
    response = await client.post(ACCOUNTS, json={"provider": provider, "agents": agents, **method})
    assert response.status_code == 200
    return response.json()["accounts"][-1]["id"]


async def test_read_account_list_never_writes_to_an_agent(
    kb_client: httpx.AsyncClient, setup: Any
) -> None:
    _, _, store = setup
    await add(kb_client, "openrouter", ["opencode"], token_urlsafe())
    store.argv.clear()
    store.rows["openrouter"].insert(0, {"id": "fixture", "label": "Other work", "method": "key"})
    store.rows["anthropic"] = [{"id": "another", "label": "Other provider", "method": "key"}]
    result = await kb_client.get(ACCOUNTS)
    assert result.status_code == 200
    assert not store.argv
    assert [r["id"] for r in store.rows["anthropic"]] == ["another"]
    assert store.rows["openrouter"][0]["id"] == "fixture"
    store.argv.clear()
    view = (await kb_client.get(ACCOUNTS)).json()
    assert not store.argv
    assert "openrouter" in view["route_problems"]["opencode"]
    assert "anthropic" not in view["route_problems"]["opencode"]
    ordered = view["agents"]["opencode"]
    restored = await kb_client.put("/kb/agents/opencode/accounts",
                                   json={"account_ids": ordered, "select_id": ordered[0]})
    assert restored.status_code == 200
    assert not restored.json()["route_problems"].get("opencode")
    assert [v[0] for v in store.argv] == ["switch"]
    assert store.rows["openrouter"][1]["id"] == "fixture"


async def test_login_appended_after_key_does_not_change_codex_mode(
    kb_client: httpx.AsyncClient, setup: Any
) -> None:
    runtime, _, _ = setup
    key_id = await add(kb_client, "openai", ["codex"], token_urlsafe())
    login = await add(kb_client, "chatgpt", ["codex"])
    view = (await kb_client.get(ACCOUNTS)).json()
    assert view["agents"]["codex"] == [key_id, login]
    assert view["active"]["codex"] == {"openai": key_id}
    assert (runtime.config.data_dir / "codex/account/key-profile/auth.json").is_file()


@pytest.mark.parametrize("agent", ["codex", "opencode"])
async def test_refused_login_still_first(kb_client: httpx.AsyncClient, setup: Any, agent: str) -> None:
    runtime, replies, store = setup
    login = await add(kb_client, "chatgpt", [agent])
    key_id = await add(kb_client, "openai", [agent], token_urlsafe())
    replies[agent] = False
    response = await kb_client.post(f"{ACCOUNTS}/{login}/check")
    assert response.status_code == 200
    view = response.json()
    assert view["agents"][agent] == [login, key_id]
    assert view["active"][agent] == {"openai": login}
    assert [r["state"] for r in view["accounts"]] == ["refused", "ok"]
    if agent == "codex":
        assert not (runtime.config.data_dir / "codex/account/key-profile/auth.json").exists()
    else:
        assert "openai" not in store.rows
        assert not (runtime.config.data_dir / "agents/opencode/keys/openai.key").exists()
    ordered = await kb_client.put(f"/kb/agents/{agent}/accounts", json={"account_ids": [key_id, login]})
    assert ordered.status_code == 200
    assert ordered.json()["active"][agent] == {"openai": key_id}
    if agent == "codex":
        assert (runtime.config.data_dir / "codex/account/key-profile/auth.json").is_file()
    else:
        assert len(store.rows["openai"]) == 1


async def test_direct_client_excludes_refusal_and_requires_explicit_selection(
    kb_client: httpx.AsyncClient, setup: Any
) -> None:
    runtime, replies, store = setup
    first, second = token_urlsafe(), token_urlsafe()
    account = await add(kb_client, "openrouter", ["opencode"], first)
    other = await add(kb_client, "openrouter", ["opencode"], second)
    replies["probe"] = "refused"
    view = (await kb_client.post(f"{ACCOUNTS}/{account}/check")).json()
    assert [r["state"] for r in view["accounts"]] == ["refused", "ok"]
    assert store.secrets[-1] == second
    assert runtime.api_key("openrouter") is None
    assert (await kb_client.delete(f"{ACCOUNTS}/{account}")).status_code == 200
    assert runtime.api_key("openrouter") is None
    chosen = await kb_client.put(f"{ACCOUNTS}/{other}/direct")
    assert chosen.status_code == 200 and chosen.json()["direct"] == {"openrouter": other}
    assert runtime.api_key("openrouter") == second


async def test_quick_key_entry_rejects_a_failed_replacement(
    kb_client: httpx.AsyncClient,
    setup: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, replies, store = setup
    initial, other = token_urlsafe(), token_urlsafe()
    account = await add(kb_client, "openrouter", ["opencode"], initial)
    replies["probe"] = "refused"
    reject = await kb_client.patch(f"{ACCOUNTS}/{account}", json={"key": other})
    assert reject.status_code == 422 and runtime.api_key("openrouter") == initial
    path = "/kb/settings/keys/openrouter"
    assert (await kb_client.put(path, json={"key": other})).status_code == 422
    assert store.secrets == [initial]
    account_view = (await kb_client.get(ACCOUNTS)).json()["accounts"][0]
    assert account_view["id"] == account and account_view["state"] == "ok"
    assert runtime.api_key("openrouter") == initial


async def test_mixed_states_and_single_agent_detach(
    kb_client: httpx.AsyncClient, setup: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, replies, store = setup
    engine = runtime.kb_agents.registry.engines["opencode"]

    async def logout(provider: str) -> None:
        await engine._remove_stored(provider, oauth_only=True)

    monkeypatch.setattr(engine, "logout_provider", logout)
    store.rows["openai"] = [{"id": "browser", "method": "oauth"}, {"id": "outside", "method": "key"}]
    account = await add(kb_client, "chatgpt", ["codex"])
    replies["opencode"] = None
    assert await add(kb_client, "chatgpt", ["opencode"]) == account
    rows = (await kb_client.get(ACCOUNTS)).json()["accounts"]
    assert len(rows) == 1 and rows[0]["state"] == "ok"
    assert rows[0]["agent_states"] == {"codex": "ok", "opencode": "unchecked"}
    response = await kb_client.put("/kb/agents/opencode/accounts", json={"account_ids": []})
    assert response.status_code == 422
    signed_out = await kb_client.delete(f"/kb/agents/opencode/accounts/{account}")
    assert signed_out.status_code == 200
    assert store.rows["openai"] == [{"id": "outside", "method": "key"}]
    assert signed_out.json()["agents"] == {"codex": [account], "hermes": [], "opencode": []}
    assert signed_out.json()["accounts"][0]["agent_states"] == {"codex": "ok"}


async def test_old_default_in_bb(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    runtime = kb_app.state.runtime
    runtime.kb_agents.registry.set_default("claude_code")
    view = await kb_client.get("/kb/agents/prefs")
    assert view.status_code == 200 and view.json()["default"] == "codex"
    background = runtime.kb_background_agents
    assert background.default() == view.json()["default"]
    assert (await kb_client.put("/kb/agents/prefs/default", json={"engine": "hermes"})).status_code == 200
    assert background.default() == "hermes"


async def test_two_external_connections_are_counted_and_only_removable(
    kb_client: httpx.AsyncClient,
    setup: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, _, store = setup
    engine = runtime.kb_agents.registry.engines["opencode"]
    (engine.data_home / "opencode").mkdir(parents=True, exist_ok=True)
    store.rows["openrouter"] = [
        {"id": name, "label": name, "method": "key"} for name in ("Office", "Personal")
    ]
    monkeypatch.setattr(account_service, "external_accounts", account_delivery.external_accounts)
    result = (await kb_client.get(ACCOUNTS)).json()
    assert len(result["accounts"]) == 1
    row = result["accounts"][0]
    assert row["external_agent"] == "opencode" and row["provider"] == "openrouter"
    assert len(store.rows["openrouter"]) == 2 and not store.argv
    response = await kb_client.post(f"{ACCOUNTS}/{row['id']}/check")
    assert response.status_code == 409
    assert row["external_count"] == 2
    assert not store.argv and len(store.rows["openrouter"]) == 2
    # They live in SKAZ's own OpenCode folder, so SKAZ can remove them there.
    assert not (await kb_client.delete(f"{ACCOUNTS}/{row['id']}")).json()["accounts"]
    assert not store.rows["openrouter"]


async def test_no_assigned_agent_is_not_a_direct_client_preference(
    kb_client: httpx.AsyncClient,
    setup: Any,
) -> None:
    runtime, _, store = setup
    marker = token_urlsafe()
    await add(kb_client, "openrouter", [], marker)
    result = (await kb_client.get(ACCOUNTS)).json()
    assert not any(result["agents"].values()) and not store.argv
    assert runtime.api_key("openrouter") == marker


async def test_account_metadata_survives_unavailable_material(
    kb_client: httpx.AsyncClient,
    setup: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, _, _ = setup
    await add(kb_client, "openrouter", ["opencode"], token_urlsafe())
    monkeypatch.setattr(runtime.secrets, "stored_values", lambda: {})
    result = (await kb_client.get(ACCOUNTS)).json()
    assert result["accounts"][0]["state"] == "ok"
    assert result["problems"]["opencode"]


async def test_removal_does_not_activate_a_paid_backup(kb_client: httpx.AsyncClient, setup: Any) -> None:
    runtime, _, _ = setup
    login = await add(kb_client, "chatgpt", ["codex"])
    key = await add(kb_client, "openai", ["codex"], token_urlsafe())
    assert (await kb_client.delete(f"{ACCOUNTS}/{login}")).status_code == 409
    assert (await kb_client.delete(f"/kb/agents/codex/accounts/{login}")).status_code == 409
    assert not (runtime.config.data_dir / "codex/account/key-profile/auth.json").exists()
    assert (await kb_client.get(ACCOUNTS)).json()["agents"]["codex"] == [login, key]


async def test_direct_selection_survives_reopening_and_deletion(
    kb_client: httpx.AsyncClient, setup: Any,
) -> None:
    runtime, _, _ = setup
    first, second = token_urlsafe(), token_urlsafe()
    await add(kb_client, "openrouter", [], first)
    other = await add(kb_client, "openrouter", [], second)
    assert (await kb_client.put(f"{ACCOUNTS}/{other}/direct")).status_code == 200
    account_service.AccountService(runtime)
    assert runtime.api_key("openrouter") == second
    assert (await kb_client.delete(f"{ACCOUNTS}/{other}")).status_code == 200
    account_service.AccountService(runtime)
    assert runtime.api_key("openrouter") is None


async def test_same_path_replacement_advances_account_revision(
    kb_client: httpx.AsyncClient, setup: Any,
) -> None:
    runtime, _, _ = setup
    row = await add(kb_client, "openai", ["codex"], token_urlsafe())
    marker = runtime.config.data_dir / "agents/accounts-revision"
    original = marker.read_text()
    assert (await kb_client.get(ACCOUNTS)).status_code == 200
    assert (await kb_client.patch(f"{ACCOUNTS}/{row}", json={"label": "Office"})).status_code == 200
    assert marker.read_text() == original
    assert (await kb_client.patch(f"{ACCOUNTS}/{row}", json={"key": token_urlsafe()})).status_code == 200
    assert marker.read_text() != original


async def test_applied_mode_is_checked_on_both_switches_and_after_reopen(
    kb_client: httpx.AsyncClient, setup: Any,
) -> None:
    runtime, replies, _ = setup
    key = await add(kb_client, "openai", ["codex"], token_urlsafe())
    login = await add(kb_client, "chatgpt", ["codex"])
    view = (await kb_client.get(ACCOUNTS)).json()
    assert view["active"]["codex"] == view["applied"]["codex"] == {"openai": key}
    assert view["revision"]
    selection = "/kb/agents/codex/accounts"
    switched = (await kb_client.put(selection, json={"account_ids": [login, key]})).json()
    assert switched["applied"]["codex"] == {"openai": login}
    assert switched["revision"] != view["revision"]
    assert not (runtime.config.data_dir / "codex/account/key-profile/auth.json").exists()
    runtime.accounts = account_service.AccountService(runtime)
    replies["codex"] = False
    stale = (await kb_client.get(ACCOUNTS)).json()
    assert stale["active"]["codex"] == {"openai": login}
    assert not stale["applied"]["codex"] and stale["route_problems"]["codex"]["openai"]
    assert await runtime.accounts.route_problem("codex", "gpt-test")
    assert stale["revision"] == switched["revision"]
    renamed = (await kb_client.patch(f"{ACCOUNTS}/{key}", json={"label": "Office"})).json()
    assert not renamed["applied"]["codex"] and renamed["route_problems"] == stale["route_problems"]
    assert renamed["revision"] == switched["revision"]
    explicit = (await kb_client.put(selection, json={"account_ids": [key, login]})).json()
    assert explicit["applied"]["codex"] == {"openai": key}
    assert await runtime.accounts.route_problem("codex", "gpt-test") is None


async def test_disconnect_browser_without_logout_blocks_reuse_across_restart(
    kb_client: httpx.AsyncClient, setup: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, _, _ = setup
    logouts: list[str] = []

    async def logout() -> None:
        logouts.append("codex")

    monkeypatch.setattr(runtime.codex_connection, "logout", logout)
    login = await add(kb_client, "chatgpt", ["codex"])
    path = f"/kb/agents/codex/accounts/{login}/assignment"
    removed = await kb_client.delete(path)
    assert removed.status_code == 200 and not logouts
    runtime.accounts = account_service.AccountService(runtime)
    assert await runtime.accounts.route_problem("codex")
    assert not (await kb_client.get(ACCOUNTS)).json()["active"]["codex"]
    assert (await kb_client.delete(path)).status_code == 404
    await add(kb_client, "chatgpt", ["codex"])
    assert await runtime.accounts.route_problem("codex") is None
    assert not logouts


async def test_failed_login_commit_does_not_log_out_the_cli(
    kb_client: httpx.AsyncClient, setup: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, _, _ = setup
    logouts: list[str] = []

    async def logout() -> None:
        logouts.append("codex")

    def fail(*args: Any) -> None:
        raise OSError("synthetic storage failure")

    monkeypatch.setattr(runtime.codex_connection, "logout", logout)
    monkeypatch.setattr(runtime.accounts.store, "commit", fail)
    body = {"provider": "chatgpt", "kind": "signin", "agents": ["codex"]}
    response = await kb_client.post(ACCOUNTS, json=body)
    assert response.status_code == 503 and not logouts
    assert not (await kb_client.get(ACCOUNTS)).json()["accounts"]


async def test_direct_access_is_opt_in_and_revocable_independently(
    kb_client: httpx.AsyncClient, setup: Any,
) -> None:
    runtime, _, _ = setup
    marker = token_urlsafe()
    body = {"kind": "key", "provider": "openai", "key": marker, "agents": ["codex"], "direct": False}
    result = await kb_client.post(ACCOUNTS, json=body)
    assert result.status_code == 200
    ident = result.json()["accounts"][0]["id"]
    assert not result.json()["direct_selected"] and not runtime.api_key("openai")
    path = f"{ACCOUNTS}/{ident}/direct"
    assert (await kb_client.put(path)).json()["direct_selected"] == {"openai": ident}
    assert runtime.api_key("openai") == marker
    reply = await kb_client.delete(path)
    assert reply.status_code == 200 and not runtime.api_key("openai")
    assert not reply.json()["direct_selected"] and reply.json()["applied"]["codex"] == {"openai": ident}
    assert marker not in reply.text
    assert (await kb_client.delete(path)).status_code == 409


async def test_missing_copy_does_not_block_another_route_or_get_marked_refused(
    kb_client: httpx.AsyncClient, setup: Any,
) -> None:
    runtime, _, _ = setup
    first = await add(kb_client, "openrouter", ["opencode"], token_urlsafe())
    runtime.secrets.delete("account:" + first)
    second = await add(kb_client, "gemini", ["opencode"], token_urlsafe())
    view = (await kb_client.get(ACCOUNTS)).json()
    assert view["applied"]["opencode"] == {"gemini": second}
    assert await runtime.accounts.route_problem("opencode", "openrouter/model")
    assert await runtime.accounts.route_problem("opencode", "google/another") is None
    assert await runtime.accounts.route_problem("opencode", "ollama/local") is None
    assert (await kb_client.post(f"{ACCOUNTS}/{first}/check")).status_code == 503
    assert (await kb_client.get(ACCOUNTS)).json()["accounts"][0]["state"] == "ok"
    assert (await kb_client.patch(f"{ACCOUNTS}/{first}", json={"key": token_urlsafe()})).status_code == 200
    assert await runtime.accounts.route_problem("opencode", "openrouter/model") is None


async def test_missing_selection_cannot_authorize_a_paid_route(
    kb_client: httpx.AsyncClient, setup: Any,
) -> None:
    runtime, _, _ = setup
    for agent, model in (("codex", None), ("hermes", "openai:test"), ("opencode", "openai/paid"),
                         ("opencode", "opencode/paid"), ("hermes", "unknown")):
        assert await runtime.accounts.route_problem(agent, model)
    for model in ("opencode/free", "opencode/example-free", "lmstudio/test", "ollama/chat"):
        assert await runtime.accounts.route_problem("opencode", model) is None
    for path in ("codex", "hermes", "opencode?provider=openai&free=true", "opencode?provider=opencode-zen"):
        result = await kb_client.get(f"{ACCOUNTS}/route/{path}")
        assert result.status_code == 200 and not result.json()["ready"]
    free = await kb_client.get(f"{ACCOUNTS}/route/opencode?provider=opencode-zen&free=true")
    assert free.status_code == 200 and free.json()["ready"]
    await add(kb_client, "openrouter", ["opencode"], token_urlsafe())
    assert await runtime.accounts.route_problem("opencode", "openai/paid")


async def test_dispatch_checks_only_the_requested_provider(
    kb_client: httpx.AsyncClient, setup: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, _, _ = setup
    marker = token_urlsafe()
    row = await add(kb_client, "openrouter", ["opencode"], marker)
    runtime.secrets.delete("account:" + row)
    revision = (runtime.config.data_dir / "agents/accounts-revision").read_text()

    async def no_scan(*args: Any) -> None:
        pytest.fail("A single-provider dispatch must not enumerate other connections.")

    monkeypatch.setattr(account_service, "external_accounts", no_scan)
    path = f"{ACCOUNTS}/route/opencode"
    for url in (path, path + "?provider=openrouter"):
        response = await kb_client.get(url)
        view = response.json()
        assert response.status_code == 200 and view["ready"] is False
        assert view["problem"] and view["revision"] == revision and marker not in response.text
    local = await kb_client.get(path, params={"provider": "ollama"})
    assert local.json() == {"ready": True, "revision": revision, "problem": None}
    assert (await kb_client.get(path, params={"provider": "bad/route"})).status_code == 422
    assert (await kb_client.get(f"{ACCOUNTS}/route/unknown")).status_code == 422


async def test_confirmed_refusal_survives_failure_to_update_an_agent(
    kb_client: httpx.AsyncClient, setup: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, replies, _ = setup
    ident = await add(kb_client, "openrouter", ["opencode"], token_urlsafe())

    async def unavailable(*args: Any, **kwargs: Any) -> None:
        raise account_service.DeliveryError("An agent is offline.")

    replies["probe"] = "refused"
    monkeypatch.setattr(account_service, "sync_agent", unavailable)
    reply = await kb_client.post(f"{ACCOUNTS}/{ident}/check")
    assert reply.status_code == 503
    assert runtime.api_key("openrouter") is None
    runtime.accounts = account_service.AccountService(runtime)
    view = (await kb_client.get(ACCOUNTS)).json()
    assert view["accounts"][0]["state"] == "refused"
    assert view["direct_selected"] == {"openrouter": ident} and not view["direct"]
    assert await runtime.accounts.route_problem("opencode", "openrouter/model")
    assert not await runtime.accounts.route_problem("opencode", "ollama/local")
