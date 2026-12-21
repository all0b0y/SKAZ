"""Persistent private BB tool permissions are local to one bound conversation."""
from __future__ import annotations

import asyncio
import json
import sqlite3
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.tools import ToolInputError
from skaz.knowledge.agents.web import WebLink
from skaz.knowledge.agents.web_runner import SearchOutcome, WebSearchRunner
from skaz.knowledge.permissions.web_citations import guard_read
from skaz.knowledge.permissions.web_search import WebSearchStore
from skaz.knowledge.store.schema import apply_schemas, bb_chat_bindings

from .test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401
from .test_bb_product_controls import _pending

MCP = "ext-123456abcdef"
OP = "docs.get:v1"
MCP_KEY = f"mcp:{MCP}:{OP}"


async def _request(
    http: httpx.AsyncClient, thread: dict[str, str], action: str, **kwargs: Any,
) -> httpx.Response:
    fields = dict(thread)
    chat = fields.pop("chat_id")
    return await _control(http, f"tool-grants/{chat}", {**fields, "action": action, **kwargs})


async def test_grant_and_clear_are_limited_to_the_bound_chat(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    first, other = _tuple(), _tuple("other", "second")
    empty = {"keys": [], "productCount": 0}
    for thread in (first, other):
        await _binding(client, thread, {"kind": "all"})
        assert (await _request(client, thread, "list")).json() == empty
        for key in ("web_search", "web_read", "calculate", "calculate"):
            result = await _request(client, thread, "grant", key=key)
            assert result.status_code == 200
        with kb_app.state.runtime.kb.db.write() as db:
            db.execute("INSERT INTO permission_grants VALUES (?, 'edit', 'now')", (thread["chat_id"],))
    expected = {"keys": ["calculate", "web_read", "web_search"], "productCount": 1}
    assert (await _request(client, first, "list")).json() == expected
    for _ in range(2):
        assert (await _request(client, first, "clear")).json() == empty
    assert (await _request(client, first, "list")).json() == empty
    assert (await _request(client, other, "list")).json() == expected


async def test_tool_grants_reject_unauthorized_or_ambiguous_input(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    thread = _tuple()
    await _binding(client, thread, {"kind": "all"})
    chat = thread["chat_id"]
    assert (await client.post(f"{CONTROL}/tool-grants/{chat}", json={})).status_code == 401
    assert (await client.get(f"{CONTROL}/tool-grants/{chat}", headers=MAIN)).status_code == 405
    for key in ("", "web", "calculate\n", "shell", "mcp:ext-123456ABCDEF:x", f"mcp:{MCP}:",
                f"mcp:{MCP}:read()", f"mcp:{MCP}:" + "a" * 257):
        assert (await _request(client, thread, "grant", key=key)).status_code == 422
    invalid: list[tuple[str, dict[str, Any]]] = [
        ("grant", {}), ("list", {"key": "calculate"}), ("clear", {"key": None}),
        ("grant", {"key": "web_read", "arguments": {}}), ("other", {}), ("list", {"chat_id": chat}),
    ]
    for action, kwargs in invalid:
        assert (await _request(client, thread, action, **kwargs)).status_code == 422
    assert (await _request(client, thread, "grant", key="calculate")).is_success
    for field in ("thread_id", "project_id", "provider_id", "host_id"):
        wrong = {**thread, field: "codex" if field == "provider_id" else "unrelated"}
        assert (await _request(client, wrong, "clear")).status_code == 409
    assert (await _control(client, "archive", thread)).is_success
    for action in ("list", "clear"):
        assert (await _request(client, thread, action)).status_code == 409
    assert (await _control(client, "restore", thread)).is_success
    assert (await _request(client, thread, "list")).json()["keys"] == ["calculate"]
    with kb_app.state.runtime.kb.db.write() as db:
        db.execute("UPDATE bb_chat_bindings SET library_id='different' WHERE chat_id=?", (chat,))
    assert (await _request(client, thread, "clear")).status_code == 409


async def test_web_grant_reflects_settings_revocation_and_never_overrides_off(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    thread = _tuple()
    await _binding(client, thread, {"kind": "all"})
    chat = thread["chat_id"]
    store = WebSearchStore(kb_app.state.runtime.kb.db)
    path = f"/kb/chats/{chat}/search-rules"

    async def settings(mode: str) -> None:
        result = await client.put(path, headers=MAIN, json={"web_mode": mode})
        assert result.status_code == 200, result.text
        assert result.json()["web_mode"] == mode

    async def keys(count: int = 0) -> list[str]:
        reply = (await _request(client, thread, "list")).json()
        assert reply["productCount"] == count
        return list(reply["keys"])

    assert (await _request(client, thread, "grant", key="web_search")).is_success
    assert store.granted_at(chat) is None
    assert (await client.get(path, headers=MAIN)).json()["web_mode"] == "ask"
    assert await keys() == ["web_search"]
    await settings("allow")
    assert await keys(1) == ["web_search"]
    await settings("ask")
    assert await keys() == []
    await settings("allow")
    assert await keys(1) == []
    assert (await _request(client, thread, "grant", key="web_search")).is_success
    assert await keys(1) == ["web_search"]
    revoked = await client.delete(f"/kb/chats/{chat}/web-search", headers=MAIN)
    assert revoked.status_code == 200 and not revoked.json()["allowed"]
    assert await keys() == []
    assert (await _request(client, thread, "grant", key="web_read")).is_success
    assert await keys() == ["web_read"] and store.granted_at(chat) is None
    await settings("off")
    assert await keys() == []
    for key in ("web_search", "web_read"):
        assert (await _request(client, thread, "grant", key=key)).status_code == 409
    await settings("ask")
    assert await keys() == []
    await settings("allow")
    assert (await _request(client, thread, "clear")).is_success
    assert store.granted_at(chat) is None
    assert (await client.get(path, headers=MAIN)).json()["web_mode"] == "ask"


async def test_native_search_still_waits_for_the_product_card(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    calls: list[str] = []
    page = "https://papers.example.org/logic"

    async def choose(*_: Any) -> str:
        return "codex"

    async def search(_runner: Any, _engine: str, query: str) -> SearchOutcome:
        calls.append(query)
        return SearchOutcome(links=(WebLink("Logic", page),))

    monkeypatch.setattr(WebSearchRunner, "choose", choose)
    monkeypatch.setattr(WebSearchRunner, "search", search)
    from .test_bb_turn_receipts import _compose, _dispatch, _start

    thread, grant, product = await _start(client)
    token = grant["grant"]
    query = "logical proof"
    assert (await _compose(client, thread, "web-turn", query)).is_success
    assert (await _dispatch(client, thread, grant, "web-turn")).is_success
    for decision in ("allow_chat", "deny"):
        native = await _request(client, thread, "grant", key="web_search")
        assert native.json() == {"keys": ["web_search"], "productCount": 0}
        call = asyncio.create_task(_mcp(client, token, thread["thread_id"], "tools/call", {
            "name": "skaz_web_search", "arguments": {"query": query},
        }))
        try:
            card = await _pending(client, product, "web_search")
            assert card["webSearch"]["query"] == query
            assert not calls
            reply = await client.post(f"{product}/{card['id']}/decide", headers=MAIN,
                                      json={"decision": decision})
            assert reply.status_code == 204
            assert (await asyncio.wait_for(call, 4)).status_code == 200
        finally:
            call.cancel()
            await asyncio.gather(call, return_exceptions=True)
        assert calls == ([query] if decision == "allow_chat" else [])
        calls.clear()
        state = (await _request(client, thread, "list")).json()
        assert state == {"keys": ["web_search"], "productCount": int(decision == "allow_chat")}
        assert (await _request(client, thread, "clear")).json() == {"keys": [], "productCount": 0}
    # Clearing future automatic approvals never substitutes a new search or a new URL.
    # A previous successful result remains a permitted source unless Web is explicitly off.
    runtime = kb_app.state.runtime
    store, rules = runtime.kb_web.store, runtime.kb_search_rules
    chat = thread["chat_id"]
    prior = store.approved_result(chat, page)
    assert prior is not None
    guard_read(store, rules, chat, prior.id, page, page)
    with pytest.raises(ToolInputError):
        guard_read(store, rules, chat, prior.id, page + "/different", page + "/different")
    result = await client.put(f"/kb/chats/{chat}/search-rules", headers=MAIN, json={"web_mode": "off"})
    assert result.status_code == 200
    with pytest.raises(ToolInputError):
        guard_read(store, rules, chat, prior.id, page, page)


def _install(db: Any, ident: str = MCP, *, name: str = "Notes", operations: tuple[str, ...] = (OP,)) -> None:
    metadata = {"kind": "mcp", "name": name, "recipient": f"https://{ident}.example.test/catalog",
                "tools": [{"name": op, "inputSchema": {"type": "object"}} for op in operations]}
    with db.write() as conn:
        conn.execute("INSERT INTO external_tools(id,kind,url,details) VALUES (?,'mcp',?,?)",
                     (ident, metadata["recipient"], json.dumps(metadata)))


async def test_mcp_requires_unique_live_recipient_and_exact_operation(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    db = runtime.kb.db
    thread = _tuple()
    await _binding(client, thread, {"kind": "all"})
    grant = {"keys": [MCP_KEY], "productCount": 0}
    empty = {"keys": [], "productCount": 0}

    async def approve() -> httpx.Response:
        return await _request(client, thread, "grant", key=MCP_KEY)

    assert (await approve()).status_code == 409
    _install(db, operations=(OP, OP))
    assert (await approve()).status_code == 409
    runtime.kb_extensions.remove(MCP)
    _install(db)
    assert (await _request(client, thread, "grant", key=f"mcp:{MCP}:other")).status_code == 409
    assert (await approve()).json() == grant
    with db.read() as conn:
        assert "example.test" not in repr(tuple(conn.execute("SELECT * FROM bb_chat_tool_grants").fetchone()))
    runtime.kb_extensions.change_connection(MCP, revoke=True)
    assert (await _request(client, thread, "list")).json() == empty
    assert (await approve()).json() == grant
    runtime.kb_extensions.toggle(MCP, False)
    assert (await approve()).status_code == 409
    runtime.kb_extensions.toggle(MCP, True)
    assert (await _request(client, thread, "list")).json() == empty
    assert (await approve()).json() == grant
    other = "ext-bbbbbbbbbbbb"
    _install(db, other, name="NOTES")
    assert (await _request(client, thread, "list")).json() == empty
    assert (await approve()).status_code == 409
    runtime.kb_extensions.remove(other)
    assert (await approve()).json() == grant
    runtime.kb_extensions.remove(MCP)
    _install(db)
    assert (await _request(client, thread, "list")).json() == empty
    assert (await approve()).json() == grant
    with db.write() as conn:
        conn.execute("UPDATE external_tools SET details=json_set(details,'$.tools[0].description','Changed')")
    assert (await _request(client, thread, "list")).json() == empty


async def test_product_count_and_clear_respect_connection_and_chat(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    _install(runtime.kb.db)
    first, second = _tuple(), _tuple("other", "thread-two")
    for thread in (first, second):
        await _binding(client, thread, {"kind": "all"})
        with runtime.kb.db.write() as conn:
            conn.execute("INSERT INTO permission_grants VALUES (?, 'edit', 'now')", (thread["chat_id"],))
            conn.execute("INSERT INTO mcp_action_grants VALUES (?, ?, 'action-key')",
                         (thread["chat_id"], MCP))
        reply = await _request(client, thread, "grant", key=MCP_KEY)
        assert reply.json() == {"keys": [MCP_KEY], "productCount": 2}
    assert (await _request(client, first, "clear")).json() == {"keys": [], "productCount": 0}
    assert (await _request(client, second, "list")).json() == {"keys": [MCP_KEY], "productCount": 2}
    runtime.kb_extensions.change_connection(MCP, revoke=True)
    assert (await _request(client, second, "list")).json() == {"keys": [], "productCount": 1}


async def test_provider_continuation_starts_without_tool_grants(
    client: httpx.AsyncClient,  # noqa: F811
) -> None:
    source = _tuple()
    binding = await _binding(client, source, {"kind": "all"})
    for key in ("web_search", "calculate", "web_read"):
        assert (await _request(client, source, "grant", key=key)).is_success
    target = {**_tuple("next", "second-thread"), "provider_id": "codex"}
    result = await _control(client, "bind", {
        **target, "scope": {"kind": "all"}, "parent_chat_id": source["chat_id"],
        "expected_parent_scope_revision": binding["scope_revision"], "continuation": True,
    })
    assert result.status_code == 200
    assert (await _request(client, source, "list")).status_code == 409
    assert (await _request(client, target, "list")).json() == {"keys": [], "productCount": 0}


def test_upgrade_from_v5_preserves_preexisting_bindings_and_grants(tmp_path: Path) -> None:
    path = tmp_path / "grants.sqlite3"
    db = sqlite3.connect(path)
    try:
        db.executescript("""
            CREATE TABLE schema_versions(name TEXT PRIMARY KEY, version INTEGER);
            INSERT INTO schema_versions VALUES ('bb_chat_bindings', 5);
            CREATE TABLE bb_chat_bindings(chat_id TEXT PRIMARY KEY);
            CREATE TABLE external_tools(id TEXT PRIMARY KEY);
            INSERT INTO bb_chat_bindings VALUES ('saved');
        """)
        apply_schemas(db, (bb_chat_bindings,))
        assert not db.execute("SELECT * FROM bb_chat_tool_grants").fetchall()
        db.execute("INSERT INTO bb_chat_tool_grants(chat_id,tool_key) VALUES ('saved','calculate')")
        db.commit()
    finally:
        db.close()
    db = sqlite3.connect(path)
    try:
        db.execute("PRAGMA foreign_keys=ON")
        apply_schemas(db, (bb_chat_bindings,))
        assert db.execute("SELECT chat_id,tool_key FROM bb_chat_tool_grants").fetchall() == [
            ("saved", "calculate")]
        db.execute("DELETE FROM bb_chat_bindings WHERE chat_id='saved'")
        assert not db.execute("SELECT * FROM bb_chat_tool_grants").fetchall()
    finally:
        db.close()
