"""Profile-scoped account routing. Use only disposable stores and in-process agent boundaries."""
from __future__ import annotations

import json
import secrets
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.db import Database
from skaz.gateways.codex_locate import CodexLocation
from skaz.knowledge.account_providers import Delivery, DeliveryError
from skaz.knowledge.account_signin import signin_state
from skaz.knowledge.account_store import AccountStore
from skaz.knowledge.install.system import Captured, Located
from skaz.secrets import FileSecretStore

ROOT = "/kb/accounts"


@pytest.fixture(autouse=True)
def isolated_agents(monkeypatch: pytest.MonkeyPatch) -> None:
    async def external(_: Any) -> list[tuple[str, str]]:
        return []

    monkeypatch.setattr("skaz.knowledge.account_service.external_accounts", external)


async def test_profile_accounts_are_available_without_a_library(kb_client: httpx.AsyncClient) -> None:
    result = await kb_client.get(ROOT)
    assert result.status_code == 200
    data = result.json()
    assert data["accounts"] == []
    assert data["agents"] == {"hermes": [], "opencode": [], "codex": []}
    info = next(row for row in data["providers"] if row["id"] == "openrouter")
    assert set(info["agents"]) == {"hermes", "opencode"}


def _absent(secret: str, *outputs: str) -> None:
    if any(secret in output for output in outputs):
        pytest.fail("A private value appeared in public output.")


async def test_shared_key_replaced_and_removed_only_after_both_agents(
    kb_client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    from skaz.knowledge import account_service

    runtime = kb_app.state.runtime
    original, replacement = secrets.token_urlsafe(), secrets.token_urlsafe()
    connected: dict[str, list[Delivery]] = {}
    refuse = False

    async def check(*args: object) -> str:
        return "ok"

    async def sync(_: Any, agent: str, before: list[Delivery], after: list[Delivery]) -> None:
        if before:
            assert runtime.secrets.get("account:" + before[0].id) == before[0].key
        if refuse and agent == "opencode":
            raise DeliveryError("The agent could not remove the copy.")
        connected[agent] = after

    monkeypatch.setattr(account_service, "check_provider", check)
    monkeypatch.setattr(account_service, "sync_agent", sync)
    body = {"provider": "openrouter", "kind": "key", "key": original, "agents": ["hermes", "opencode"]}
    result = await kb_client.post(ROOT, json=body)
    assert result.status_code == 200
    account = result.json()["accounts"][0]
    ident = account["id"]
    path = f"{ROOT}/{ident}"
    assert account["key_last4"] == original[-4:] and account["state"] == "ok"
    assert all(connected[a][0].key == original for a in ("hermes", "opencode"))
    assert runtime.api_key("openrouter") == original
    _absent(original, result.text, repr(connected))
    replaced = await kb_client.patch(path, json={"key": replacement, "label": "Work"})
    assert replaced.status_code == 200 and replaced.json()["accounts"][0]["label"] == "Work"
    assert all(connected[a][0].key == replacement for a in ("hermes", "opencode"))
    assert runtime.api_key("openrouter") == replacement
    refuse = True
    failed = await kb_client.delete(path)
    assert failed.status_code >= 400 and runtime.secrets.get("account:" + ident) == replacement
    assert all(connected[a][0].key == replacement for a in ("hermes", "opencode"))
    with runtime.db.read() as conn:
        rows = json.dumps([list(x) for x in conn.execute("SELECT * FROM provider_accounts")])
    _absent(replacement, rows, replaced.text, failed.text, caplog.text)
    refuse = False
    deleted = await kb_client.delete(path)
    assert deleted.status_code == 200 and deleted.json()["accounts"] == []
    assert connected == {"opencode": [], "hermes": []}
    assert runtime.api_key("openrouter") is None and runtime.secrets.get("account:" + ident) is None


async def test_validation_refusals_and_unexpected_errors_cannot_echo_secrets(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
) -> None:
    from skaz.knowledge import account_service

    secret = secrets.token_urlsafe()
    body = {"provider": "openrouter", "kind": "key", "key": secret}

    async def refuse(*args: object) -> str:
        return "refused"

    async def explode(*args: object) -> str:
        raise RuntimeError(secret)

    monkeypatch.setattr(account_service, "check_provider", refuse)
    for invalid in ({**body, secret: "invalid"}, {**body, "label": secret}, {**body, "agents": ["codex"]},
                    {**body, "key": [secret]}, body):
        response = await kb_client.post(ROOT, json=invalid)
        assert response.status_code == 422
        _absent(secret, response.text)
    monkeypatch.setattr(account_service, "check_provider", explode)
    response = await kb_client.post(ROOT, json=body)
    assert response.status_code >= 400
    _absent(secret, response.text, caplog.text)
    assert (await kb_client.get(ROOT)).json()["accounts"] == []


async def test_failed_local_commit_reverts_copies_and_does_not_expose_a_key(
    kb_client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    runtime = kb_app.state.runtime
    original, replacement = secrets.token_urlsafe(), secrets.token_urlsafe()
    copies: dict[str, list[Delivery]] = {}

    async def check(*args: object) -> str:
        return "ok"

    async def sync(_: Any, agent: str, before: list[Delivery], after: list[Delivery]) -> None:
        copies[agent] = after

    def fail_write(_: str, value: str) -> None:
        raise OSError(value)

    monkeypatch.setattr("skaz.knowledge.account_service.check_provider", check)
    monkeypatch.setattr("skaz.knowledge.account_service.sync_agent", sync)
    body = {"provider": "openrouter", "kind": "key", "key": original, "agents": ["hermes", "opencode"]}
    account = (await kb_client.post(ROOT, json=body)).json()["accounts"][0]
    path = f"{ROOT}/{account['id']}"
    monkeypatch.setattr(runtime.secrets, "set", fail_write)
    response = await kb_client.patch(path, json={"label": "New", "key": replacement})
    assert response.status_code == 503
    assert runtime.api_key("openrouter") == original
    assert all(copies[agent][0].key == original for agent in ("hermes", "opencode"))
    listed = await kb_client.get(ROOT)
    assert listed.json()["accounts"] == [account]
    _absent(replacement, response.text, listed.text, caplog.text)


async def test_key_cannot_be_copied_to_another_public_label_or_delivery_error(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
) -> None:
    key = secrets.token_urlsafe()

    async def check(*args: object) -> str:
        return "ok"

    async def sync(_: Any, agent: str, before: list[Delivery], after: list[Delivery]) -> None:
        raise DeliveryError(key)

    monkeypatch.setattr("skaz.knowledge.account_service.check_provider", check)
    monkeypatch.setattr("skaz.knowledge.account_service.sync_agent", sync)
    result = await kb_client.post(ROOT, json={"provider": "openrouter", "kind": "key", "key": key})
    assert result.status_code == 200
    ident = result.json()["accounts"][0]["id"]
    reply = await kb_client.put("/kb/agents/hermes/accounts", json={"account_ids": [ident]})
    assert reply.status_code == 503
    _absent(key, reply.text, caplog.text)
    other = await kb_client.post(ROOT, json={
        "provider": "openai", "kind": "key", "key": secrets.token_urlsafe(), "label": key,
    })
    assert other.status_code == 422
    _absent(key, other.text, caplog.text)


async def test_legacy_settings_and_account_updates_use_the_same_profile(
    kb_client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def check(*args: object) -> str:
        return "ok"

    monkeypatch.setattr("skaz.knowledge.account_service.check_provider", check)
    runtime = kb_app.state.runtime
    first, next_value = secrets.token_urlsafe(), secrets.token_urlsafe()
    assert (await kb_client.put("/kb/settings/keys/openrouter", json={"key": first})).status_code == 200
    row = (await kb_client.get(ROOT)).json()["accounts"][0]
    assert runtime.secrets.get("account:" + row["id"]) == first
    assert "openrouter" not in runtime.secrets.stored_values()
    reply = await kb_client.patch(f"{ROOT}/{row['id']}", json={"key": next_value})
    assert reply.status_code == 200 and runtime.api_key("openrouter") == next_value
    assert runtime.secrets.get("account:" + row["id"]) == next_value
    assert (await kb_client.put("/kb/settings/keys/openrouter", json={"key": ""})).status_code == 200
    assert (await kb_client.get(ROOT)).json()["accounts"] == []


async def test_fallback_reorders_and_skips_refused_until_confirmed(
    kb_client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    delivered: list[str] = []
    state = "ok"

    async def check(*args: object) -> str:
        return state

    async def sync(_: Any, agent: str, before: list[Delivery], after: list[Delivery]) -> None:
        assert agent == "hermes"
        delivered[:] = [row.id for row in after]

    monkeypatch.setattr("skaz.knowledge.account_service.check_provider", check)
    monkeypatch.setattr("skaz.knowledge.account_service.sync_agent", sync)
    a, b = secrets.token_urlsafe(), secrets.token_urlsafe()
    for label, key in (("One", a), ("Two", b)):
        response = await kb_client.post(ROOT, json={
            "provider": "openrouter", "kind": "key", "label": label, "key": key, "agents": ["hermes"],
        })
        assert response.status_code == 200
    first, second = delivered
    assert first != second and kb_app.state.runtime.api_key("openrouter") == a
    path = "/kb/agents/hermes/accounts"
    assert (await kb_client.put(path, json={"account_ids": [second, first]})).status_code == 200
    assert delivered == [second, first]
    assert (await kb_client.put(path, json={"account_ids": [first, first]})).status_code == 422
    state = "refused"
    result = await kb_client.post(f"{ROOT}/{second}/check")
    assert result.json()["agents"]["hermes"] == [second, first]
    assert result.json()["accounts"][1]["state"] == "refused"
    assert delivered == [first]
    state = "unchecked"
    await kb_client.post(f"{ROOT}/{second}/check")
    assert delivered == [first]
    state = "ok"
    await kb_client.post(f"{ROOT}/{second}/check")
    assert delivered == [second, first]
    assert (await kb_client.delete(f"{ROOT}/{first}")).status_code == 200
    assert kb_app.state.runtime.api_key("openrouter") is None
    assert (await kb_client.put(f"{ROOT}/{second}/direct")).status_code == 200
    assert kb_app.state.runtime.api_key("openrouter") == b


async def test_external_accounts_are_only_removable_and_signin_cannot_be_transferred(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    rows = [("hermes", "openrouter"), ("hermes", "chatgpt")]

    async def external(_: Any) -> list[tuple[str, str]]:
        return rows

    async def signed_in(*args: object) -> bool:
        return True

    async def sync(_: Any, agent: str, before: list[Delivery], after: list[Delivery]) -> None:
        assert all(row.kind == "signin" and row.key is None for row in [*before, *after])

    async def remove(_: Any, agent: str, provider: str, owned: list[Delivery], *, foreign: bool) -> None:
        assert foreign and not owned
        rows.remove((agent, provider))

    monkeypatch.setattr("skaz.knowledge.account_service.external_accounts", external)
    monkeypatch.setattr("skaz.knowledge.account_service.remove_copies", remove)
    monkeypatch.setattr("skaz.knowledge.account_service.signin_state", signed_in)
    monkeypatch.setattr("skaz.knowledge.account_service.sync_agent", sync)
    result = await kb_client.post(ROOT, json={"provider": "chatgpt", "kind": "signin", "agents": ["hermes"]})
    owned, existing = result.json()["agents"]["hermes"]
    path = "/kb/agents/hermes/accounts"
    assert (await kb_client.put(path, json={"account_ids": [owned, existing]})).status_code == 200
    assert (await kb_client.put(path, json={"account_ids": [existing]})).status_code == 422
    moved = await kb_client.put("/kb/agents/codex/accounts", json={"account_ids": [owned]})
    assert moved.status_code == 422
    result = await kb_client.post(ROOT, json={"provider": "chatgpt", "kind": "signin", "agents": ["codex"]})
    assert result.json()["agents"]["codex"] == [owned]
    removed = (await kb_client.delete(f"/kb/agents/hermes/accounts/{owned}")).json()
    assert removed["agents"]["codex"] == [owned]
    # Hermes keeps the user's own ChatGPT sign-in: it shows again as added in Hermes.
    assert removed["agents"]["hermes"] == [existing, "external-hermes-chatgpt"]
    assert (await kb_client.delete(f"{ROOT}/external-codex-openrouter")).status_code == 404
    assert (await kb_client.post(f"{ROOT}/{existing}/check")).status_code == 409
    gone = await kb_client.delete(f"{ROOT}/{existing}")
    assert gone.json()["agents"]["hermes"] == ["external-hermes-chatgpt"]


async def test_signin_does_not_assume_success_when_the_cli_is_missing(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def sync(*args: object) -> None:
        pass

    monkeypatch.setattr("skaz.knowledge.account_service.sync_agent", sync)
    monkeypatch.setattr("skaz.gateways.codex_locate.locate_codex", lambda: None)
    body = {"provider": "chatgpt", "kind": "signin", "agents": ["codex"]}
    result = await kb_client.post(ROOT, json=body)
    account = result.json()["accounts"][0]
    assert account["state"] == "unchecked" and account["checked_at"] is None


async def test_codex_signin_uses_browser_profile_and_check_never_logs_out(
    kb_client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = kb_app.state.runtime
    profile = runtime.config.data_dir / "codex" / "account"
    binary = str(profile / "fake-cli")
    runtime.codex_connection.location = CodexLocation(binary, None)
    monkeypatch.setattr(runtime.codex_connection, "_using_key", lambda: True)
    received: list[tuple[list[str], dict[str, str]]] = []
    deliveries: list[str] = []
    output = Captured(1, "", "Not logged in")

    async def capture(argv: list[str], *, env: dict[str, str], **kwargs: Any) -> Captured:
        received.append((argv, env))
        return output

    async def sync(_: Any, agent: str, before: list[Delivery], after: list[Delivery]) -> None:
        deliveries.append(agent)

    monkeypatch.setattr("skaz.knowledge.account_signin.run_capture", capture)
    monkeypatch.setattr("skaz.knowledge.account_service.sync_agent", sync)
    body = {"provider": "chatgpt", "kind": "signin", "agents": ["codex"]}
    assert (await kb_client.post(ROOT, json=body)).status_code == 422
    assert not deliveries and (await kb_client.get(ROOT)).json()["accounts"] == []
    output = Captured(0, "", "Logged in using ChatGPT\n")
    account = (await kb_client.post(ROOT, json=body)).json()["accounts"][0]
    assert account["state"] == "ok" and account["checked_at"]
    path = f"{ROOT}/{account['id']}/check"
    output = Captured(1, "", "Not logged in")
    assert (await kb_client.post(path)).json()["accounts"][0]["state"] == "refused"
    private = secrets.token_urlsafe()
    output = Captured(0, private, "")
    unknown = await kb_client.post(path)
    assert unknown.json()["accounts"][0]["state"] == "unchecked"
    _absent(private, unknown.text)
    assert deliveries == ["codex"] and len(received) == 4
    for argv, env in received:
        assert argv == [binary, "login", "status"]
        assert env["CODEX_HOME"] == str(profile / "profile")
        assert env["HOME"] == str(profile / "home")
        assert not {"OPENAI_API_KEY", "CODEX_API_KEY"}.intersection(env)


async def test_signin_checks_provider_and_method_in_agent_metadata(
    kb_app: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = kb_app.state.runtime
    engines = runtime.kb_agents.registry.engines
    hermes, opencode = engines["hermes"], engines["opencode"]
    row = "openai-codex (1 credential):\n  #1  Browser oauth id=one priority=1"
    args: list[tuple[str, ...]] = []

    async def hermes_cli(*params: str, **kwargs: Any) -> Captured:
        args.append(params)
        return Captured(0, row, "")

    monkeypatch.setattr(hermes, "cli", hermes_cli)
    assert await signin_state(runtime, "hermes", "chatgpt") is True
    row += " auth failed"
    assert await signin_state(runtime, "hermes", "chatgpt") is False
    assert await signin_state(runtime, "hermes", "nous") is None
    assert args[0] == ("auth", "list", "openai-codex") and args[-1] == ("auth", "list", "nous")
    located = Located(opencode.root / "fake-cli", "fake")
    monkeypatch.setattr(opencode, "_locate", lambda _: located)
    method = "api"
    calls: list[tuple[list[str], dict[str, str]]] = []

    async def capture(argv: list[str], *, env: dict[str, str], **kwargs: Any) -> Captured:
        calls.append((argv, env))
        return Captured(0, json.dumps([
            {"id": "openai", "connections": [{"type": "credential", "method": method}]},
        ]), "")

    monkeypatch.setattr("skaz.knowledge.account_signin.run_capture", capture)
    assert await signin_state(runtime, "opencode", "chatgpt") is False
    method = "oauth"
    assert await signin_state(runtime, "opencode", "chatgpt") is True
    assert await signin_state(runtime, "opencode", "copilot") is False
    assert calls[0][0][1:] == ["auth", "list", "--format", "json", "--standalone"]
    assert calls[0][1]["XDG_DATA_HOME"] == str(opencode.data_home)


def test_migrate_file_keys_reopens_and_retries_without_importing_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = secrets.token_urlsafe()
    ambient = secrets.token_urlsafe()
    env = {"SKAZ_ALLOW_ENV_KEYS": "1", "OPENAI_API_KEY": ambient}
    directory = tmp_path / "vault"
    db = Database(tmp_path / "profile.sqlite3")
    labels = {"openrouter": "OpenRouter", "openai": "OpenAI"}
    try:
        vault = FileSecretStore(directory, env=env)
        vault.set("openrouter", key)
        store = AccountStore(db, vault)

        def interrupt(_provider: str, _copy: str) -> None:
            raise OSError("interrupted migration")

        with monkeypatch.context() as patch:
            patch.setattr(vault, "retire_legacy", interrupt)
            with pytest.raises(OSError):
                store.migrate(labels)
        for _ in range(2):
            vault = FileSecretStore(directory, env=env)
            store = AccountStore(db, vault)
            store.migrate(labels)
            [account] = list(store.read().accounts.values())
            assert account.provider == "openrouter" and account.key_last4 == key[-4:]
            assert list(vault.stored_values()) == ["account:" + account.id]
            assert vault.get("openrouter") == key and vault.get("openai") == ambient
        with db.read() as conn:
            dump = "\n".join(conn.iterdump())
        _absent(key, dump)
        _absent(ambient, dump)
    finally:
        db.close()
