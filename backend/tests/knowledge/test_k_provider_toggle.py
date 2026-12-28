"""Provider selection and dispatch across actual app restarts, without real agents."""
from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.agents.engine import ModelOption
from skaz.knowledge.agents.fake import FakeEngine
from skaz.knowledge.agents.hub import build_agents_hub
from skaz.secrets import MemorySecretStore
from tests.conftest import TOKEN
from tests.knowledge.ingest_support import settle
from tests.knowledge.test_agent_install import FakeExecutor


@pytest.mark.parametrize("restore", [False, True])
async def test_provider_toggle_persists_exact_selection_and_blocks_dispatch(
    kb_config: AppConfig, tmp_path: Path, restore: bool,
) -> None:
    first = "openrouter:keep"
    removed = "openrouter:removed"
    retired = "openrouter:retired"
    added = "openrouter:new"
    other = "anthropic:keep"

    @asynccontextmanager
    async def server(ids: Sequence[str]) -> AsyncIterator[tuple[httpx.AsyncClient, FakeEngine, Any]]:
        app = create_app(kb_config, secret_store=MemorySecretStore(), http_client=httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _: httpx.Response(599)),
        ))
        runtime = app.state.runtime
        agent = FakeEngine("hermes", models=[ModelOption(model, model) for model in ids])
        runtime.kb_agents = build_agents_hub(
            tmp_path / "fixture-agents", settings=runtime.kb.settings,
            codex=runtime.codex_connection,
            engines={"hermes": agent, "codex": FakeEngine("codex"), "claude_code": FakeEngine("claude_code")},
            executor=FakeExecutor([([], 0)]), locate_cli=lambda _: None, user_home=tmp_path,
        )
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8765",
            headers={"Authorization": f"Bearer {TOKEN}"},
        ) as client:
            try:
                yield client, agent, runtime
            finally:
                await runtime.kb_chats.close()
                await runtime.http.aclose()
                runtime.close()

    def hermes(response: httpx.Response) -> dict[str, Any]:
        assert response.is_success, response.text
        return dict(next(agent for agent in response.json()["agents"] if agent["id"] == "hermes"))

    def options(view: dict[str, Any], field: str) -> set[str]:
        return {item["id"] for item in view["models"] if item[field]}

    initial = [first, removed, retired, other]
    toggle = {"kind": "provider", "engine": "hermes", "provider": "openrouter"}
    async with server(initial) as (client, agent, runtime):
        assert (await client.post("/kb/library", json={})).is_success
        chat = await client.post("/kb/chats", json={"engine": "hermes", "model": first})
        assert chat.status_code == 201, chat.text
        chat_id = chat.json()["id"]
        off = await client.patch("/kb/agents/models", json={"changes": [{**toggle, "value": False}]})
        assert options(hermes(off), "visible") == {other}
        assert options(hermes(off), "selected") == set(initial)
        assert hermes(off)["signed_in"]
        blocked = await client.post(f"/kb/chats/{chat_id}/messages", json={"text": "A local test."})
        assert blocked.status_code == 202, blocked.text
        await settle(lambda: not runtime.kb_chats.active_runs())
        assert not agent.turns
        view = (await client.get(f"/kb/chats/{chat_id}")).json()
        assert view["model"] == first and view["messages"][-1]["state"] == "failed"
        other_chat = (await client.post("/kb/chats", json={"engine": "hermes", "model": other})).json()["id"]
        sent = await client.post(f"/kb/chats/{other_chat}/messages", json={"text": "The other route."})
        assert sent.status_code == 202, sent.text
        await settle(lambda: not runtime.kb_chats.active_runs())
        assert [turn.model for turn in agent.turns] == [other]

    catalog = ([first] if restore else []) + [removed, added, other]
    async with server(catalog) as (client, _, _):
        off_view = hermes(await client.get("/kb/agents"))
        assert options(off_view, "visible") == {other}
        assert options(off_view, "selected") == set(catalog) - {added}
        assert not next(p for p in off_view["providers"] if p["id"] == "openrouter")["visible"]
        updated = await client.patch("/kb/agents/models", json={"changes": [
            {"kind": "model", "engine": "hermes", "model": removed, "value": False},
            {**toggle, "value": True},
        ]})
        expected = {first, other} if restore else {other}
        assert options(hermes(updated), "visible") == expected
        assert options(hermes(updated), "selected") == expected
        assert hermes(updated)["signed_in"]

    async with server([*catalog, retired]) as (client, _, _):
        assert options(hermes(await client.get("/kb/agents")), "visible") == expected
