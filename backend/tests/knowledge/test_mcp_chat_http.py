"""BB authorization through production MCP transport to two independent loopback servers.

No model, credentials, or real user input. Every mutation observed here is a local counter.
"""
from __future__ import annotations

import asyncio
import base64
import json
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from .test_bb_chat_mcp import MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401

TOOLS = "/kb/settings/tools"
TITLE = "я" * 8205 + "Ё"
ORIGINAL = bytes(range(256))
Call = tuple[str, str, str]


@contextmanager
def loopback(calls: list[Call]) -> Iterator[str]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: object) -> None:
            pass

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if "id" not in body:
                self.send_response(202)
                self.end_headers()
                return
            result: dict[str, Any]
            if body["method"] == "initialize":
                result = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                          "serverInfo": {"name": "Local notes", "version": "1"}}
            elif body["method"] == "tools/list":
                result = {"tools": [
                    {"name": operation, "description": "Notes operation",
                     "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}},
                                     "required": ["title"], "additionalProperties": False}}
                    for operation in ("save", "publish")
                ]}
            else:
                assert body["method"] == "tools/call"
                args = body["params"]
                calls.append((self.path, args["name"], args["arguments"]["title"]))
                result = {"content": [{"type": "resource", "resource": {
                    "uri": "file:///result.bin", "mimeType": "application/octet-stream",
                    "blob": base64.b64encode(ORIGINAL).decode()}}]}
            response = json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": result}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


async def _install(client: httpx.AsyncClient, url: str, alias: str) -> str:  # noqa: F811
    checked = await client.post(TOOLS + "/check", headers=MAIN, json={"url": url, "kind": "mcp"})
    assert checked.status_code == 200
    added = await client.post(TOOLS, headers=MAIN, json={"url": url, "check_id": checked.json()["check_id"]})
    assert added.status_code == 201
    ident = str(added.json()["id"])
    changed = await client.patch(TOOLS + "/" + ident, headers=MAIN, json={"alias": alias})
    assert changed.status_code == 200
    return ident


async def test_live_loopback_bb_authorization(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    first: list[Call] = []
    second: list[Call] = []
    fields = _tuple("chat-http", "thread-http")
    other = _tuple("chat-other", "thread-other")
    await _binding(client, fields, {"kind": "all"})
    await _binding(client, other, {"kind": "all"})
    tokens = {}
    for session in (fields, other):
        response = await _control(client, "activate", {
            **session, "request_id": "test-" + session["chat_id"], "dispatch_message_id": "turn-one",
        })
        tokens[session["chat_id"]] = response.json()["grant"]
    root = "/kb/internal/bb/product/"

    async def invoke(
        ident: str, operation: str, decision: str | None, target: dict[str, str],
    ) -> dict[str, Any]:
        path = root + target["chat_id"]
        before = len(first), len(second)
        old = {r["id"] for r in (await client.get(path, headers=MAIN)).json()["interactions"]}
        message = {"name": "skaz_mcp_call", "arguments": {
            "connection_id": ident, "tool": operation, "arguments": {"title": TITLE}, "again": True,
        }}
        job = asyncio.create_task(
            _mcp(client, tokens[target["chat_id"]], target["thread_id"], "tools/call", message)
        )
        try:
            if decision:
                for _ in range(200):
                    rows = (await client.get(path, headers=MAIN)).json()["interactions"]
                    pending = next((r for r in rows if r["status"] == "pending"), None)
                    if pending or job.done():
                        break
                    await asyncio.sleep(.01)
                assert pending and pending["mcp"]["connectionId"] == ident
                assert json.loads(pending["detail"]) == {"title": TITLE}
                assert (len(first), len(second)) == before
                resolved = await client.post(f"{path}/{pending['id']}/decide",
                                             headers=MAIN, json={"decision": decision})
                assert resolved.status_code == 204
            response = await asyncio.wait_for(job, 5)
            assert response.status_code == 200
            rows = (await client.get(path, headers=MAIN)).json()["interactions"]
            row = next(dict(r) for r in rows if r["id"] not in old)
            assert row["requestId"] == "turn-one" and row["detail"] is None
            assert row["auto"] == (decision is None)
            assert (len(first) - before[0]) + (len(second) - before[1]) == int(decision != "deny")
            return row
        finally:
            if not job.done():
                job.cancel()
                await asyncio.gather(job, return_exceptions=True)

    with loopback(first) as a, loopback(second) as b:
        one = await _install(client, a + "/notes", "Main")
        other_path = await _install(client, a + "/archive", "Archive")
        two = await _install(client, b + "/notes", "Separate")
        allowed = await invoke(one, "save", "allow_chat", fields)
        assert first == [("/notes", "save", TITLE)] and not second
        assert allowed["mcp"]["scope"] == "chat" and allowed["effect"] == "applied"
        file = allowed["mcp"]["files"][0]
        route = f"{root}chat-http/{allowed['id']}/files/{file['id']}"
        info = await client.get(route + "?metadata=true", headers=MAIN)
        assert info.json() == {"name": "result.bin", "size": len(ORIGINAL)}
        saved = await client.get(route, headers=MAIN)
        assert saved.status_code == 200 and base64.b64decode(saved.json()["data"]) == ORIGINAL
        assert (await client.get(route.replace("chat-http", "chat-other"), headers=MAIN)).status_code == 404
        assert (await invoke(one, "save", None, fields))["mcp"]["scope"] == "auto"
        await invoke(one, "publish", "deny", fields)
        await invoke(other_path, "save", "deny", fields)
        await invoke(two, "save", "deny", fields)
        await invoke(one, "save", "deny", other)
        assert len(first) == 2 and not second
        assert (await invoke(two, "publish", "allow", fields))["mcp"]["scope"] == "once"
        await invoke(two, "publish", "deny", fields)
        assert second == [("/notes", "publish", TITLE)]
        revoke = await client.patch(TOOLS + "/" + one, headers=MAIN, json={"revoke": True})
        assert revoke.status_code == 200
        await invoke(one, "save", "deny", fields)
        assert first == [("/notes", "save", TITLE)] * 2 and len(second) == 1
        now = time.time()
        monkeypatch.setattr("skaz.knowledge.extensions.results.time",
                            SimpleNamespace(time=lambda: now + 901))
        assert (await client.get(route, headers=MAIN)).status_code == 404
        historical = (await client.get(root + "chat-http", headers=MAIN)).json()["interactions"]
        old = next(row for row in historical if row["id"] == allowed["id"])
        assert old["mcp"]["files"][0]["unavailable"] is True
