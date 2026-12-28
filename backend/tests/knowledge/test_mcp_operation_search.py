"""MCP discovery is a read of saved metadata. It does not authorize a call or contact the app."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from skaz.knowledge.agents.tools import DEFAULT_MAX_OUTPUT_BYTES, ToolInputError, render, size
from skaz.knowledge.extensions.service import Extensions
from skaz.knowledge.extensions.tools import Discover, _run_discover

from .test_bb_chat_mcp import MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401

EMPTY = {"type": "object", "properties": {}, "additionalProperties": False}
REQUIRED = {"type": "object", "properties": {"id": {"type": "integer"}}, "required": ["id"]}


def connection(ident: str, *, count: int = 4) -> dict[str, Any]:
    tools = [
        {"name": "orders", "description": "Заказы", "inputSchema": EMPTY},
        {"name": "getInvoice", "description": "Счёт по номеру", "inputSchema": REQUIRED},
        {"name": "export_pdf", "description": "Read file", "inputSchema": {
            "type": "object", "description": "x" * 512,
        }},
        {"name": "check-delivery", "description": "Проверить готовность посылки", "inputSchema": EMPTY},
    ]
    return {
        "id": ident, "name": "Post Office", "alias": ident, "active": True,
        "recipient": "https://post.test/public?token=never-show", "tools": tools[:count],
    }


async def discover(source: Any, **kwargs: Any) -> dict[str, Any]:
    return await _run_discover(source, Discover(**kwargs), lambda: pytest.fail("Unexpected network call"))


def assert_call_format(data: dict[str, Any]) -> None:
    hint = data["call_format"]
    assert hint.startswith("skaz_mcp_call(") and "inputSchema" in hint
    sample = json.loads(hint.removeprefix("skaz_mcp_call(").split(")", 1)[0])
    assert set(sample) == {"connection_id", "tool", "arguments"}
    assert "connection.id" in sample["connection_id"] and "connection_id" in sample["connection_id"]
    assert "name" in sample["tool"] and sample["arguments"] == {}
    assert size(json.dumps({"call_format": hint}, ensure_ascii=False)) < 220


async def test_preview_and_local_search_include_complete_schemas_and_look_past_the_preview() -> None:
    catalog = [connection("South"), connection("North")]
    source = SimpleNamespace(active_catalog=lambda: catalog)
    first = (await discover(source))["connections"][0]
    assert first["tool_count"] == 4 and first["alias"] == "South"
    assert first["tools"] == [
        {"name": "orders", "inputSchema": EMPTY}, {"name": "getInvoice", "inputSchema": REQUIRED},
        {"name": "export_pdf"},
    ]
    found = await discover(source, query="North готовность посылки")
    assert found["tools"][0] == {
        "name": "check-delivery", "connection_id": "North", "service": "Post Office", "alias": "North",
        "recipient": "https://post.test/public", "description": "Проверить готовность посылки",
        "inputSchema": EMPTY,
    }
    assert "never-show" not in str(found) and "never-show" not in str(first)
    for query in ("invoice", "GET_INVOICE", "счёт"):
        matches = await discover(source, query=query, connection_id="South")
        assert [(r["connection_id"], r["name"]) for r in matches["tools"]] == [("South", "getInvoice")]
        assert matches["tools"][0]["inputSchema"] == REQUIRED
    assert len((await discover(source, query="office"))["tools"]) == 8
    assert "inputSchema" not in (await discover(source, query="PDF"))["tools"][0]
    missing = await discover(source, query="missing")
    assert missing["status"] == "ok" and missing["tools"] == [] and missing["next_offset"] is None
    assert (await discover(source, query="orders", connection_id="other"))["tools"] == []
    catalog[0]["tools"][3]["description"] = "Awaiting collection"
    assert len((await discover(source, query="посылки"))["tools"]) == 1
    assert len((await discover(source, query="collection"))["tools"]) == 1


async def test_empty_catalog_and_discovery_only_clients() -> None:
    empty = SimpleNamespace(active_catalog=list)
    result = await discover(empty)
    assert result["status"] == "ok" and result["connections"] == [] and result["next_offset"] is None
    assert (await discover(empty, query="orders"))["tools"] == []
    old = SimpleNamespace(discover=lambda: [{"id": "conn", "name": "Service"}])
    assert (await discover(old))["connections"] == old.discover()
    assert (await discover(old, query="any"))["tools"] == []
    with pytest.raises(ToolInputError):
        await discover(old, query="orders", tool="orders", connection_id="conn")


async def test_browsing_does_not_disclose_sensitive_defaults_or_invent_empty_schemas() -> None:
    item = connection("Shop")
    item["tools"][0]["inputSchema"] = {
        "type": "object", "properties": {"value": {"type": "string", "default": "Bearer private-example"}},
    }
    del item["tools"][1]["inputSchema"]
    item["tools"][2]["inputSchema"] = {**EMPTY, "examples": [{"apiKey": "private-example"}]}
    source = SimpleNamespace(active_catalog=lambda: [item])
    preview = (await discover(source))["connections"][0]["tools"]
    search = (await discover(source, query="shop"))["tools"]
    assert len(preview) == 3 and len(search) == 4
    assert "private-example" not in str([preview, search])
    assert all("inputSchema" not in row for row in preview + search[:3])
    assert search[-1]["inputSchema"] == EMPTY


def saved(item: dict[str, Any]) -> SimpleNamespace:
    return SimpleNamespace(active_catalog=lambda: [item], refresh_mcp=AsyncMock(return_value=item),
                           active_mcp=lambda _: item)


async def test_safe_property_names_and_required_constraints_survive_all_discovery_paths() -> None:
    item = connection("Shop", count=2)
    safe = {
        "type": "object", "required": ["token", "apiKey", "default"],
        "dependentRequired": {"token": ["apiKey"]},
        "properties": {
            "apiKey": {"type": "string", "minLength": 2},
            "token": {"type": "string", "description": "Session identifier"},
            "default": {"type": "integer", "default": 1},
        },
        "additionalProperties": False,
    }
    item["tools"][0]["inputSchema"] = safe
    item["tools"][1].update({
        "description": "Read https://example.test/files?token=private-example",
        "inputSchema": {
            "type": "object", "required": ["apiKey"],
            "properties": {
                "apiKey": {"type": "string", "default": "private-example", "examples": ["private-example"]},
                "payload": {"anyOf": [
                    {"type": "integer"}, {"type": "string", "example": "Bearer private-example"},
                ]},
            },
            "examples": [{"access_token": "private-example"}], "$comment": "Bearer private-example",
        },
    })
    original = json.dumps(item)
    source = saved(item)
    overview = await discover(source)
    search = await discover(source, query="shop")
    listing = await discover(source, connection_id="Shop")
    selected = await discover(source, connection_id="Shop", tool="getInvoice")
    assert "private-example" not in str([overview, search, listing, selected])
    assert listing["tools"][1]["description"] == "Read https://example.test/files"
    assert overview["connections"][0]["tools"][0]["inputSchema"] == safe
    assert search["tools"][0]["inputSchema"] == listing["tools"][0]["inputSchema"] == safe
    assert json.loads(selected["schema_json"]) == listing["tools"][1]["inputSchema"] == {
        "type": "object", "required": ["apiKey"],
        "properties": {"apiKey": {"type": "string"}, "payload": {"anyOf": [
            {"type": "integer"}, {"type": "string"},
        ]}},
    }
    assert json.dumps(item) == original


@pytest.mark.parametrize("constraint", [
    {"const": "Bearer private-example"}, {"enum": [{"api_key": "private-example"}]},
    {"properties": {"token": {"type": "string", "enum": ["private-example"]}}},
    {"allOf": [{"$ref": "https://example.test/private?token=private-example"}]},
])
async def test_secret_constraints_are_refused_instead_of_rewriting_the_schema(
    constraint: dict[str, Any],
) -> None:
    item = connection("Shop", count=1)
    item["tools"][0]["inputSchema"] = {"type": "object", **constraint}
    source = saved(item)
    for rows in ((await discover(source))["connections"][0]["tools"],
                 (await discover(source, query="Shop"))["tools"],
                 (await discover(source, connection_id="Shop"))["tools"]):
        assert "inputSchema" not in rows[0] and "private-example" not in str(rows)
        assert "private" in rows[0]["schema_error"]
    with pytest.raises(ToolInputError, match="private") as error:
        await discover(source, connection_id="Shop", tool="orders")
    assert "private-example" not in str(error.value)


async def test_discovery_never_stalls_on_oversized_or_escaped_rows() -> None:
    item = connection("Shop", count=2)
    item["name"] = "\x00" * 6500
    schema = {"type": "object", "description": '\x00"\\🍃' * 1600}
    item["tools"][0].update({"description": "\x01" * 6400, "inputSchema": schema})
    source = saved(item)
    for kwargs in ({}, {"query": "orders"}, {"connection_id": "Shop"}):
        page = await discover(source, **kwargs)
        assert page.get("connections") or page.get("tools")
        assert size(render("skaz_mcp_list", page)) <= DEFAULT_MAX_OUTPUT_BYTES
        assert page["next_offset"] is None or page["next_offset"] > 0
    parts = []
    offset = 0
    while True:
        page = await discover(source, connection_id="Shop", tool="orders", offset=offset)
        assert size(render("skaz_mcp_list", page)) <= DEFAULT_MAX_OUTPUT_BYTES
        parts.append(page["schema_json"])
        if page["next_offset"] is None:
            break
        assert page["next_offset"] > offset
        offset = page["next_offset"]
    assert json.loads("".join(parts)) == schema
    item["tools"][0]["name"] = "z" * DEFAULT_MAX_OUTPUT_BYTES
    with pytest.raises(ToolInputError, match="too large"):
        await discover(source, connection_id="Shop")


async def test_previews_keep_the_original_page_and_ranked_pages_are_stable() -> None:
    catalog = [connection(f"alias_{n}") for n in range(220)]
    full = SimpleNamespace(active_catalog=lambda: catalog)
    plain = SimpleNamespace(discover=lambda: [Extensions.connection_summary(item) for item in catalog])
    offset = 0
    while True:
        page = await discover(full, offset=offset)
        assert_call_format(page)
        control = await discover(plain, offset=offset)
        assert page["next_offset"] == control["next_offset"]
        assert [{k: v for k, v in row.items() if k != "tools"} for row in page["connections"]] == (
            control["connections"]
        )
        assert size(render("skaz_mcp_list", page)) <= DEFAULT_MAX_OUTPUT_BYTES
        if page["next_offset"] is None:
            break
        assert page["next_offset"] > offset
        offset = page["next_offset"]
    found: list[str] = []
    while True:
        page = await discover(full, query="orders", offset=len(found))
        assert_call_format(page)
        assert size(render("skaz_mcp_list", page)) <= DEFAULT_MAX_OUTPUT_BYTES
        assert page["tools"] and len(page["tools"]) <= 12
        found.extend(row["connection_id"] for row in page["tools"])
        if page["next_offset"] is None:
            break
        assert page["next_offset"] == len(found) <= len(catalog)
    assert found == [item["id"] for item in catalog]


@pytest.mark.parametrize("provider", ["codex", "acp-opencode"])
async def test_bb_search_is_local_and_permissions_are_rechecked_if_metadata_changes(
    client: httpx.AsyncClient, kb_app: Any, provider: str,  # noqa: F811
) -> None:
    extensions = kb_app.state.runtime.kb_extensions
    requests: list[str] = []
    purpose = "Quarterly"

    def remote(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        method = body["method"]
        requests.append(method)
        if method == "notifications/initialized":
            return httpx.Response(202)
        result: dict[str, Any]
        if method == "initialize":
            result = {"protocolVersion": body["params"]["protocolVersion"], "serverInfo": {"name": "Post"}}
        else:
            assert method == "tools/list"
            result = {"tools": [{"name": "orders", "description": purpose, "inputSchema": EMPTY}]}
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": result})

    extensions.transport.http_transport = httpx.MockTransport(remote)
    settings = "/kb/settings/tools"
    ids: list[str] = []
    for alias in ("North", "South", "Disabled"):
        url = "http://127.0.0.1:4501/" + alias
        check = await client.post(settings + "/check", headers=MAIN, json={"kind": "mcp", "url": url})
        ticket = {"url": url, "check_id": check.json()["check_id"]}
        add = await client.post(settings, headers=MAIN, json=ticket)
        assert add.status_code == 201
        ids.append(add.json()["id"])
        changes = {"active": False} if alias == "Disabled" else {"alias": alias}
        patch = await client.patch(settings + "/" + ids[-1], headers=MAIN, json=changes)
        assert patch.status_code == 200
    requests.clear()
    fields = {**_tuple(), "provider_id": provider}
    await _binding(client, fields, {"kind": "all"})
    grant = (await _control(client, "activate", {**fields, "request_id": "discovery"})).json()["grant"]
    product = "/kb/internal/bb/product/" + fields["chat_id"]
    specs = (await _mcp(client, grant, fields["thread_id"], "tools/list")).json()["result"]["tools"]
    listing = next(spec for spec in specs if spec["name"] == "skaz_mcp_list")
    assert "query" in listing["inputSchema"]["properties"]
    assert "Quarterly" not in str(specs) and ids[0] not in str(specs)

    async def invoke(name: str, **kwargs: Any) -> str:
        result = await _mcp(client, grant, fields["thread_id"], "tools/call",
                            {"name": name, "arguments": kwargs})
        return str(result.json()["result"]["content"][0]["text"])

    async def discover_bb(**kwargs: Any) -> dict[str, Any]:
        text = await invoke("skaz_mcp_list", **kwargs)
        data = dict(json.loads(text.splitlines()[-2]))
        assert_call_format(data)
        return data

    preview = await discover_bb()
    assert [r["id"] for r in preview["connections"]] == ids[:2]
    found = (await discover_bb(query="South orders"))["tools"]
    assert [r["connection_id"] for r in found] == [ids[1], ids[0]]
    assert found[0]["inputSchema"] == EMPTY
    target = {"connection_id": found[0]["connection_id"], "tool": found[0]["name"]}
    wrong = await invoke("skaz_mcp_call", connection_id=ids[1], operation=target["tool"], input={})
    assert "tool" in wrong and "arguments" in wrong
    invalid = await invoke("skaz_mcp_call", **target, arguments={"order_id": "not-for-this-operation"})
    assert "skaz_mcp_list" in invalid and "{}" in invalid and "not-for-this-operation" not in invalid
    assert not (await client.get(product, headers=MAIN)).json()["interactions"]
    assert requests == []

    purpose = "Updated"
    job = asyncio.create_task(invoke("skaz_mcp_call", **target, arguments={}))
    try:
        async with asyncio.timeout(5):
            while not (rows := (await client.get(product, headers=MAIN)).json()["interactions"]):
                assert not job.done()
                await asyncio.sleep(.01)
            pending = rows[0]
            assert pending["status"] == "pending" and pending["mcp"]["connectionId"] == ids[1]
            assert requests == []
            reply = await client.post(f"{product}/{pending['id']}/decide",
                                      headers=MAIN, json={"decision": "allow"})
            assert reply.status_code == 204
            assert "The MCP tool changed." in await job
    finally:
        job.cancel()
        await asyncio.gather(job, return_exceptions=True)
    assert requests.count("tools/list") == 1 and "tools/call" not in requests
    assert json.loads((await discover_bb(**target))["schema_json"]) == EMPTY
    assert (await discover_bb(connection_id=ids[1]))["tools"][0]["name"] == "orders"
    requests.clear()
    current = (await discover_bb(query="Updated"))["tools"]
    assert [row["connection_id"] for row in current] == [ids[1]]
    assert (await discover_bb(query="Quarterly", connection_id=ids[1]))["tools"] == []
    assert requests == []
