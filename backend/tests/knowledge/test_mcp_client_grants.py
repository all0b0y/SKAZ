"""An independent MCP client cannot borrow the desktop's or a chat run's access."""
from __future__ import annotations

import asyncio
import json
import socket
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
import uvicorn
from fastapi import FastAPI

from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.api import materials as materials_api
from skaz.knowledge.api.schemas import KbPassage
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp import router as mcp_router
from skaz.knowledge.mcp.clients import CLIENT_TOOLS, McpClientScope
from skaz.knowledge.mcp.server import McpServer
from skaz.knowledge.mcp.tokens import McpRunScope
from skaz.knowledge.service import KnowledgeService
from skaz.secrets import MemorySecretStore
from tests.knowledge.ingest_support import settle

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
        response = await kb_client.post("/kb/library", json={
            "path": path, "expected_library_id": original.library_id,
        })
        assert response.status_code == 409
        assert kb.view().library_id == other.library_id
        assert not missing.exists()
    restored = await kb_client.post("/kb/library", json={
        "path": original.root, "expected_library_id": original.library_id,
    })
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


@pytest.fixture
async def keepalive_client(kb_app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    # ASGITransport buffers streaming replies and does not have a reusable TCP connection.
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        address = f"http://127.0.0.1:{sock.getsockname()[1]}"
        server = uvicorn.Server(uvicorn.Config(
            kb_app, lifespan="off", log_level="error", access_log=False, ws="none",
        ))
        task = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            await settle(lambda: server.started)
            async with httpx.AsyncClient(base_url=address, trust_env=False,
                                         limits=httpx.Limits(max_connections=1)) as client:
                yield client
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, 6)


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


@pytest.mark.parametrize("program", [False, True], ids=["direct", "program"])
@pytest.mark.parametrize("delegated", [False, True], ids=["independent", "delegated"])
async def test_revocation_disallows_delivery_of_a_read_already_running(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, keepalive_client: httpx.AsyncClient, seeded: Seeded,
    monkeypatch: pytest.MonkeyPatch, delegated: bool, program: bool,
) -> None:
    registry = kb_app.state.runtime.kb_tools
    original = registry.call
    result_ready, deliver = asyncio.Event(), asyncio.Event()

    async def hold(name: str, *args: Any, **kwargs: Any) -> Any:
        value = await original(name, *args, **kwargs)
        if name == "skaz_get_fragment":
            assert value.is_error is False
            result_ready.set()
            await deliver.wait()
        return value

    grant = await mint(kb_client, seeded.lecture_id, control=delegated)
    token = grant["token"]
    server: McpServer = kb_app.state.runtime.kb_mcp
    if delegated:
        parent = await server.resolve(token)
        assert isinstance(parent, McpClientScope)
        token = server.issue_mcp_token(McpRunScope("awaiting-read", CLIENT_TOOLS, client=parent))
    headers = legacy_headers(token)
    args = {"material_id": seeded.lecture_id, "seg": 1}
    payload = (rpc("tools/call", {"name": "skaz_run_program", "arguments": {
        "program_id": "awaiting-read", "source": f'return call("skaz_get_fragment", {json.dumps(args)})',
    }}) if program else rpc("tools/call", {"name": "skaz_get_fragment", "arguments": args}))
    before = await keepalive_client.post("/kb/mcp", headers=headers, json=payload)
    assert "Энтропия" in tool_text(before)
    socket_before = before.extensions["network_stream"]

    monkeypatch.setattr(registry, "call", hold)
    running = asyncio.create_task(keepalive_client.post("/kb/mcp", headers=headers, json=payload))
    try:
        await asyncio.wait_for(result_ready.wait(), timeout=3)
        assert (await kb_client.delete(f"{GRANTS}/{grant['id']}")).status_code == 204
    finally:
        deliver.set()
        response = await asyncio.wait_for(running, timeout=3)
    assert response.status_code == 401
    assert "Энтропия" not in response.text and "skaz://source/" not in response.text
    assert response.extensions["network_stream"] is socket_before
    after = await keepalive_client.post("/kb/mcp", headers=headers, json=payload)
    assert after.status_code == 401 and after.extensions["network_stream"] is socket_before


def optional_action_read(seeded: Seeded) -> str:
    args = json.dumps({"material_id": seeded.lecture_id, "seg": 1})
    return (f'r = call("skaz_get_fragment", {args})\n'
            'if False:\n    effect = call("skaz_mcp_call", {})\nreturn r["source_url"]')


@pytest.mark.parametrize("allow_sse", [False, True])
async def test_internal_read_program_uses_json_when_it_cannot_wait_for_approval(
    kb_app: FastAPI, external: httpx.AsyncClient, seeded: Seeded, allow_sse: bool,
) -> None:
    server: McpServer = kb_app.state.runtime.kb_mcp
    rights = frozenset({"skaz_get_fragment", "skaz_run_program", "skaz_mcp_call"})
    token = server.issue_mcp_token(McpRunScope("read-negotiation", rights))
    headers = legacy_headers(token)
    if allow_sse:
        # A tool name mentioned as data does not turn a read-only program into a waiting call.
        args = json.dumps({"material_id": seeded.lecture_id, "seg": 1})
        source = f'tag = "skaz_mcp_call"\nreturn call("skaz_get_fragment", {args})["source_url"]'
    else:
        headers["Accept"] = "application/json, text/event-stream;q=0"
        source = optional_action_read(seeded)
    response = await external.post("/kb/mcp", headers=headers, json=rpc("tools/call", {
        "name": "skaz_run_program", "arguments": {"program_id": "negotiate", "source": source},
    }))
    assert response.headers["content-type"] == "application/json"
    assert f"/{seeded.lecture_id}/1" in tool_text(response)


async def test_revoked_internal_stream_never_delivers_a_protected_read(
    kb_app: FastAPI, keepalive_client: httpx.AsyncClient, seeded: Seeded, monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry = kb_app.state.runtime.kb_tools
    original = registry.call
    result_ready, deliver = asyncio.Event(), asyncio.Event()

    async def hold(name: str, *args: Any, **kwargs: Any) -> Any:
        value = await original(name, *args, **kwargs)
        if name == "skaz_get_fragment":
            assert value.is_error is False
            result_ready.set()
            await deliver.wait()
        return value

    monkeypatch.setattr(mcp_router, "KEEPALIVE_S", 0.02)
    monkeypatch.setattr(registry, "call", hold)
    server: McpServer = kb_app.state.runtime.kb_mcp
    rights = frozenset({"skaz_get_fragment", "skaz_run_program", "skaz_mcp_call"})
    token = server.issue_mcp_token(McpRunScope("stream-revoke", rights))
    payload = rpc("tools/call", {"name": "skaz_run_program", "arguments": {
        "program_id": "stream-revoke", "source": optional_action_read(seeded),
    }}, "open-stream")
    async with keepalive_client.stream(
        "POST", "/kb/mcp", headers=legacy_headers(token), json=payload,
    ) as reply:
        try:
            assert reply.status_code == 200 and reply.headers["content-type"].startswith("text/event-stream")
            lines = reply.aiter_lines()
            assert (await asyncio.wait_for(anext(lines), 3)).startswith(":")
            await asyncio.wait_for(result_ready.wait(), 3)
            server.revoke_run("stream-revoke")
        finally:
            deliver.set()
        frames = [line async for line in lines if line.startswith("data: ")]
        assert len(frames) == 1 and "skaz://source/" not in frames[0] and "Энтропия" not in frames[0]
        message = json.loads(frames[0].removeprefix("data: "))
        assert message["jsonrpc"] == "2.0" and message["id"] == "open-stream"
        assert "revoked" in message["error"]["message"] and "result" not in message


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
