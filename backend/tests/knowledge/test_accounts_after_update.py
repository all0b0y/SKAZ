"""Accounts of a profile that an update (or a removed program) left without its agents.

The Hermes program is the disposable one of ``test_hermes_delivery``. It keeps digests only.
Nothing here opens a folder of the user's own Hermes or OpenCode.
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from secrets import token_urlsafe
from typing import Any

import httpx
import pytest

from skaz.knowledge import account_delivery, account_service
from skaz.knowledge.account_providers import Delivery, DeliveryError
from skaz.knowledge.agents.hermes_delivery import hermes_external, hermes_problems, sync_hermes
from skaz.knowledge.install.system import Located
from tests.knowledge.test_hermes_delivery import CLI, _fixture
from tests.knowledge.test_opencode_keys import Store

ACCOUNTS = "/kb/accounts"
LOGIN = {"provider": "openai-codex", "label": "first", "kind": "oauth", "id": "one", "pos": 0}


class Profile:
    """One SKAZ profile whose agent programs can disappear and come back."""

    def __init__(self, runtime: Any, root: Path, patch: pytest.MonkeyPatch) -> None:
        self.runtime = runtime
        self.engines = runtime.kb_agents.registry.engines
        self.hermes, self.opencode = self.engines["hermes"], self.engines["opencode"]
        self.agents = runtime.config.data_dir / "agents"
        self.program = root / "programs" / "hermes"
        self.program.parent.mkdir()
        self.program.write_text(f"#!{sys.executable}\n" + CLI)
        self.program.chmod(0o700)
        self.hermes.prepare()
        self.pool = self.hermes.home / "pool.json"
        self.pool.write_text("[]")
        (self.hermes.home / "auth.json").touch()
        self.store = Store({})
        (self.opencode.data_home / "opencode").mkdir(parents=True)
        self.installed = {"hermes", "opencode"}
        self.logouts: list[str] = []

        def locate(name: str) -> Located | None:
            return Located(self.program, "/usr/bin:/bin") if name in self.installed else None

        async def connections() -> list[dict[str, Any]] | None:
            return await self.store.connections() if "opencode" in self.installed else None

        async def change(*args: str, stdin: bytes | None = None) -> None:
            if "opencode" not in self.installed:
                raise FileNotFoundError("OpenCode is not installed.")
            await self.store.change_credentials(*args, stdin=stdin)

        async def logout() -> None:
            if "codex" not in self.installed:
                raise ValueError("Codex is not installed.")
            self.logouts.append("codex")

        for engine in (self.hermes, self.opencode):
            patch.setattr(engine, "_locate", locate)
        patch.setattr(self.opencode, "connections", connections)
        patch.setattr(self.opencode, "change_credentials", change)
        patch.setattr(runtime.codex_connection, "logout", logout)
        patch.setattr(runtime.codex_connection, "locate", lambda: locate("codex"))

    def rows(self, provider: str | None = None) -> list[dict[str, Any]]:
        data = json.loads(self.pool.read_text())
        return [row for row in data if provider in (None, row["provider"])]

    def put(self, *rows: dict[str, Any]) -> None:
        self.pool.write_text(json.dumps(rows))
        (self.hermes.home / "auth.json").touch()

    def restart(self) -> account_service.AccountService:
        service = account_service.AccountService(self.runtime)
        self.runtime.accounts = service
        return service


@pytest.fixture
def profile(kb_app: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Profile:
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")

    async def works(*args: object) -> str:
        return "ok"

    monkeypatch.setattr(account_service, "check_provider", works)
    return Profile(kb_app.state.runtime, tmp_path, monkeypatch)


async def add(client: httpx.AsyncClient, provider: str, agents: list[str], key: str = "") -> str:
    method = {"kind": "key", "key": key} if key else {"kind": "signin"}
    response = await client.post(ACCOUNTS, json={"provider": provider, "agents": agents, **method})
    assert response.status_code == 200, response.text
    own = [row for row in response.json()["accounts"] if not row["external_agent"]]
    return str(own[-1]["id"])


async def view(client: httpx.AsyncClient) -> dict[str, Any]:
    data: dict[str, Any] = (await client.get(ACCOUNTS)).json()
    return data


# -- removal never depends on the program ------------------------------------------------


async def test_a_key_can_be_removed_while_its_agents_are_missing(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    secret = token_urlsafe()
    ident = await add(kb_client, "openrouter", ["hermes", "opencode"], secret)
    assert profile.rows("openrouter") and profile.store.rows["openrouter"]
    profile.installed.clear()
    removed = await kb_client.delete(f"{ACCOUNTS}/{ident}")
    assert removed.status_code == 200, removed.text
    assert not removed.json()["accounts"] and not removed.json()["agents"]["hermes"]
    assert "account:" + ident not in profile.runtime.secrets.stored_values()
    # What SKAZ itself wrote goes at once, without the program.
    assert not (profile.opencode.root / "keys" / "openrouter.key").exists()
    assert not profile.hermes.account_routes.exists()
    waiting = (profile.agents / "accounts-pending.json").read_text()
    assert secret not in waiting and "openrouter" in waiting
    # The copies inside the agents go as soon as the agents are back.
    await profile.restart().restore()
    assert profile.rows("openrouter")
    profile.installed.update({"hermes", "opencode"})
    await profile.restart().restore()
    assert not profile.rows("openrouter") and not profile.store.rows["openrouter"]
    assert not (profile.agents / "accounts-pending.json").exists()


async def test_leftover_cleanup_keeps_a_key_added_again(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    first = await add(kb_client, "openrouter", ["hermes"], token_urlsafe())
    mine = {"provider": "openrouter", "label": "Mine", "kind": "api_key", "id": "mine", "pos": 7}
    profile.put(*profile.rows(), mine)
    profile.installed.clear()
    assert (await kb_client.delete(f"{ACCOUNTS}/{first}")).status_code == 200
    profile.installed.add("hermes")
    await add(kb_client, "openrouter", ["hermes"], token_urlsafe())
    kept = profile.rows("openrouter")
    assert len(kept) == 3
    await profile.restart().restore()
    labels = [row["label"] for row in profile.rows("openrouter")]
    assert len(labels) == 2 and "Mine" in labels


async def test_an_assignment_can_be_cleared_without_the_program(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    ident = await add(kb_client, "openrouter", ["hermes"], token_urlsafe())
    profile.installed.clear()
    cleared = await kb_client.put("/kb/agents/hermes/accounts", json={"account_ids": []})
    assert cleared.status_code == 200 and not cleared.json()["agents"]["hermes"]
    assert [row["id"] for row in cleared.json()["accounts"]] == [ident]
    # Assigning needs the program: SKAZ never claims a delivery it did not make.
    again = await kb_client.put("/kb/agents/hermes/accounts", json={"account_ids": [ident]})
    assert again.status_code == 503


async def test_a_program_that_refuses_still_rolls_back(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    ident = await add(kb_client, "openrouter", ["hermes"], token_urlsafe())
    (profile.hermes.home / "keep").touch()
    assert (await kb_client.delete(f"{ACCOUNTS}/{ident}")).status_code == 503
    assert [row["id"] for row in (await view(kb_client))["accounts"]] == [ident]
    assert not (profile.agents / "accounts-pending.json").exists()


@pytest.mark.parametrize("present", [True, False])
async def test_removing_a_sign_in_removes_every_one_of_that_service_in_the_skaz_folder(
    kb_client: httpx.AsyncClient, profile: Profile, present: bool,
) -> None:
    profile.put(LOGIN)
    ident = await add(kb_client, "chatgpt", ["hermes"])
    key = {"provider": "openai-codex", "label": "key", "kind": "api_key", "id": "key", "pos": 3}
    profile.put(LOGIN, {**LOGIN, "id": "two", "label": "second", "pos": 1}, key)
    if not present:
        profile.installed.clear()
    removed = await kb_client.delete(f"{ACCOUNTS}/{ident}")
    assert removed.status_code == 200, removed.text
    assert not removed.json()["accounts"]
    if not present:
        assert len(profile.rows()) == 3
        profile.installed.add("hermes")
        await profile.restart().restore()
    assert [row["id"] for row in profile.rows()] == ["key"]


async def test_removing_a_sign_in_covers_all_its_agents(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    profile.installed.add("codex")

    async def signed_in(_runtime: Any, agent: str, provider: str) -> bool:
        return True

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(account_service, "signin_state", signed_in)
        profile.put(LOGIN)
        profile.store.rows["openai"] = [{"id": "login", "label": "ChatGPT", "method": "oauth"}]
        ident = await add(kb_client, "chatgpt", ["hermes"])
        for agent in ("codex", "opencode"):
            assert await add(kb_client, "chatgpt", [agent]) == ident
        removed = await kb_client.delete(f"{ACCOUNTS}/{ident}")
    assert removed.status_code == 200, removed.text
    assert not removed.json()["accounts"]
    assert not profile.rows() and not profile.store.rows["openai"] and profile.logouts == ["codex"]


async def test_a_sign_in_the_agent_keeps_is_said_and_stays_visible(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    profile.put(LOGIN)
    ident = await add(kb_client, "chatgpt", ["hermes"])
    (profile.hermes.home / "keep").touch()
    refused = await kb_client.delete(f"{ACCOUNTS}/{ident}")
    assert refused.status_code == 503 and "Hermes" in refused.json()["detail"]
    left = await view(kb_client)
    assert [row["id"] for row in left["accounts"]] == ["external-hermes-chatgpt"]
    (profile.hermes.home / "keep").unlink()
    assert (await kb_client.delete(f"{ACCOUNTS}/external-hermes-chatgpt")).status_code == 200
    assert not (await view(kb_client))["accounts"]


# -- entries added in the agent itself, inside the SKAZ folder ------------------------------


async def test_external_entries_of_the_skaz_folder_can_be_removed(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    mine = await add(kb_client, "openrouter", ["hermes", "opencode"], token_urlsafe())
    old = {"provider": "openrouter", "label": "SKAZ", "kind": "api_key", "id": "old", "pos": 9}
    other = {"provider": "anthropic", "label": "Claude", "kind": "api_key", "id": "claude", "pos": 0}
    profile.put(*profile.rows(), old, other)
    profile.store.rows["openrouter"].append({"id": "cred_old", "label": "Old", "method": "key"})
    ids = {row["id"] for row in (await view(kb_client))["accounts"]}
    assert {"external-hermes-openrouter", "external-opencode-openrouter"} <= ids
    for agent in ("hermes", "opencode"):
        path = f"{ACCOUNTS}/external-{agent}-openrouter"
        assert (await kb_client.delete(path)).status_code == 200
        assert (await kb_client.delete(path)).status_code == 404
    # SKAZ's own key and the entries of other services stay.
    assert [row["id"] for row in profile.rows("anthropic")] == ["claude"]
    assert len(profile.rows("openrouter")) == 1 and len(profile.store.rows["openrouter"]) == 1
    assert mine in (await view(kb_client))["agents"]["hermes"]
    # Only removal is possible. An external entry still cannot be edited or checked from SKAZ.
    assert (await kb_client.post(f"{ACCOUNTS}/external-hermes-anthropic/check")).status_code == 409


async def test_other_sign_ins_can_be_removed_beside_the_one_in_use(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    profile.put(LOGIN)
    ident = await add(kb_client, "chatgpt", ["hermes"])
    profile.put(LOGIN, {**LOGIN, "id": "two", "label": "second", "pos": 1})
    extra = next(row for row in (await view(kb_client))["accounts"] if row["external_agent"])
    assert extra["external_count"] == 1
    left = (await kb_client.delete(f"{ACCOUNTS}/{extra['id']}")).json()
    assert [row["id"] for row in left["accounts"]] == [ident] and not left["route_problems"]
    assert [row["id"] for row in profile.rows()] == ["one"]


# -- the first start after an update ------------------------------------------------------


def moved(profile: Profile) -> None:
    """The earlier version kept its copies outside this folder, so the folder knows none of them."""
    profile.put(*(row for row in profile.rows() if not row["label"].startswith("SKAZ-")))
    profile.store.rows.clear()
    for file in profile.hermes.policy_dir.glob("browser-*.id"):
        file.unlink()
    (profile.agents / "accounts-restored.json").unlink(missing_ok=True)


async def test_the_first_start_connects_the_agents_again_without_a_sign_in(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    second = {**LOGIN, "id": "two", "label": "second", "pos": 1}
    profile.put(LOGIN)
    await add(kb_client, "chatgpt", ["hermes"])
    await add(kb_client, "openrouter", ["hermes", "opencode"], token_urlsafe())
    profile.put(*profile.rows(), second)
    moved(profile)
    before = await view(kb_client)
    assert set(before["route_problems"]["hermes"]) == {"chatgpt", "openrouter"}
    assert set(before["route_problems"]["opencode"]) == {"openrouter"}
    await profile.restart().restore()
    after = await view(kb_client)
    assert not after["route_problems"], after["route_problems"]
    assert [row["id"] for row in profile.rows("openai-codex")] == ["one", "two"]
    assert after["revision"] != before["revision"]
    # Once only: a copy removed later in the agent is the user's decision.
    moved_again = profile.rows("openai-codex")
    profile.put(*moved_again)
    profile.store.argv.clear()
    await profile.restart().restore()
    assert not profile.rows("openrouter") and not profile.store.argv


async def test_a_missing_program_is_tried_again_at_the_next_start(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    await add(kb_client, "openrouter", ["hermes", "opencode"], token_urlsafe())
    moved(profile)
    profile.installed.discard("hermes")
    await profile.restart().restore()
    assert profile.store.rows["openrouter"] and not profile.rows()
    profile.installed.add("hermes")
    await profile.restart().restore()
    assert profile.rows("openrouter")


async def test_a_replaced_sign_in_is_never_taken_over_silently(
    kb_client: httpx.AsyncClient, profile: Profile,
) -> None:
    profile.put(LOGIN)
    await add(kb_client, "chatgpt", ["hermes"])
    (profile.agents / "accounts-restored.json").unlink(missing_ok=True)
    profile.put({**LOGIN, "id": "someone-else"})
    await profile.restart().restore()
    assert "chatgpt" in (await view(kb_client))["route_problems"]["hermes"]


async def test_one_failure_does_not_stop_the_others_or_the_app(
    kb_client: httpx.AsyncClient, profile: Profile, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await add(kb_client, "openrouter", ["hermes", "opencode"], token_urlsafe())
    moved(profile)
    real = account_delivery.sync_agent

    async def broken(runtime: Any, agent: str, *args: Any, **kwargs: Any) -> None:
        if agent == "hermes":
            raise DeliveryError("Hermes could not update its accounts.")
        await real(runtime, agent, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(account_service, "sync_agent", broken)
        await profile.restart().restore()
    assert profile.store.rows["openrouter"] and not profile.rows()
    await profile.restart().restore()  # a key that did not arrive is worth another try
    assert profile.rows("openrouter")


@pytest.mark.parametrize(("state", "listed"), [(True, True), (False, False), (None, False)])
async def test_a_codex_already_signed_in_here_is_listed_without_a_sign_in(
    kb_client: httpx.AsyncClient, profile: Profile, monkeypatch: pytest.MonkeyPatch,
    state: bool | None, listed: bool,
) -> None:
    profile.installed.add("codex")
    profile.put(LOGIN)
    shared = await add(kb_client, "chatgpt", ["hermes"])

    async def status(_runtime: Any, agent: str, provider: str) -> bool | None:
        return state if agent == "codex" else True

    monkeypatch.setattr(account_service, "signin_state", status)
    await profile.restart().restore()
    after = await view(kb_client)
    assert after["agents"]["codex"] == ([shared] if listed else [])
    assert after["agents"]["hermes"] == [shared] and not profile.logouts
    assert ("codex" in profile.runtime.accounts.restoring.restored()) is (state is not None)
    if listed:
        assert after["applied"]["codex"] == {"openai": shared}


async def test_a_disconnected_codex_stays_disconnected(
    kb_client: httpx.AsyncClient, profile: Profile, monkeypatch: pytest.MonkeyPatch,
) -> None:
    profile.installed.add("codex")

    async def status(*args: object) -> bool:
        return True

    monkeypatch.setattr(account_service, "signin_state", status)
    ident = await add(kb_client, "chatgpt", ["codex"])
    assert (await kb_client.delete(f"/kb/agents/codex/accounts/{ident}/assignment")).status_code == 200
    await profile.restart().restore()
    assert not (await view(kb_client))["agents"]["codex"]


async def test_a_new_profile_has_nothing_to_restore(profile: Profile) -> None:
    await profile.restart().restore()
    assert not profile.rows() and not profile.store.argv
    assert not (profile.agents / "accounts-pending.json").exists()


# -- several sign-ins of one service ------------------------------------------------------


async def test_the_bound_sign_in_wins_over_the_other_one(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    login = Delivery("login", "chatgpt", "signin", None)
    pool = home / "pool.json"
    pool.write_text(json.dumps([LOGIN]))
    await sync_hermes(runtime, [], [login])
    pool.write_text(json.dumps([LOGIN, {**LOGIN, "id": "two", "label": "second", "pos": 1}]))
    (home / "auth.json").touch()
    assert not await hermes_problems(runtime, {"chatgpt": login})
    # Signing out touches exactly the bound one. The other stays, visible as added in Hermes.
    await sync_hermes(runtime, [login], [])
    assert [row["id"] for row in json.loads(pool.read_text())] == ["two"]
    assert await hermes_external(runtime) == ["chatgpt"]


async def test_a_new_sign_in_beside_an_expired_one_is_used(tmp_path: Path) -> None:
    runtime, home = _fixture(tmp_path)
    login = Delivery("login", "chatgpt", "signin", None)
    pool = home / "pool.json"
    expired = {**LOGIN, "status": "auth failed (401)"}
    pool.write_text(json.dumps([expired, {**LOGIN, "id": "new", "label": "new", "pos": 1}]))
    await sync_hermes(runtime, [], [login])
    assert not await hermes_problems(runtime, {"chatgpt": login})
    ordered = sorted(json.loads(pool.read_text()), key=lambda row: row["pos"])
    assert [row["id"] for row in ordered] == ["new", "one"]


async def test_the_app_reconnects_in_the_background_and_closes_during_it(
    profile: Profile, monkeypatch: pytest.MonkeyPatch,
) -> None:
    accounts = profile.restart()
    started, undone = asyncio.Event(), []

    async def slow() -> None:
        started.set()
        try:
            await asyncio.sleep(60)
        finally:
            undone.append(True)

    monkeypatch.setattr(accounts, "restore", slow)
    accounts.on_start()
    await asyncio.wait_for(started.wait(), 2)
    await accounts.aclose()
    assert undone

    async def broken() -> None:
        raise OSError("disk")

    monkeypatch.setattr(accounts, "restore", broken)
    accounts.on_start()  # a failure stays in the log
    await asyncio.sleep(0)
    await accounts.aclose()
