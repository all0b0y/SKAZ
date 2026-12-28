"""OpenCode drops a configured key while it stores one of its own, so SKAZ's key must be the active one."""
from __future__ import annotations

import json
import secrets
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from skaz.knowledge.account_providers import PROVIDERS, Delivery, DeliveryError
from skaz.knowledge.agents import tool_delivery
from skaz.knowledge.agents.tool_delivery import opencode_problems, reconcile_opencode, sync_tool
from tests.knowledge.test_tool_delivery import _runtime


class Store:
    """``opencode auth`` 2.4.5 as SKAZ uses it: the active credential is listed first."""

    def __init__(self, rows: dict[str, list[dict[str, Any]]]) -> None:
        self.rows = rows
        self.argv: list[tuple[str, ...]] = []
        self.secrets: list[str] = []
        self.keep: set[str] = set()

    async def connections(self) -> list[dict[str, Any]]:
        return [{"id": name, "name": name, "connections": [{"type": "credential", **row} for row in rows]}
                for name, rows in self.rows.items() if rows]

    async def change_credentials(self, *args: str, stdin: bytes | None = None) -> None:
        self.argv.append(args)
        if args[0] == "import":
            for entry in json.loads(stdin or b"[]"):
                self.secrets.append(entry["value"]["key"])
                rows = self.rows.setdefault(entry["integrationID"], [])
                if not any(row["id"] == entry["id"] for row in rows):  # import keeps the current selection
                    rows.append({"id": entry["id"], "label": entry["label"], "method": "key"})
        elif args[0] == "switch":
            rows = self.rows[args[1]]
            rows.sort(key=lambda row: row["id"] != args[2])
        elif args[0] == "logout" and args[2] not in self.keep:
            self.rows[args[1]] = [row for row in self.rows[args[1]] if row["id"] != args[2]]


def _key(ident: str, key: str) -> Delivery:
    return Delivery(ident, "openrouter", "key", None, key)


async def test_skaz_key_preserves_other_credentials_of_its_provider() -> None:
    store = Store({
        "openrouter": [{"id": "cred_old", "label": "OpenRouter", "method": "key"}],
        "anthropic": [{"id": "cred_login", "label": "Claude", "method": "oauth"}],
    })
    first = _key("a1", "sk-or-first-key")
    await reconcile_opencode(store, [], [first])  # type: ignore[arg-type]
    active, other = store.rows["openrouter"]
    assert other["id"] == "cred_old"
    assert active["id"].startswith("cred_skaz") and active["label"].startswith("SKAZ-")
    assert store.rows["anthropic"] == [{"id": "cred_login", "label": "Claude", "method": "oauth"}]
    # The key goes only to stdin, never to the command line.
    assert store.secrets == ["sk-or-first-key"] and not any("sk-or" in a for args in store.argv for a in args)

    store.argv.clear()
    await reconcile_opencode(store, [first], [first])  # type: ignore[arg-type]
    assert store.argv == []  # nothing differs: nothing runs

    second = _key("a1", "sk-or-second-key")
    await reconcile_opencode(store, [first], [second])  # type: ignore[arg-type]
    replaced, preserved = store.rows["openrouter"]
    assert preserved == other
    assert replaced["id"] != active["id"] and replaced["label"] == active["label"]

    await reconcile_opencode(store, [second], [])  # type: ignore[arg-type]
    assert store.rows["openrouter"] == [other]


async def test_a_key_that_opencode_keeps_is_reported() -> None:
    store = Store({"openrouter": [{"id": "cred_old", "label": "OpenRouter", "method": "key"}]})
    first = _key("a1", "sk-or-first-key")
    await reconcile_opencode(store, [], [first])  # type: ignore[arg-type]
    store.keep.add(store.rows["openrouter"][0]["id"])
    with pytest.raises(DeliveryError, match="older key"):
        await reconcile_opencode(store, [first], [])  # type: ignore[arg-type]


def _profile(tmp_path: Path, store: Store, monkeypatch: pytest.MonkeyPatch) -> Any:
    runtime = _runtime(tmp_path)
    engine = runtime.kb_agents.registry.engines["opencode"]
    monkeypatch.setattr(engine, "connections", store.connections)
    monkeypatch.setattr(engine, "change_credentials", store.change_credentials)
    return runtime


async def test_codex_detects_wrong_copy_without_touching_either_profile(tmp_path: Path) -> None:
    runtime = _runtime(tmp_path)
    selected = replace(_key("a", "fixture-one"), provider="openai")
    await sync_tool(runtime, "codex", [], [selected])
    browser = tmp_path / "codex/account/profile/auth.json"
    browser.parent.mkdir()
    browser.write_text("owned by the CLI")
    copy = tmp_path / "codex/account/key-profile/auth.json"
    copy.write_text(json.dumps({"OPENAI_API_KEY": "fixture-two"}))
    original = copy.read_bytes()
    issues = await tool_delivery.codex_problems(runtime, {"openai": selected})
    assert "openai" in issues and "fixture" not in str(issues)
    assert copy.read_bytes() == original
    await sync_tool(runtime, "codex", [selected], [selected], retry="openai")
    assert not await tool_delivery.codex_problems(runtime, {"openai": selected})
    assert browser.read_text() == "owned by the CLI"


async def test_opencode_detects_wrong_file_or_override_without_repairing_another_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = Store({})
    runtime = _profile(tmp_path, store, monkeypatch)
    first = _key("first", "fixture-one")
    second = Delivery("second", "anthropic", "key", None, "fixture-two")
    accounts = [first, second]
    await sync_tool(runtime, "opencode", [], accounts)
    root = tmp_path / "agents/opencode"
    key = root / "keys/openrouter.key"
    key.write_text("older copy")
    other = root / "keys/other.key"
    other.write_text("untouched")
    config = root / "accounts.json"
    data = json.loads(config.read_text())
    data["provider"].pop("anthropic")
    config.write_text(json.dumps(data))
    store.argv.clear()
    chosen = {item.provider: item for item in accounts}
    assert set(await opencode_problems(runtime, chosen)) == {"openrouter", "anthropic"}
    assert not store.argv
    missing = [replace(first, key=None), second]
    await sync_tool(runtime, "opencode", missing, missing, retry="anthropic")
    assert set(await opencode_problems(runtime, chosen)) == {"openrouter"}
    assert key.read_text() == "older copy" and other.read_text() == "untouched"
    await sync_tool(runtime, "opencode", accounts, accounts, retry="openrouter")
    assert not await opencode_problems(runtime, chosen)
    assert other.read_text() == "untouched"


async def test_opencode_switch_back_activates_the_browser_only_after_explicit_selection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    outside = {"id": "outside", "label": "Office", "method": "key"}
    browser = {"id": "browser", "label": "Work", "method": "oauth"}
    store = Store({"openai": [browser, outside]})
    runtime = _profile(tmp_path, store, monkeypatch)
    login = Delivery("login", "chatgpt", "signin", None)
    key = Delivery("one", "openai", "key", None, "fixture")
    await sync_tool(runtime, "opencode", [], [login, key])
    assert store.rows["openai"] == [browser, outside] and not store.argv
    await sync_tool(runtime, "opencode", [login, key], [key, login])
    assert not await opencode_problems(runtime, {"openai": key})
    assert store.rows["openai"][1:] == [browser, outside]
    await sync_tool(runtime, "opencode", [key, login], [login, key])
    assert not await opencode_problems(runtime, {"openai": login})
    assert store.rows["openai"] == [browser, outside]
    assert not (tmp_path / "agents/opencode/keys/openai.key").exists()


async def test_opencode_declines_ambiguous_browser_before_changing_any_credential(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = Store({"openai": [{"id": name, "method": "oauth"} for name in ("a", "b")]})
    runtime = _profile(tmp_path, store, monkeypatch)
    key = Delivery("one", "openai", "key", None, "fixture")
    login = Delivery("login", "chatgpt", "signin", None)
    await sync_tool(runtime, "opencode", [], [key])
    store.rows["openai"].reverse()
    previous = store.rows["openai"].copy()
    store.argv.clear()
    with pytest.raises(DeliveryError):
        await sync_tool(runtime, "opencode", [key], [login, key])
    assert store.rows["openai"] == previous and not store.argv


async def test_opencode_failed_switch_restores_prior_selection_and_never_logs_out_an_external_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    class FailOnce(Store):
        async def change_credentials(self, *args: str, stdin: bytes | None = None) -> None:
            await super().change_credentials(*args, stdin=stdin)
            if args[0] == "switch" and sum(call[0] == "switch" for call in self.argv) == 1:
                raise OSError

    original = [{"id": "outside", "label": "Office", "method": "key"}]
    store = FailOnce({"openrouter": original.copy()})
    runtime = _profile(tmp_path, store, monkeypatch)
    with pytest.raises(DeliveryError):
        await sync_tool(runtime, "opencode", [], [_key("one", "fixture")])
    assert store.rows["openrouter"] == original
    assert all(cmd[-1] != "outside" for cmd in store.argv if cmd[0] == "logout")


async def test_changed_opencode_login_requires_explicit_rebinding_or_detach(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    login = Delivery("browser", "chatgpt", "signin", None)
    store = Store({"openai": [{"id": "original", "method": "oauth"}]})
    runtime = _profile(tmp_path, store, monkeypatch)
    await sync_tool(runtime, "opencode", [], [login])
    store.rows["openai"] = [{"id": "replacement", "method": "oauth"}]
    runtime = _profile(tmp_path, store, monkeypatch)  # restart
    assert "openai" in await opencode_problems(runtime, {"openai": login})
    with pytest.raises(DeliveryError):
        await sync_tool(runtime, "opencode", [login], [])
    await sync_tool(runtime, "opencode", [login], [], logout=False)
    assert not store.argv
    await sync_tool(runtime, "opencode", [], [login])
    store.rows["openai"] = [{"id": "new", "method": "oauth"}]
    await sync_tool(runtime, "opencode", [login], [login], retry="chatgpt")
    assert not await opencode_problems(runtime, {"openai": login})
    await sync_tool(runtime, "opencode", [login], [])
    assert store.argv == [("logout", "openai", "new")]


async def test_v1_can_disconnect_but_never_logout_an_unidentified_account(tmp_path: Path) -> None:
    from tests.knowledge.test_agent_opencode import engine_for, scenario

    (tmp_path / "data").mkdir()
    runtime = _runtime(tmp_path / "data")
    engine, fake = engine_for(tmp_path, scenario(auth_list="●  OpenAI api\n└  1 credential\n"))
    runtime.kb_agents.registry.engines["opencode"] = engine
    login = Delivery("browser", "chatgpt", "signin", None)
    await sync_tool(runtime, "opencode", [], [login])
    with pytest.raises(DeliveryError):
        await sync_tool(runtime, "opencode", [login], [])
    await sync_tool(runtime, "opencode", [login], [], logout=False)
    assert all(record["argv"][:2] != ["auth", "logout"] for record in fake.records("start"))
    key = Delivery("key", "openai", "key", None, "fixture")
    await sync_tool(runtime, "opencode", [], [key])
    assert "openai" in await opencode_problems(runtime, {"openai": key})


async def test_managed_key_selection_is_verified_independently_for_all_opencode_providers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = Store({})
    runtime = _profile(tmp_path, store, monkeypatch)
    selected = {p.id: Delivery(p.id, p.id, "key", None, secrets.token_urlsafe())
                for p in PROVIDERS.values() if p.kind == "key" and "opencode" in p.agents}
    assert len(selected) == 26
    await sync_tool(runtime, "opencode", [], list(selected.values()))
    assert not await opencode_problems(runtime, selected)
    assert len(store.rows) == len(selected)
    store.argv.clear()
    store.rows["google"].insert(0, {"id": "other", "method": "key"})
    store.rows["vercel"].clear()
    assert set(await opencode_problems(runtime, selected)) == {"gemini", "ai-gateway"}
    assert not store.argv


async def test_unsafe_agent_directory_is_never_opened_during_account_inspection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = Store({})
    runtime = _profile(tmp_path, store, monkeypatch)
    key = _key("one", "fixture")
    await sync_tool(runtime, "opencode", [], [key])
    engine = runtime.kb_agents.registry.engines["opencode"]
    outside = tmp_path / "other"
    outside.mkdir()
    engine.data_home.symlink_to(outside, target_is_directory=True)
    store.argv.clear()
    assert "openrouter" in await opencode_problems(runtime, {"openrouter": key})
    with pytest.raises(OSError):
        engine.prepare()
    assert not list(outside.iterdir()) and not store.argv


async def test_an_unreadable_active_credential_never_makes_the_next_one_look_active(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = Store({})
    runtime = _profile(tmp_path, store, monkeypatch)
    login = Delivery("login", "chatgpt", "signin", None)
    store.rows["openai"] = [{"id": "one", "method": "oauth"}]
    await sync_tool(runtime, "opencode", [], [login])
    store.rows["openai"].insert(0, {"method": "oauth"})
    assert "openai" in await opencode_problems(runtime, {"openai": login})
    with pytest.raises(DeliveryError):
        await sync_tool(runtime, "opencode", [login], [])
    assert not store.argv
