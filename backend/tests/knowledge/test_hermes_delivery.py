"""Hermes delivery to a private test CLI. Only one-way digests ever reach the test fixture's disk."""
from __future__ import annotations

import hashlib
import json
import secrets
import sys
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from skaz.knowledge.account_providers import Delivery, DeliveryError
from skaz.knowledge.agents import hermes_delivery
from skaz.knowledge.agents.hermes import HermesEngine
from skaz.knowledge.agents.hermes_delivery import hermes_external, hermes_problems, sync_hermes
from skaz.knowledge.agents.hermes_providers import add_command, catalog_entry
from skaz.knowledge.install.system import Located

CLI = r"""
import hashlib, json, os, sys
from pathlib import Path

home = Path(os.environ["HERMES_HOME"])
assert home == Path.cwd() and home.name == "hermes-home"
state = home / "pool.json"
rows = json.loads(state.read_text())
args = sys.argv[1:]
assert args[0] == "auth"
cmd = args[1]
if cmd == "list":
    for name in sorted({v["provider"] for v in rows}):
        group = [v for v in rows if v["provider"] == name]
        print(f"{name} ({len(group)} credentials):")
        for n, v in enumerate(group, 1):
            status = " " + v["status"] if v.get("status") else ""
            print(f"  #{n}  {v['label']:<20} {v['kind']:<7} id={v['id']} priority={v['pos']} manual{status}")
        print()
    sys.exit(0)
if cmd == "add":
    value = sys.stdin.readline().strip()
    if not value or any(value in word for word in [*args, *os.environ.values()]):
        sys.exit(4)
    assert args[3:5] == ["--type", "api-key"]
    label = args[args.index("--label") + 1]
    assert not any(v["label"] == label for v in rows)
    position = int(args[args.index("--priority") + 1]) if "--priority" in args else len(rows)
    for v in rows:
        if v["provider"] == args[2] and v["pos"] >= position:
            v["pos"] += 1
    rows.append(dict(provider=args[2], label=label, id=os.urandom(4).hex(), pos=position, kind="api_key",
                     digest=hashlib.sha256(value.encode()).hexdigest()))
    if Path("fail-add").exists():
        Path("fail-add").unlink()
        state.write_text(json.dumps(rows))
        sys.exit(value)
elif cmd in {"remove", "priority"}:
    row = next(v for v in rows if v["provider"] == args[2] and args[3] in (v["id"], v["label"]))
    if cmd == "remove":
        if Path("keep").exists():
            sys.exit(0)
        rows.remove(row)
        for n, v in enumerate(sorted((v for v in rows if v["provider"] == args[2]), key=lambda v: v["pos"])):
            v["pos"] = n
    else:
        # As Hermes 0.23: the moved one takes the place, the others follow in their order.
        group = sorted((v for v in rows if v["provider"] == args[2] and v is not row), key=lambda v: v["pos"])
        group.insert(int(args[4]), row)
        for n, v in enumerate(group):
            v["pos"] = n
else:
    sys.exit(5)
state.write_text(json.dumps(rows))
"""


def _fixture(tmp_path: Path) -> tuple[Any, Path]:
    profile = tmp_path / "profile"
    binary = profile / "bb-provider-tools/bin/hermes"
    binary.parent.mkdir(parents=True)
    binary.write_text(f"#!{sys.executable}\n" + CLI)
    binary.chmod(0o700)
    engine = HermesEngine(profile / "data", locate_cli=lambda _: None, user_home=tmp_path / "home")
    engine.prepare()
    (engine.home / "auth.json").write_text("Do not read this file")
    (engine.home / "pool.json").write_text(json.dumps([
        {"provider": "openai-api", "label": "Existing", "kind": "api_key", "id": "other", "pos": 0},
    ]))
    registry = SimpleNamespace(engines={"hermes": engine}, forget=lambda _: None, settings={})
    return SimpleNamespace(kb_agents=SimpleNamespace(registry=registry)), engine.home


def _account(name: str) -> Delivery:
    return Delivery(name, "openrouter", "key", None, secrets.token_urlsafe(24))


def _current(home: Path) -> list[tuple[int, str]]:
    rows = json.loads((home / "pool.json").read_text())
    return sorted((v["pos"], v["digest"]) for v in rows if v["id"] != "other")


def _hash(entry: Delivery) -> str:
    return hashlib.sha256((entry.key or "").encode()).hexdigest()


async def test_reuse_metadata_until_hermes_changes_its_store(tmp_path: Path) -> None:
    from unittest.mock import AsyncMock

    runtime, home = _fixture(tmp_path)
    engine = runtime.kb_agents.registry.engines["hermes"]
    engine.cli = AsyncMock(wraps=engine.cli)
    assert await hermes_external(runtime) == ["openai"]
    assert await hermes_external(runtime) == ["openai"]
    assert engine.cli.await_count == 1
    (home / "auth.json").touch()
    (home / "pool.json").write_text("[]")
    assert await hermes_external(runtime) == []
    assert engine.cli.await_count == 2


async def test_private_cli_stdin_multiple_accounts_replace_and_revoke(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    first, second = _account("first"), _account("second")
    await sync_hermes(runtime, [], [first, second])
    assert _current(home) == [(0, _hash(first)), (1, _hash(second))]
    assert await hermes_external(runtime) == ["openai"]
    replacement = _account("first")
    await sync_hermes(runtime, [first, second], [second, replacement])
    assert _current(home) == [(0, _hash(second)), (1, _hash(replacement))]
    await sync_hermes(runtime, [second, replacement], [])
    assert not _current(home)
    assert await hermes_external(runtime) == ["openai"]
    assert not (tmp_path / "home/.hermes").exists()


async def test_failed_replace_rolls_back_without_exposing_key(
    tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    runtime, home = _fixture(tmp_path)
    old, new = _account("same"), _account("same")
    await sync_hermes(runtime, [], [old])
    (home / "fail-add").touch()
    with pytest.raises(DeliveryError) as problem:
        await sync_hermes(runtime, [old], [new])
    assert not any(a.key and a.key in (str(problem.value) + caplog.text) for a in [old, new])
    assert _current(home) == [(0, _hash(old))]
    (home / "keep").touch()
    with pytest.raises(DeliveryError):
        await sync_hermes(runtime, [old], [])
    assert _current(home) == [(0, _hash(old))]
    with pytest.raises(DeliveryError):
        await sync_hermes(runtime, [old], [replace(old, key="")])
    assert _current(home) == [(0, _hash(old))]


def test_terminal_hint_only_promises_sign_in_is_private() -> None:
    api = catalog_entry("openrouter", "api_key")
    oauth = catalog_entry("nous", "subscription")
    assert api and oauth
    assert "SKAZ never sees" not in add_command(api).title
    assert "SKAZ never sees" in add_command(oauth).title


async def test_local_route_order_uses_installed_models_and_explicit_choices(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    engine = runtime.kb_agents.registry.engines["hermes"]
    runtime.kb_agents.registry.settings["models.visibility"] = {
        "provider_models": {"hermes::openrouter": ["openrouter:chosen"]}}
    def reply(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/models" and "Authorization" not in request.headers
        return httpx.Response(200, json={"data": [{"id": "local-model"}]})

    a = _account("remote")
    local = Delivery("local", "ollama", "local", "http://127.0.0.1:11434")
    lm = Delivery("lm", "lmstudio", "local", "http://localhost:1234/v1")
    async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as runtime.http:
        await sync_hermes(runtime, [], [a, local, lm])
        engine.prepare()
        routes = json.loads((engine.policy_dir / "config.yaml").read_text())
        assert routes["model"] == {"provider": "openrouter", "default": "chosen"}
        assert routes["fallback_providers"] == [] and routes["fallback_model"] is None
        assert json.loads(engine.account_routes.read_text())["alternatives"] == [
            {"provider": "ollama", "base_url": "http://127.0.0.1:11434/v1", "model": "local-model"},
            {"provider": "lmstudio", "base_url": "http://localhost:1234/v1", "model": "local-model"}]
        await sync_hermes(runtime, [a, local, lm], [lm, a])
        routes = json.loads(engine.account_routes.read_text())
        assert routes["model"] == {
            "provider": "lmstudio", "base_url": "http://localhost:1234/v1", "default": "local-model"}
        assert routes["alternatives"] == [{"provider": "openrouter", "model": "chosen"}]
        assert json.loads((engine.policy_dir / "config.yaml").read_text())["fallback_providers"] == []
        await sync_hermes(runtime, [lm, a], [])
        assert not engine.account_routes.exists()
        assert not (home / "config.yaml").exists()


async def test_legacy_routes_cannot_fall_back_from_chatgpt_to_a_paid_api_key(tmp_path: Path) -> None:
    runtime, _ = _fixture(tmp_path)
    engine = runtime.kb_agents.registry.engines["hermes"]
    previous = json.dumps({"model": {"provider": "openai-codex"},
                           "fallback_providers": [{"provider": "openai-api"}],
                           "fallback_model": {"provider": "other"}})
    engine.account_routes.write_text(previous)
    engine.prepare()
    policy = json.loads((engine.policy_dir / "config.yaml").read_text())
    assert policy["model"] == {"provider": "openai-codex"}
    assert policy["fallback_providers"] == [] and policy["fallback_model"] is None
    assert engine.account_routes.read_text() == previous


async def test_uses_only_dependency_metadata_from_source_install(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    engine = runtime.kb_agents.registry.engines["hermes"]
    checkout = tmp_path / "source"
    binary = checkout / ".hermes/bin/hermes"
    binary.parent.mkdir(parents=True)
    engine.private_binary.rename(binary)
    (checkout / "pyproject.toml").touch()
    engine._fallback_locator = lambda _: Located(binary, "/usr/bin:/bin")
    key = hashlib.sha256(str(checkout.resolve()).encode()).hexdigest()[:16]
    src = tmp_path / "home/.hermes/installs" / key
    (src / "environments").mkdir(parents=True)
    (src / "facts.json").write_text("{}")
    await sync_hermes(runtime, [], [_account("one")])
    dest = home / "installs" / key
    assert (dest / "environments").resolve() == (src / "environments").resolve()
    assert not (dest / "facts.json").is_symlink()
    assert (dest / "facts.json").read_text() == "{}"
    assert not (tmp_path / "home/.hermes/auth.json").exists()


async def test_oauth_logout_only_removes_the_selected_agent_sign_in(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    state = home / "pool.json"
    sign_in = Delivery("browser", "chatgpt", "signin", None)
    existing = json.loads(state.read_text())
    login = {"provider": "openai-codex", "label": "browser", "kind": "oauth", "id": "oauth", "pos": 0}
    state.write_text(json.dumps([*existing, login]))
    assert await hermes_external(runtime) == ["chatgpt", "openai"]
    await sync_hermes(runtime, [], [sign_in])
    second = {**login, "id": "next", "label": "second"}
    state.write_text(json.dumps([*existing, login, second]))
    await sync_hermes(runtime, [sign_in], [])
    assert json.loads(state.read_text()) == [*existing, second]
    state.write_text(json.dumps(existing))
    with pytest.raises(DeliveryError):
        await sync_hermes(runtime, [], [sign_in])


async def test_config_write_failure_does_not_remove_or_add_any_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, home = _fixture(tmp_path)
    account = _account("original")
    await sync_hermes(runtime, [], [account])

    def refused(_path: Path, _contents: bytes | None) -> None:
        raise OSError

    monkeypatch.setattr(hermes_delivery, "_write", refused)
    for after in ([], [_account("next")]):
        with pytest.raises(DeliveryError):
            await sync_hermes(runtime, [account], after)
        assert _current(home) == [(0, _hash(account))]


async def test_hermes_keeps_other_credentials_on_assignment_rotation_and_revoke(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    account = Delivery("first", "openai", "key", None, secrets.token_urlsafe(24))
    original = json.loads((home / "pool.json").read_text())
    await sync_hermes(runtime, [], [account])
    assert _current(home) == [(0, _hash(account))]
    assert await hermes_external(runtime) == ["openai"]
    replaced = replace(account, key=secrets.token_urlsafe(24))
    await sync_hermes(runtime, [account], [replaced])
    assert _current(home) == [(0, _hash(replaced))]
    await sync_hermes(runtime, [replaced], [])
    assert json.loads((home / "pool.json").read_text()) == original


async def test_count_external_hermes_keys_without_changing_them(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    pool = home / "pool.json"
    first, = json.loads(pool.read_text())
    pool.write_text(json.dumps([first, {**first, "id": "second", "label": "Two"}]))
    original = pool.read_bytes()
    assert await hermes_external(runtime) == ["openai", "openai"]
    assert pool.read_bytes() == original


async def test_hermes_retry_does_not_restore_unrelated_missing_or_unavailable_key(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    first, second = _account("first"), replace(_account("second"), provider="anthropic")
    await sync_hermes(runtime, [], [first, second])
    state = home / "pool.json"
    external = [row for row in json.loads(state.read_text()) if row["id"] == "other"]
    state.write_text(json.dumps(external))
    (home / "auth.json").touch()
    accounts = [replace(first, key=None), second]
    await sync_hermes(runtime, accounts, accounts, retry="anthropic")
    assert _current(home) == [(0, _hash(second))]
    assert set(await hermes_problems(runtime, {"openrouter": first, "anthropic": second})) == {"openrouter"}
    await sync_hermes(runtime, accounts, [accounts[0]])
    assert json.loads(state.read_text()) == external


async def test_hermes_changed_login_cannot_be_removed_as_the_previous_one(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    state = home / "pool.json"
    first = {"provider": "openai-codex", "label": "one", "kind": "oauth", "id": "one", "pos": 0}
    login = Delivery("login", "chatgpt", "signin", None)
    state.write_text(json.dumps([first]))
    await sync_hermes(runtime, [], [login])
    assert not await hermes_problems(runtime, {"chatgpt": login})
    state.write_text(json.dumps([{**first, "id": "other"}]))
    (home / "auth.json").touch()
    previous = state.read_bytes()
    assert "chatgpt" in await hermes_problems(runtime, {"chatgpt": login})
    with pytest.raises(DeliveryError):
        await sync_hermes(runtime, [login], [])
    await sync_hermes(runtime, [login], [], logout=False)
    assert state.read_bytes() == previous
    await sync_hermes(runtime, [], [login])
    assert not await hermes_problems(runtime, {"chatgpt": login})
    await sync_hermes(runtime, [login], [])
    assert json.loads(state.read_text()) == []
