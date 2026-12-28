"""Earlier versions linked agent data in the user's CLI. Keep the record for a local notice only."""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from skaz.gateways.codex_connection import CodexConnection
from skaz.gateways.codex_locate import CodexLocation, locate_codex
from skaz.knowledge import account_signin
from skaz.knowledge.agents import shared_logins
from skaz.knowledge.agents.hermes import HermesEngine
from skaz.knowledge.agents.opencode import OpenCodeEngine
from skaz.knowledge.install.system import Captured, Located


@pytest.mark.parametrize("name", ["default", "dev", "test"])
def test_prior_sharing_cannot_select_the_account_or_the_executable(tmp_path: Path, name: str) -> None:
    data = tmp_path / name / "data"
    agents = data / "agents"
    agents.mkdir(parents=True)
    other = tmp_path / "other"
    previous = other / "profiles" / "skaz"
    previous.mkdir(parents=True)
    (previous / "skaz-profile.json").write_text(json.dumps({"profile": str(data.parent)}))
    database = other / "opencode.db"
    database.touch()
    for tool in ("hermes", "opencode"):
        (other / tool).touch()
    record = json.dumps({
        "hermes": {"binary": str(other / "hermes"), "path": str(previous)},
        "opencode": {"binary": str(other / "opencode"), "path": str(database)},
    })
    marker = agents / "shared-logins.json"
    marker.write_text(record)

    def installed(tool: str) -> Located:
        return Located(tmp_path / "bin" / tool, str(tmp_path / "bin"))

    for _ in range(2):
        hermes = HermesEngine(data, user_home=tmp_path, locate_cli=installed, first_run_gate=True)
        assert hermes._locate("hermes") == installed("hermes")
        assert hermes.environment(installed("hermes"))["HERMES_HOME"] == str(agents / "hermes-home")
        assert not hermes.checked()
        opencode = OpenCodeEngine(data, user_home=tmp_path, locate_cli=installed)
        assert opencode._locate("opencode") == installed("opencode")
        env = opencode.environment(installed("opencode"))
        assert "OPENCODE_DB" not in env
        assert env["XDG_DATA_HOME"] == str(agents / "opencode" / "data")
        assert shared_logins.legacy_shared_agents(agents) == ["hermes", "opencode"]
    assert marker.read_text() == record
    assert database.stat().st_size == 0


def test_existing_shared_locks_are_left_alone(tmp_path: Path) -> None:
    root = tmp_path / "agents" / "opencode"
    lock = root / "state" / "opencode" / "locks"
    lock.parent.mkdir(parents=True)
    old = tmp_path / "other"
    lock.symlink_to(old, target_is_directory=True)
    engine = OpenCodeEngine(tmp_path)
    engine.prepare()
    assert engine.state_home == root / "state-private"
    assert lock.readlink() == old
    assert not old.exists()


def test_notice_only_reads_named_entries_in_the_current_profile(tmp_path: Path) -> None:
    marker = tmp_path / "shared-logins.json"
    assert shared_logins.legacy_shared_agents(tmp_path) == []
    marker.write_text('{"opencode":{"path":"ignored"},"hermes":null,"unexpected":{}}')
    assert shared_logins.legacy_shared_agents(tmp_path) == ["opencode"]
    marker.write_text("corrupt")
    assert shared_logins.legacy_shared_agents(tmp_path) == []
    marker.unlink()
    other = tmp_path / "other"
    other.write_text('{"hermes":{}}')
    marker.symlink_to(other)
    assert shared_logins.legacy_shared_agents(tmp_path) == []


@pytest.mark.parametrize("method", ["oauth", "chatgpt", "device", "browser", None])
async def test_sign_out_targets_exactly_one_login(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, method: str | None,
) -> None:
    from tests.knowledge.test_opencode_keys import Store

    agent = OpenCodeEngine(tmp_path)
    provider = "github-copilot" if method is None else "openai"
    store = Store({provider: [{"id": "one", "method": method}, {"id": "two", "method": "oauth"},
                              {"id": "three", "method": "key"}]})
    monkeypatch.setattr(agent, "connections", store.connections)
    monkeypatch.setattr(agent, "change_credentials", store.change_credentials)
    with pytest.raises(ValueError, match="Choose"):
        await agent._remove_stored(provider, oauth_only=True)
    assert not store.argv
    store.rows[provider].pop(1)
    await agent._remove_stored(provider, oauth_only=True)
    assert store.argv == [("logout", provider, "one")]
    assert store.rows[provider] == [{"id": "three", "method": "key"}]


async def test_opening_accounts_never_rewrites_agent_policy(tmp_path: Path) -> None:
    from tests.knowledge.test_agent_hermes import engine_for, scenario
    from tests.knowledge.test_agent_opencode import engine_for as open_code
    from tests.knowledge.test_agent_opencode import v2_scenario

    hermes, _ = engine_for(tmp_path / "h", scenario())
    opencode, _ = open_code(tmp_path / "o", v2_scenario())
    hermes.prepare()
    opencode.prepare()
    policies = (hermes.policy_dir / "config.yaml", opencode.policy_file)
    for file in policies:
        file.write_text("{}\n")
    await hermes.cli("auth", "list")
    assert await opencode.connections()
    assert await opencode.stored_credentials()
    assert all(file.read_text() == "{}\n" for file in policies)


def test_signin_state_avoids_guessing_between_two_subscriptions() -> None:
    from skaz.knowledge.account_signin import _opencode_status

    one = {"type": "credential", "method": "oauth"}
    two = {"type": "credential", "method": "device"}
    data = json.dumps([{"id": "openai", "connections": [one, two]}])
    assert _opencode_status(data, "chatgpt") is None


def test_bb_agent_search_waits_for_explicit_profile_permission(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    data = tmp_path / "first" / "data"
    agents = data / "agents"
    agents.mkdir(parents=True)
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    monkeypatch.setenv("SKAZ_DATA_DIR", str(data))
    monkeypatch.setenv("SKAZ_USER_PATH", str(bin_dir))
    for name in ("codex", "hermes", "opencode"):
        tool = bin_dir / name
        tool.touch(mode=0o700)
    hermes = HermesEngine(data, user_home=tmp_path)
    opencode = OpenCodeEngine(data, user_home=tmp_path)
    assert locate_codex() is None
    assert hermes._locate("hermes") is None
    assert opencode._locate("opencode") is None
    permissions = agents / "installed-cli"
    permissions.mkdir()
    (permissions / "hermes").write_text(str(bin_dir / "hermes"))
    assert hermes._locate("hermes") is not None
    assert HermesEngine(tmp_path / "other" / "data", user_home=tmp_path)._locate("hermes") is None
    assert opencode._locate("opencode") is None
    assert locate_codex() is None
    for name in ("opencode", "codex"):
        (permissions / name).write_text(str(bin_dir / name))
    assert opencode._locate("opencode") is not None
    assert locate_codex() is not None
    for name in ("codex", "hermes", "opencode"):
        private = data.parent / "bb-provider-tools" / "bin" / name
        private.parent.mkdir(parents=True, exist_ok=True)
        private.touch(mode=0o700)
    hermes_path = hermes._locate("hermes")
    opencode_path = opencode._locate("opencode")
    codex_path = locate_codex()
    assert hermes_path and hermes_path.binary == data.parent / "bb-provider-tools/bin/hermes"
    assert opencode_path and opencode_path.binary == data.parent / "bb-provider-tools/bin/opencode"
    assert codex_path and codex_path.binary == str(data.parent / "bb-provider-tools/bin/codex")


def test_desktop_only_uses_the_exact_approved_cli_in_its_own_profile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    data = tmp_path / "first" / "data"
    approvals = data / "agents" / "installed-cli"
    approvals.mkdir(parents=True)
    approved, other = tmp_path / "bin", tmp_path / "other"
    for directory in (approved, other):
        directory.mkdir()
        for tool in ("codex", "opencode", "hermes"):
            (directory / tool).touch(mode=0o700)
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    monkeypatch.setenv("SKAZ_DATA_DIR", str(data))
    monkeypatch.setenv("SKAZ_USER_PATH", str(other))
    codex = CodexConnection(data / "codex" / "account")
    opencode = OpenCodeEngine(data, user_home=tmp_path)
    hermes = HermesEngine(data, user_home=tmp_path)
    for tool in ("codex", "opencode", "hermes"):
        (approvals / tool).write_text(str(approved / tool))
    opencode_path, hermes_path = opencode._locate("opencode"), hermes._locate("hermes")
    assert opencode_path and opencode_path.binary == approved / "opencode"
    assert hermes_path and hermes_path.binary == approved / "hermes"
    codex.location = codex.locate()
    assert codex.location and codex.location.binary == str(approved / "codex")
    codex.binary = codex.location.binary
    assert CodexConnection(tmp_path / "second" / "data" / "codex" / "account").locate() is None
    (approvals / "codex").unlink()
    (approved / "opencode").unlink()
    (approvals / "hermes").write_text(str(approved / "codex"))
    assert opencode._locate("opencode") is None and hermes._locate("hermes") is None
    assert codex.locate() is None
    with pytest.raises(ValueError, match="Codex"):
        codex.rpc()


def test_desktop_rejects_redirected_permissions_and_private_cli(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    data = tmp_path / "first" / "data"
    approvals = data / "agents" / "installed-cli"
    approvals.mkdir(parents=True)
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    monkeypatch.setenv("SKAZ_DATA_DIR", str(data))
    binary = tmp_path / "codex"
    binary.touch(mode=0o700)
    record = tmp_path / "elsewhere"
    record.write_text(str(binary))
    (approvals / "codex").symlink_to(record)
    private = data.parent / "bb-provider-tools" / "bin" / "codex"
    private.parent.mkdir(parents=True)
    private.symlink_to(binary)
    assert locate_codex() is None
    private.unlink()
    target = private.parents[1] / "vendor" / "codex"
    target.parent.mkdir()
    target.touch(mode=0o700)
    private.symlink_to(target)
    located = locate_codex()
    assert located and located.binary == str(private)


async def test_desktop_codex_status_cannot_use_a_cached_or_unapproved_cli(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    data = tmp_path / "profile" / "data"
    approval = data / "agents" / "installed-cli" / "codex"
    approval.parent.mkdir(parents=True)
    tool = tmp_path / "codex"
    tool.touch(mode=0o700)
    connection = CodexConnection(data / "codex" / "account")
    connection.location = CodexLocation(str(tool), None)
    runtime: Any = SimpleNamespace(config=SimpleNamespace(data_dir=data), codex_connection=connection)
    calls = []

    async def capture(argv: list[str], **kwargs: Any) -> Captured:
        calls.append(argv)
        return Captured(0, "", "Logged in using ChatGPT")

    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    monkeypatch.setattr(account_signin, "run_capture", capture)
    assert await account_signin.signin_state(runtime, "codex", "chatgpt") is None
    approval.write_text(str(tool))
    assert await account_signin.signin_state(runtime, "codex", "chatgpt") is True
    approval.unlink()
    assert await account_signin.signin_state(runtime, "codex", "chatgpt") is None
    assert calls == [[str(tool), "login", "status"]]
