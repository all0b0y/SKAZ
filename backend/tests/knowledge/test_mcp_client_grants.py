"""An independent MCP client cannot borrow the desktop's or a chat run's access."""
from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
from fastapi import FastAPI

from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.api import materials as materials_api
from skaz.knowledge.api.schemas import KbPassage
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.clients import CLIENT_TOOLS, McpClientScope
from skaz.knowledge.mcp.server import McpServer
from skaz.knowledge.mcp.tokens import McpRunScope
from skaz.knowledge.service import KnowledgeService
from skaz.secrets import MemorySecretStore

from .a1_library import Seeded, seed
from .test_mcp import legacy_headers, rpc, tool_text

GRANTS = "/kb/settings/mcp-clients"


async def test_reopen_citation_never_creates_or_substitutes_a_library(
    kb_app: FastAPI, kb_client: httpx.AsyncClient,
) -> None:
    kb = kb_app.state.runtime.kb
    original = kb.connect(None)
    other = kb.connect(str(kb.documents_dir / "OtherLibrary"))
    missing = kb.documents_dir / "NeverCreated"
    for path in (str(missing), other.root):
        response = await kb_client.post("/kb/library", json={"path": path, "expected_library_id": original.library_id})
        assert response.status_code == 409
        assert kb.view().library_id == other.library_id
        assert not missing.exists()
    restored = await kb_client.post("/kb/library", json={"path": original.root, "expected_library_id": original.library_id})
    assert restored.status_code == 200 and restored.json()["library_id"] == original.library_id


@pytest.fixture(name="seeded")
def seeded_library(kb_app: FastAPI) -> Seeded:
    kb = kb_app.state.runtime.kb
    assert kb.connect(None).state == "ready"
    return seed(kb)


@pytest.fixture(name="external")
async def external_client(kb_app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=kb_app),
                                 base_url="http://127.0.0.1:8765") as client:
        yield client


async def mint(owner: httpx.AsyncClient, material_id: str, *, control: bool = False) -> dict[str, Any]:
    current = (await owner.get(GRANTS)).json()["library_id"]
    issued = await owner.post(GRANTS, json={"name": "Terminal client", "library_id": current,
                                         "material_ids": [material_id], "chat_control": control})
    assert issued.status_code == 201, issued.text
    grant: dict[str, Any] = issued.json()
    return grant


async def test_independent_read_access_through_same_client_until_revoked(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, external: httpx.AsyncClient, seeded: Seeded,
) -> None:
    kb = kb_app.state.runtime.kb
    closed = kb.create_material(seeded.folder_id, "Closed lecture", "recording", [
        FragmentInput(text="Энтропия, но фраза предназначена только владельцу.", start_ms=0, end_ms=1000),
    ]).manifest.id
    grant = await mint(kb_client, seeded.lecture_id)
    token = grant["token"]
    headers = legacy_headers(token)
    assert (await external.get(GRANTS, headers=headers)).status_code == 401
    assert (await external.delete(f"{GRANTS}/{grant['id']}", headers=headers)).status_code == 401
    listed_grants = await kb_client.get(GRANTS)
    assert listed_grants.json()["clients"] == [{"id": grant["id"], "name": "Terminal client",
                                                "material_ids": [seeded.lecture_id], "available": True,
                                                "chat_control": False}]
    assert token not in listed_grants.text

    async def call(name: str, **args: Any) -> httpx.Response:
        return await external.post("/kb/mcp", headers=headers, json=rpc("tools/call", {
            "name": name, "arguments": args,
        }))

    discovered = await external.post("/kb/mcp", headers=headers, json=rpc("tools/list"))
    assert {tool["name"] for tool in discovered.json()["result"]["tools"]} == {
        "skaz_search", "skaz_get_fragment", "skaz_read_material", "skaz_run_program",
    }
    found = tool_text(await call("skaz_search", query="энтропия"))
    assert seeded.lecture_id in found and closed not in found and seeded.page_id not in found
    result = await call("skaz_get_fragment", material_id=seeded.lecture_id, seg=1)
    assert result.headers.get("cache-control") == "no-store"
    text = tool_text(result)
    assert "Энтропия — мера беспорядка системы." in text and f"{seeded.lecture_id}:seg-1" in text
    assert f"skaz://source/{listed_grants.json()['library_id']}/{seeded.lecture_id}/1" in text
    def projection(mid: str) -> str:
        return f'r = call("skaz_get_fragment", {{"material_id":"{mid}", "seg":1}})\nreturn r["source_url"]'

    projected = await call('skaz_run_program', program_id='quote', source=projection(seeded.lecture_id))
    assert not projected.json()['result']['isError']
    assert f"skaz://source/{listed_grants.json()['library_id']}/{seeded.lecture_id}/1" in tool_text(projected)
    private = await call('skaz_run_program', program_id='other', source=projection(closed))
    assert private.json()['result']['isError'] and 'skaz://source/' not in private.text
    denied = await call("skaz_get_fragment", material_id=closed, seg=1)
    assert denied.json()["result"]["isError"] and "skaz://source/" not in denied.text
    for unavailable in ("skaz_wiki_update_page", "skaz_chat_start", "skaz_mcp_call"):
        assert (await call(unavailable)).json()["error"]["code"] == -32602

    assert (await kb_client.delete(f"{GRANTS}/{grant['id']}")).status_code == 204
    assert (await call("skaz_get_fragment", material_id=seeded.lecture_id, seg=1)).status_code == 401
    assert (await kb_client.get(GRANTS)).json()["clients"] == []


async def test_rejects_empty_or_unknown_material_selection(
    kb_client: httpx.AsyncClient, seeded: Seeded,
) -> None:
    current = (await kb_client.get(GRANTS)).json()["library_id"]
    for lib, ids in ((current, []), (current, ["mat-not-in-this-library"]), ("other", [seeded.lecture_id])):
        response = await kb_client.post(GRANTS, json={"name": "Terminal client", "library_id": lib,
                                                     "material_ids": ids})
        assert response.status_code == 422, response.text
    assert (await kb_client.get(GRANTS)).json()["clients"] == []


async def test_desktop_passage_link_is_bound_to_its_original_library(
    kb_client: httpx.AsyncClient, seeded: Seeded,
) -> None:
    library_id = (await kb_client.get(GRANTS)).json()["library_id"]
    path = f"/kb/materials/{seeded.lecture_id}/passage"
    cited = await kb_client.get(path, params={"seg": 1, "library_id": library_id})
    assert cited.status_code == 200 and cited.json()["fragments"][0]["seg"] == 1
    other = await kb_client.get(path, params={"seg": 1, "library_id": "lib-000000000000"})
    assert other.status_code == 409 and "Энтропия" not in other.text


async def test_desktop_passage_discards_read_across_library_switch(
    kb_client: httpx.AsyncClient, seeded: Seeded, monkeypatch: pytest.MonkeyPatch,
) -> None:
    library_id = (await kb_client.get(GRANTS)).json()["library_id"]
    read = materials_api._passage

    def switch_after_read(kb: KnowledgeService, material_id: str, seg: int) -> KbPassage:
        passage = read(kb, material_id, seg)
        second = kb.documents_dir / "OtherLibrary"
        second.mkdir()
        assert kb.connect(str(second)).state == "ready"
        assert kb.connect(None).library_id == library_id
        return passage

    monkeypatch.setattr(materials_api, "_passage", switch_after_read)
    response = await kb_client.get(f"/kb/materials/{seeded.lecture_id}/passage",
                                   params={"seg": 1, "library_id": library_id})
    assert response.status_code == 409 and "Энтропия" not in response.text


async def test_client_launched_run_gets_narrower_revocable_access(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, external: httpx.AsyncClient, seeded: Seeded,
) -> None:
    server: McpServer = kb_app.state.runtime.kb_mcp
    grant = await mint(kb_client, seeded.lecture_id, control=True)
    parent = await server.resolve(grant["token"])
    assert isinstance(parent, McpClientScope) and parent.chat_control
    read_only = await mint(kb_client, seeded.lecture_id)
    reader = await server.resolve(read_only["token"])
    assert isinstance(reader, McpClientScope) and not reader.chat_control
    with pytest.raises(ValueError):
        server.issue_mcp_token(McpRunScope("unissued", CLIENT_TOOLS, client=reader))
    with pytest.raises(ValueError):
        server.issue_mcp_token(McpRunScope("overbroad", frozenset({"skaz_mcp_call"}), client=parent))
    child = server.issue_mcp_token(McpRunScope("delegated", CLIENT_TOOLS, client=parent))
    assert child != grant["token"]
    headers = legacy_headers(child)

    async def read(mid: str) -> httpx.Response:
        return await external.post("/kb/mcp", headers=headers, json=rpc("tools/call", {
            "name": "skaz_get_fragment", "arguments": {"material_id": mid, "seg": 1},
        }))

    other = kb_app.state.runtime.kb.create_material(seeded.folder_id, "Other lecture", "recording", [
        FragmentInput(text="Out of scope.", start_ms=0, end_ms=1000),
    ]).manifest.id
    assert f"{seeded.lecture_id}:seg-1" in tool_text(await read(seeded.lecture_id))
    assert (await read(other)).json()["result"]["isError"]
    listed = (await external.post("/kb/mcp", headers=headers, json=rpc("tools/list"))).json()
    assert {tool["name"] for tool in listed["result"]["tools"]} == CLIENT_TOOLS
    await kb_client.delete(f"{GRANTS}/{grant['id']}")
    assert (await read(seeded.lecture_id)).status_code == 401


async def test_grant_remains_revocable_when_another_library_is_open(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, external: httpx.AsyncClient, seeded: Seeded,
) -> None:
    kb = kb_app.state.runtime.kb
    grant = await mint(kb_client, seeded.lecture_id)
    headers = legacy_headers(grant["token"])
    listing = rpc("tools/list")
    assert (await external.post("/kb/mcp", headers=headers, json=listing)).status_code == 200

    second = kb.documents_dir / "OtherLibrary"
    second.mkdir()
    assert kb.connect(str(second)).state == "ready"
    assert (await external.post("/kb/mcp", headers=headers, json=listing)).status_code == 401
    rows = (await kb_client.get(GRANTS)).json()["clients"]
    assert [(row["id"], row["available"]) for row in rows] == [(grant["id"], False)]
    assert (await kb_client.delete(f"{GRANTS}/{grant['id']}")).status_code == 204

    assert kb.connect(None).state == "ready"
    assert (await external.post("/kb/mcp", headers=headers, json=listing)).status_code == 401


async def test_revocation_disallows_delivery_of_a_read_already_running(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, external: httpx.AsyncClient, seeded: Seeded,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry = kb_app.state.runtime.kb_tools
    original = registry.call
    result_ready, deliver = asyncio.Event(), asyncio.Event()

    async def hold(*args: Any, **kwargs: Any) -> Any:
        value = await original(*args, **kwargs)
        assert value.is_error is False
        result_ready.set()
        await deliver.wait()
        return value

    monkeypatch.setattr(registry, "call", hold)
    grant = await mint(kb_client, seeded.lecture_id)
    running = asyncio.create_task(external.post("/kb/mcp", headers=legacy_headers(grant["token"]),
        json=rpc("tools/call", {"name": "skaz_get_fragment", "arguments": {
            "material_id": seeded.lecture_id, "seg": 1,
        }})))
    try:
        await asyncio.wait_for(result_ready.wait(), timeout=3)
        assert (await kb_client.delete(f"{GRANTS}/{grant['id']}")).status_code == 204
    finally:
        deliver.set()
        response = await asyncio.wait_for(running, timeout=3)
    assert response.status_code == 401
    assert "Энтропия" not in response.text


@pytest.mark.parametrize("revoked", [False, True])
async def test_grant_survives_backend_restart_unless_revoked(
    kb_client: httpx.AsyncClient, kb_config: AppConfig, seeded: Seeded, revoked: bool,
) -> None:
    grant = await mint(kb_client, seeded.lecture_id)
    if revoked:
        assert (await kb_client.delete(f"{GRANTS}/{grant['id']}")).status_code == 204
    reopened: FastAPI = create_app(kb_config, secret_store=MemorySecretStore())
    runtime = reopened.state.runtime
    try:
        assert runtime.kb.open_connected()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=reopened),
                                     base_url="http://127.0.0.1:8765") as client:
            request = rpc("tools/call", {"name": "skaz_get_fragment",
                                       "arguments": {"material_id": seeded.lecture_id, "seg": 1}})
            result = await client.post("/kb/mcp", headers=legacy_headers(grant["token"]), json=request)
            if revoked:
                assert result.status_code == 401
            else:
                assert f"{seeded.lecture_id}:seg-1" in tool_text(result)
    finally:
        await runtime.http.aclose()
        runtime.close()
