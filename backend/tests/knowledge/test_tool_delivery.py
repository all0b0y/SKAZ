"""SKAZ-owned tool profiles only. No account, network or external command is used.

PYTEST_DONT_REWRITE: even a failing assertion must not print a generated credential.
"""
from __future__ import annotations

import asyncio
import json
import secrets
import stat
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, Mock

import pytest

from skaz.gateways import codex_connection
from skaz.gateways.codex_connection import CodexConnection
from skaz.knowledge.account_providers import Delivery, DeliveryError
from skaz.knowledge.agents.opencode import OPENCODE_POLICY, OpenCodeEngine, parse_credentials
from skaz.knowledge.agents.tool_delivery import opencode_external, sync_tool

if TYPE_CHECKING:
    from skaz.runtime import Runtime


def _runtime(data: Path) -> Runtime:
    engine = OpenCodeEngine(data, locate_cli=lambda _: None)
    registry = SimpleNamespace(engines={"opencode": engine}, forget=Mock())
    return cast("Runtime", SimpleNamespace(
        config=SimpleNamespace(data_dir=data), kb_agents=SimpleNamespace(registry=registry),
    ))


def _key(provider: str) -> Delivery:
    return Delivery(secrets.token_hex(8), provider, "key", None, secrets.token_urlsafe(30))


def _matches(value: str, item: Delivery) -> bool:
    return secrets.compare_digest(value, item.key or "")


def _points_to(config: Path, provider: str) -> Path:
    ref = json.loads(config.read_text())["provider"][provider]["options"]["apiKey"]
    assert ref.startswith("{file:") and ref.endswith("}")
    return Path(ref[6:-1])


async def test_opencode_replace_remove_and_engine_visibility(tmp_path: Path) -> None:
    data = tmp_path / "Данные SKAZ"
    data.mkdir()
    runtime = _runtime(data)
    engine = runtime.kb_agents.registry.engines["opencode"]
    assert isinstance(engine, OpenCodeEngine)
    config = engine.root / "accounts.json"
    first = _key("openrouter")
    await sync_tool(runtime, "opencode", [], [first])
    key = _points_to(config, "openrouter")
    assert key.is_relative_to(engine.root) and stat.S_IMODE(key.stat().st_mode) == 0o600
    assert _matches(key.read_text(), first)
    assert await engine.credentials() == ("openrouter",)
    engine.prepare()
    assert _points_to(engine.policy_file, "openrouter") == key
    assert str(data) in engine.policy_file.read_text()
    assert json.loads(engine.policy_file.read_text())["permission"] == OPENCODE_POLICY["permission"]

    second = replace(first, key=secrets.token_urlsafe(30))
    await sync_tool(runtime, "opencode", [first], [second])
    assert _matches(_points_to(config, "openrouter").read_text(), second)
    await sync_tool(runtime, "opencode", [second], [])
    assert not key.exists()
    assert json.loads(config.read_text()) == {}
    assert await engine.credentials() == ()
    engine.prepare()
    assert json.loads(engine.policy_file.read_text()) == OPENCODE_POLICY


async def test_opencode_priority_aliases_and_external_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = _runtime(tmp_path)
    engine = runtime.kb_agents.registry.engines["opencode"]
    assert isinstance(engine, OpenCodeEngine)
    auth = engine.data_home / "opencode" / "auth.json"
    auth.parent.mkdir(parents=True)
    auth.write_text("owned by OpenCode")
    monkeypatch.setattr(engine, "stored_credentials", AsyncMock(return_value=("Anthropic", "google")))
    first, second = _key("gemini"), _key("gemini")
    config = engine.root / "accounts.json"
    await sync_tool(runtime, "opencode", [], [first, second])
    assert _matches(_points_to(config, "google").read_text(), first)
    await sync_tool(runtime, "opencode", [first, second], [second, first])
    assert _matches(_points_to(config, "google").read_text(), second)
    assert await opencode_external(runtime) == ["anthropic", "gemini"]
    await sync_tool(runtime, "opencode", [second, first], [])
    assert auth.read_text() == "owned by OpenCode"


def test_opencode_browser_and_key_use_distinct_account_names() -> None:
    raw = json.dumps([{"id": "openai", "connections": [
        {"type": "credential", "method": "oauth"},
        {"type": "credential", "method": "key"},
    ]}])
    assert parse_credentials(raw) == ("openai",)
    assert parse_credentials(raw, account_names=True) == ("chatgpt", "openai")
    assert parse_credentials("OpenAI oauth", account_names=True) == ("chatgpt",)


async def test_opencode_failure_restores_key_and_config_and_hides_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = _runtime(tmp_path)
    first, new = _key("openrouter"), _key("anthropic")
    await sync_tool(runtime, "opencode", [], [first])
    config = tmp_path / "agents/opencode/accounts.json"
    initial = config.read_bytes()
    old = _points_to(config, "openrouter")
    unlink = Path.unlink

    def fail_old(path: Path, missing_ok: bool = False) -> None:
        if path == old:
            raise PermissionError(first.key)
        unlink(path, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", fail_old)
    with pytest.raises(DeliveryError, match="OpenCode") as error:
        await sync_tool(runtime, "opencode", [first], [new])
    assert str(first.key) not in str(error.value)
    assert config.read_bytes() == initial
    assert _matches(old.read_text(), first)
    assert list(old.parent.iterdir()) == [old]


async def test_opencode_rejects_redirected_profile(tmp_path: Path) -> None:
    runtime = _runtime(tmp_path)
    outside = tmp_path / "other"
    outside.mkdir()
    (tmp_path / "agents").mkdir()
    (tmp_path / "agents/opencode").symlink_to(outside, target_is_directory=True)
    with pytest.raises(DeliveryError, match="OpenCode"):
        await sync_tool(runtime, "opencode", [], [_key("openrouter")])
    assert not list(outside.iterdir())


async def test_codex_rejects_redirected_profile(tmp_path: Path) -> None:
    runtime = _runtime(tmp_path)
    root = tmp_path / "codex/account"
    root.mkdir(parents=True)
    other = tmp_path / "other"
    other.mkdir()
    (root / "key-profile").symlink_to(other, target_is_directory=True)
    with pytest.raises(DeliveryError, match="Codex"):
        await sync_tool(runtime, "codex", [], [_key("openai")])
    with pytest.raises(OSError, match="Codex"):
        CodexConnection(root).environment()
    assert not list(other.iterdir())


async def test_codex_key_never_replaces_browser_signin(tmp_path: Path) -> None:
    runtime = _runtime(tmp_path)
    connection = CodexConnection(tmp_path / "codex/account")
    connection.binary = "codex"
    browser = Path(connection.environment()["CODEX_HOME"]) / "auth.json"
    browser.write_text("owned by Codex")
    key = _key("openai")
    signin = Delivery("browser", "chatgpt", "signin", None, None)
    await sync_tool(runtime, "codex", [signin], [key, signin])
    auth = connection.root / "key-profile/auth.json"
    assert stat.S_IMODE(auth.stat().st_mode) == 0o600
    assert _matches(json.loads(auth.read_text())["OPENAI_API_KEY"], key)
    rpc = connection.rpc()
    assert Path(rpc._env["CODEX_HOME"]) == auth.parent
    assert 'forced_login_method="chatgpt"' not in rpc._command
    assert not any(str(key.key) in arg for arg in (*rpc._command, *rpc._env.values()))
    assert browser.read_text() == "owned by Codex"
    replacement = replace(key, key=secrets.token_urlsafe(30))
    assert Path(connection._browser_rpc()._env["CODEX_HOME"]) == browser.parent
    await sync_tool(runtime, "codex", [key, signin], [replacement, signin])
    assert _matches(json.loads(auth.read_text())["OPENAI_API_KEY"], replacement)
    with pytest.raises(DeliveryError, match="Codex"):
        await sync_tool(runtime, "codex", [replacement, signin], [_key("openrouter")])
    assert _matches(json.loads(auth.read_text())["OPENAI_API_KEY"], replacement)
    await sync_tool(runtime, "codex", [replacement, signin], [signin, replacement])
    assert not auth.exists()
    assert Path(connection.rpc()._env["CODEX_HOME"]) == browser.parent
    assert browser.read_text() == "owned by Codex"


async def test_opencode_logout_failure_preserves_active_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = _runtime(tmp_path)
    engine = runtime.kb_agents.registry.engines["opencode"]
    assert isinstance(engine, OpenCodeEngine)
    key = _key("openrouter")
    signin = Delivery("browser", "copilot", "signin", None)
    await sync_tool(runtime, "opencode", [], [key, signin])
    logout = AsyncMock(side_effect=ValueError(key.key))
    # The program is there (an older one, without a list) and refuses. A missing one is another case.
    monkeypatch.setattr(engine, "_locate", Mock())
    monkeypatch.setattr(engine, "connections", AsyncMock(return_value=None))
    monkeypatch.setattr(engine, "logout_provider", logout)
    with pytest.raises(DeliveryError, match="sign out of OpenCode") as error:
        await sync_tool(runtime, "opencode", [key, signin], [])
    assert str(key.key) not in str(error.value)
    logout.assert_awaited_once_with("github-copilot")
    assert _matches(_points_to(engine.root / "accounts.json", "openrouter").read_text(), key)


async def test_codex_api_key_check_does_not_grant_chatgpt_consent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = _runtime(tmp_path)
    await sync_tool(runtime, "codex", [], [_key("openai")])
    connection = CodexConnection(tmp_path / "codex/account")
    location = Mock(binary="codex", child_path=Mock(return_value=""))
    process = Mock(returncode=0, communicate=AsyncMock(return_value=(b"codex-cli 0.149.1", b"")))
    monkeypatch.setattr(codex_connection, "locate_codex", lambda: location)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=process))
    rpc = AsyncMock()
    rpc.__aenter__.return_value = rpc
    rpc.request.side_effect = [
        {"account": {"type": "apiKey"}}, {"data": []}, {"account": {"type": "chatgpt"}},
    ]
    monkeypatch.setattr(connection, "rpc", lambda: rpc)
    assert (await connection.check())["status"] == "connected"
    assert not connection.consented()
    assert (await connection.check())["status"] == "signed_out"


async def test_local_model_is_available_to_opencode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from skaz.knowledge.agents import tool_delivery

    runtime = _runtime(tmp_path)
    monkeypatch.setattr(runtime, "http", object(), raising=False)
    models = ["example-model", "second", "{file:invalid}"]
    monkeypatch.setattr(tool_delivery, "local_models", AsyncMock(return_value=models))
    account = Delivery("local", "ollama", "local", "http://localhost:11434")
    await sync_tool(runtime, "opencode", [], [account])
    config = json.loads((tmp_path / "agents/opencode/accounts.json").read_text())
    provider = config["provider"]["ollama"]
    assert provider["options"] == {"baseURL": "http://localhost:11434/v1"}
    assert list(provider["models"]) == models[:2]
