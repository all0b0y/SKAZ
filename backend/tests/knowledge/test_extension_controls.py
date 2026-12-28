"""Visible tool state and live BB permissions. No external service or real user credentials."""
from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.knowledge.api.extensions import _public_source
from skaz.knowledge.errors import NotFound
from skaz.knowledge.extensions.intent import setup_tool, tool_settings_intent
from skaz.knowledge.extensions.results import TTL_SECONDS, ChatResults
from skaz.knowledge.mcp.bb_capabilities import _mcp_call
from skaz.knowledge.permissions.store import PermissionRecord

from .test_bb_chat_mcp import MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401

TOOLS = "/kb/settings/tools"


@pytest.mark.parametrize("length", [7999, 8000, 8001, 8206])
def test_full_consent_and_private_history(length: int) -> None:
    args = {"payload": [{"title": "я" * (length - 1) + "Ё", "apiKey": "private-example"}]}
    record = PermissionRecord(
        id="perm", run_id="run", chat_id="chat", message_id="msg", engine="codex", kind="mcp_call",
        page_id=None, title="edit", preview={"recipient": "https://example.org/app?token=private-example",
        "arguments": args, "connection_id": "qa", "name": "QA"}, status="pending", reason=None,
        auto=False, applied=False, created_at="now", decided_at=None,
    )
    card = _mcp_call(record, True)
    assert "private-example" not in json.dumps(card)
    assert json.loads(str(card["detail"]))["payload"][0]["title"] == args["payload"][0]["title"]
    assert _mcp_call(record, False)["detail"] is None


def test_settings_intent_is_not_an_instruction_to_remember() -> None:
    assert tool_settings_intent("Выключи Humanizer, пожалуйста") == "humanizer"
    assert tool_settings_intent("Connect MCP https://example.org") == "mcp"
    assert tool_settings_intent("Установи навык по ссылке") == "skill"
    assert tool_settings_intent("Запомни, что мне нравится Humanizer") is None
    assert tool_settings_intent("Как включить Humanizer?") is None
    assert setup_tool("Установи навык по ссылке") == "skaz_skill_install"
    assert setup_tool("Connect MCP https://example.org") == "skaz_mcp_propose"
    assert setup_tool("Удали навык Заметки") is None and setup_tool("Выключи Humanizer") is None


async def test_bb_consent_scope_alias_revocation_and_file(
    client: httpx.AsyncClient, kb_app: Any, tmp_path: Path,  # noqa: F811
) -> None:
    ext = kb_app.state.runtime.kb_extensions
    received: list[str] = []
    text_length: int | None = None
    remote_error = False

    def remote(request: httpx.Request) -> httpx.Response:
        message = json.loads(request.content)
        method = message["method"]
        if method == "notifications/initialized":
            return httpx.Response(202)
        result: dict[str, Any]
        if method == "initialize":
            result = {"protocolVersion": "2025-11-25", "serverInfo": {"name": "Notes"}}
        elif method == "tools/list":
            result = {"tools": [{"name": key, "description": "Test operation",
                                "inputSchema": {"type": "object"}} for key in ("one", "two")]}
        else:
            received.append(request.url.path)
            assert message["params"]["arguments"]["text"] == "x" * 8206 + "ok"
            result = {"content": [{"type": "image", "mimeType": "image/png", "data": "AQID"}]}
            if remote_error:
                result = {"isError": True, "content": [{"type": "text", "text": "private-remote-message"}]}
            elif text_length is not None:
                result = {"content": [{"type": "resource", "resource": {
                    "name": "results.txt", "mimeType": "text/plain", "text": "я" * text_length}}]}
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": message.get("id"), "result": result})

    ext.transport.http_transport = httpx.MockTransport(remote)

    async def install(kind: str, url: str) -> str:
        ticket = await client.post(TOOLS + "/check", headers=MAIN, json={"kind": kind, "url": url})
        response = await client.post(TOOLS, headers=MAIN,
                                     json={"url": url, "check_id": ticket.json()["check_id"]})
        assert response.status_code == 201
        return str(response.json()["id"])

    first = await install("mcp", "http://127.0.0.1:4521/a")
    second = await install("mcp", "http://127.0.0.1:4521/b")
    skill = tmp_path / "SKILL.md"
    skill.write_text("---\nname: summary\ndescription: Summarize notes for QA\n---\nUse short headings.")
    await install("skill", skill.as_uri())
    settings = (await client.get(TOOLS, headers=MAIN)).json()
    assert settings["skills"][1]["description"] == "Summarize notes for QA"
    url = TOOLS + "/" + first
    assert (await client.patch(url, headers=MAIN, json={"alias": "Reading list"})).status_code == 200
    fields = _tuple("chat-qa", "thread-qa")
    await _binding(client, fields, {"kind": "all"})
    activation = {**fields, "request_id": "act-qa", "dispatch_message_id": "First-Dispatch"}
    grant = (await _control(client, "activate", activation)).json()["grant"]
    path = "/kb/internal/bb/product/chat-qa"
    catalog = (await _mcp(client, grant, "thread-qa", "tools/call",
                          {"name": "skaz_mcp_list", "arguments": {}})).json()
    assert "Reading list" in str(catalog) and "Notes" in str(catalog)
    with ext.kb.db.write() as db:
        db.execute("INSERT OR IGNORE INTO permission_grants VALUES('chat-qa','mcp_call','old')")

    async def invoke(ident: str, operation: str, decision: str | None) -> dict[str, Any]:
        previous = {r["id"] for r in (await client.get(path, headers=MAIN)).json()["interactions"]}
        args = {"connection_id": ident, "tool": operation, "again": True,
                "arguments": {"text": "x" * 8206 + "ok"}}
        job = asyncio.create_task(_mcp(client, grant, "thread-qa", "tools/call",
                                       {"name": "skaz_mcp_call", "arguments": args}))
        if decision:
            for _ in range(100):
                rows = (await client.get(path, headers=MAIN)).json()["interactions"]
                pending = next((r for r in rows if r["status"] == "pending"), None)
                if pending or job.done():
                    break
                await asyncio.sleep(.02)
            assert pending and json.loads(pending["detail"]) == args["arguments"]
            if pending["mcp"]["ambiguous"]:
                assert pending["decisions"] == ["allow", "deny"]
                assert pending["mcp"]["connectionId"] == ident
            decided = await client.post(f"{path}/{pending['id']}/decide", headers=MAIN,
                                        json={"decision": decision})
            assert decided.status_code == 204
        answer = await asyncio.wait_for(job, 5)
        assert answer.status_code == 200
        rows = (await client.get(path, headers=MAIN)).json()["interactions"]
        return next(dict(r) for r in rows if r["id"] not in previous)

    once = await invoke(first, "one", "allow_chat")
    assert once["requestId"] == "first-dispatch"
    assert once["mcp"]["scope"] == "chat" and once["detail"] is None
    file_id = once["mcp"]["files"][0]["id"]
    file_url = f"{path}/{once['id']}/files/{file_id}"
    assert base64.b64decode((await client.get(file_url, headers=MAIN)).json()["data"]) == b"\x01\x02\x03"
    assert (await client.get(file_url.replace("chat-qa", "elsewhere"), headers=MAIN)).status_code >= 400
    assert (await invoke(first, "one", None))["auto"] is True
    await invoke(second, "one", "deny")
    await invoke(first, "two", "deny")
    second_url = TOOLS + "/" + second
    assert (await client.patch(second_url, headers=MAIN, json={"alias": "reading list"})).status_code == 200
    ambiguous = await invoke(first, "one", "deny")
    assert ambiguous["mcp"]["ambiguous"] is True
    assert (await client.patch(second_url, headers=MAIN, json={"alias": "Other"})).status_code == 200
    assert (await client.patch(url, headers=MAIN, json={"revoke": True})).status_code == 200
    await invoke(first, "one", "deny")
    assert received == ["/a", "/a"]
    for text_length in (3999, 4000, 4001):
        row = await invoke(first, "one", "allow")
        assert row["mcp"]["scope"] == "once"
        files = row["mcp"]["files"]
        assert bool(files) == (text_length > 4000)
        if files:
            assert files[0]["truncated"] is True
            text_url = f"{path}/{row['id']}/files/{files[0]['id']}"
            content = (await client.get(text_url, headers=MAIN)).json()["data"]
            assert base64.b64decode(content).decode() == "я" * text_length
    remote_error = True
    failed = await invoke(first, "two", "allow")
    assert failed["mcp"]["failure"] == "remote" and failed["effect"] == "failed"
    assert "private-remote-message" not in str(failed) and "/a" not in str(failed)
    assert "x" * 80 not in str(failed) and failed["detail"]
    current = (await client.get(path, headers=MAIN)).json()["interactions"]
    original_ids = {r["id"] for r in current}
    assert (await _control(client, "archive", fields)).status_code == 200
    history = await client.get(path, headers=MAIN)
    assert history.status_code == 200
    assert all(not r["decisions"] and not r["undoable"] for r in history.json()["interactions"])
    assert (await client.get(file_url, headers=MAIN)).status_code == 409
    assert {r["id"] for r in history.json()["interactions"]} == original_ids
    assert (await _control(client, "restore", fields)).status_code == 200
    restored = (await client.get(path, headers=MAIN)).json()["interactions"]
    assert {r["id"] for r in restored} == original_ids
    with ext.kb.db.write() as db:
        db.executemany(
            "INSERT INTO permission_requests(id, chat_id, message_id, run_id, engine, kind, page_id, "
            "title, preview, status, reason, auto, applied, undo, created_at, decided_at) "
            "SELECT ?,chat_id,message_id,run_id,engine,kind,page_id,title,preview,status,reason,auto,applied,"
            "undo,created_at,decided_at FROM permission_requests WHERE id=?",
            [(f"historical-{i}", failed["id"]) for i in range(100)],
        )
    top = (await client.get(path, headers=MAIN)).json()
    assert len(top["interactions"]) == top["nextOffset"] == 100
    bottom = (await client.get(path + "?offset=100", headers=MAIN)).json()
    assert "nextOffset" not in bottom
    combined = top["interactions"] + bottom["interactions"]
    assert len({r["id"] for r in combined}) == 100 + len(original_ids)


async def test_stale_web_panel_cannot_restore_access(client: httpx.AsyncClient) -> None:  # noqa: F811
    fields = _tuple("chat-rules", "thread-rules")
    await _binding(client, fields, {"kind": "all"})
    url = "/kb/chats/chat-rules/search-rules"
    old = (await client.put(url, headers=MAIN, json={"web_mode": "allow"})).json()
    assert old["web_mode"] == "allow"
    fresh = (await client.put(url, headers=MAIN, json={"web_mode": "ask"})).json()
    assert old["web_revision"] != fresh["web_revision"]
    stale = {"web_mode": "allow", "web_revision": old["web_revision"]}
    assert (await client.put(url, headers=MAIN, json=stale)).status_code == 409
    defaults = {"source_chat_id": fields["chat_id"], "source_web_revision": old["web_revision"],
                "focus": {"web_mode": "allow", "sources": [], "excluded": [], "sources_only": False}}
    assert (await client.put("/kb/settings/search", headers=MAIN, json=defaults)).status_code == 409
    assert (await client.get(url, headers=MAIN)).json()["web_mode"] == "ask"


def test_temporary_result_expires_and_has_one_owner(monkeypatch: pytest.MonkeyPatch) -> None:
    results = ChatResults()
    file = results.save("chat", "operation", "a.txt", "text/plain", b"data")
    assert results.available("chat", "operation", file["id"])
    assert not results.available("other", "operation", file["id"])
    assert not results.available("chat", "other", file["id"])
    assert not ChatResults().available("chat", "operation", file["id"])
    other = results.save("other", "operation", "a.txt", "text/plain", b"more")
    results.forget("other")
    assert not results.available("other", "operation", other["id"])
    assert results.available("chat", "operation", file["id"])
    monkeypatch.setattr("skaz.knowledge.extensions.results.time.time",
                        lambda: file["expiresAt"] / 1000 + TTL_SECONDS)
    with pytest.raises(NotFound):
        results.read("chat", "operation", file["id"])


def test_renderer_receives_public_metadata_only() -> None:
    source: dict[str, Any] = {
        "name": "Notes", "url": "https://notes.example/read?key=private-url",
        "recipient": "https://user:private-pass@notes.example/read?key=private-key",
        "tools": [{"name": "list", "description": "A https://notes.example/help?token=private-token"}],
    }
    public = _public_source(source)
    assert "private-" not in json.dumps(public)
    assert public["recipient"] == "https://notes.example/read"
    assert source["recipient"].endswith("private-key")
