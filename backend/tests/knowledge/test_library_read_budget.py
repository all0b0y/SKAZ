"""The user message owns the read budget, independently of connection and transport limits."""
from __future__ import annotations

import asyncio
import sqlite3
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.codex import _Run, _RunTools
from skaz.knowledge.agents.library_reads import LIBRARY_READS, MAX_LIBRARY_READS, READ_LIMIT_NOTE
from skaz.knowledge.agents.tools import (
    ListFoldersArgs,
    SkazTool,
    ToolContext,
    ToolRegistry,
)
from skaz.knowledge.mcp.bb_runtime import BbChatMcp
from skaz.knowledge.mcp.tokens import McpRunScope
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.store.schema import apply_schemas, bb_chat_bindings
from tests.conftest import TOKEN

LIST = "skaz_list_folders"
BLOCKS = "skaz_answer_blocks"
CONTROL = "/kb/internal/bb"


async def test_codex_dynamic_tools_share_a_budget_and_keep_final_answer_possible(
    ready: KnowledgeService,
) -> None:
    registry = ToolRegistry(ready)
    run = _Run("run")
    tools = _RunTools(run, registry, registry.names, "thread", "turn")

    async def call(i: int, name: str = LIST, **args: Any) -> str:
        reply = await tools.invoke({"threadId": "thread", "turnId": "turn", "callId": str(i),
                                    "tool": name, "arguments": args})
        return str(reply["contentItems"][0]["text"])

    # No read is required, and neither a control tool nor bad arguments consume a slot.
    assert "timeline" in await call(-2, BLOCKS, names=["timeline"])
    assert "Invalid arguments" in await call(-1, "skaz_search")
    # A malformed id fails before dispatch. Looking for a valid but absent id is a read.
    assert "Invalid arguments" in await call(-3, "skaz_get_fragment", material_id="absent", seg=1)
    assert "Invalid arguments" in await call(-4, "skaz_recent_speech", material_id="absent", minutes=5)
    assert "Invalid arguments" in await call(-5, "skaz_read_material", material_id="absent")
    assert "fragments" in await call(1, "skaz_search", query="nonsuch")
    assert "not found" in await call(2, "skaz_get_fragment", material_id="mat-absent", seg=1)
    assert "unavailable" in await call(2)  # replayed call id never reaches the registry
    assert "fragments" in await call(3, "skaz_grep", pattern="nonsuch")
    assert "not found" in await call(4, "skaz_neighbors", page_id="absent")
    assert "not found" in await call(5, "skaz_read_page", page_id="absent")
    assert "not found" in await call(6, "skaz_recent_speech", material_id="mat-absent", minutes=5)
    assert "not found" in await call(7, "skaz_read_material", material_id="mat-absent")
    assert "pages" in await call(8, "skaz_wiki_index")
    assert "materials" in await call(9, "skaz_list_materials")
    for i in range(10, 100):
        assert READ_LIMIT_NOTE not in await call(i)
    last = await call(100)
    assert READ_LIMIT_NOTE in last and '"folders"' in last and not run.tool_error
    assert '"library_reads_remaining":0' in last and len(last.splitlines()) == 4
    assert READ_LIMIT_NOTE in await call(101, "skaz_wiki_index") and run.tool_error
    assert READ_LIMIT_NOTE in await call(102) and run.tool_error
    assert "timeline" in await call(103, BLOCKS, names=["timeline"])
    assert not run.tool_error and not run.cancelled
    assert tools.end_turn("thread", "turn")
    assert "unavailable" in await call(104)


@pytest.mark.parametrize("bb", [False, True], ids=["mcp", "bb"])
async def test_http_reads_survive_reconnect_and_stop_at_100(kb_app: Any, bb: bool) -> None:
    runtime = kb_app.state.runtime
    assert runtime.kb.connect(None).state == "ready"
    fields = {"chat_id": "my-chat", "thread_id": "my-thread", "project_id": "project",
              "provider_id": "codex", "host_id": "local"}
    url = "/kb/mcp/bb/my-thread" if bb else "/kb/mcp"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=kb_app),
                                 base_url="http://127.0.0.1") as http:
        async def control(action: str, **extra: Any) -> httpx.Response:
            response = await http.post(f"{CONTROL}/{action}", json={**fields, **extra},
                                       headers={"Authorization": f"Bearer {TOKEN}"})
            assert response.is_success, response.status_code
            return response

        async def grant(run_id: str) -> tuple[str, str]:
            if bb:
                data = (await control("activate", request_id=run_id)).json()
                return data["grant"], data["activation_id"]
            scope = McpRunScope(run_id, frozenset({LIST, BLOCKS}))
            return runtime.kb_mcp.issue_mcp_token(scope), run_id

        async def call(token: str, i: int, tool: str = LIST, **args: Any) -> httpx.Response:
            return await http.post(url, json={"jsonrpc": "2.0", "id": i, "method": "tools/call",
                                              "params": {"name": tool, "arguments": args}},
                                   headers={"Authorization": f"Bearer {token}"})

        if bb:
            await control("bind", scope={"kind": "all"})
        token, run = await grant("first")
        if bb:
            credentials = (await control("activate", request_id="first")).json()
            headers = {"Authorization": f"Bearer {token}"}
            assert (await http.post(f"{url}/dispatch/question", headers=headers)).status_code == 401
            headers["X-SKAZ-Dispatch-Key"] = credentials["dispatch_key"]
            assert (await http.post(f"{url}/dispatch/question", headers=headers)).status_code == 204
        assert not (await call(token, 0, BLOCKS, names=["timeline"])).json()["result"]["isError"]
        assert (await call(token, -1, bad=True)).json()["result"]["isError"]
        assert '"folders"' in (await call(token, 1)).json()["result"]["content"][0]["text"]
        for i in range(2, 98):
            result = (await call(token, i)).json()["result"]
            assert not result["isError"] and READ_LIMIT_NOTE not in result["content"][0]["text"]
        if bb:
            runtime.kb_bb_mcp = BbChatMcp(runtime.kb, port=8766)
        replacement, same = await grant("first")
        assert same == run and replacement != token
        if bb:
            assert (await call(token, 98)).status_code == 401
        # Two live MCP bearers, or multiple simultaneous calls on a reissued BB bearer.
        replies = await asyncio.gather(*(call(replacement if bb or i % 2 else token, i)
                                         for i in range(98, 110)))
        results = [reply.json()["result"] for reply in replies]
        assert sum(not r["isError"] for r in results) == 3
        assert sum(READ_LIMIT_NOTE in r["content"][0]["text"] for r in results) == 10
        assert all(r["content"][0]["text"] == READ_LIMIT_NOTE for r in results if r["isError"])
        assert not (await call(replacement, 110, BLOCKS, names=["timeline"])).json()["result"]["isError"]
        if bb:
            new_credentials = (await control("activate", request_id="first")).json()
            headers = {"Authorization": f"Bearer {replacement}",
                       "X-SKAZ-Dispatch-Key": new_credentials["dispatch_key"]}
            # A second message can use the same grant. A replay of the old receipt restores
            # its original exhausted budget, including on the manual Send now path.
            assert (await http.post(f"{url}/dispatch/next", headers=headers)).status_code == 204
            assert not (await call(replacement, 111)).json()["result"]["isError"]
            await control("activate", request_id="first", dispatch_message_id="question")
            assert (await call(replacement, 112)).json()["result"]["isError"]
            await control("revoke", activation_id=run)
        else:
            runtime.kb_mcp.revoke_run(run)
        assert (await call(replacement, 111)).status_code == 401
        fresh, new_run = await grant("second")
        assert new_run != run
        assert not (await call(fresh, 1)).json()["result"]["isError"]
        if bb:
            await control("activate", request_id="second", dispatch_message_id="question")
            assert (await call(fresh, 2)).json()["result"]["isError"]


async def test_all_read_names_concurrent_cancellation_and_denied_scope(ready: KnowledgeService) -> None:
    assert MAX_LIBRARY_READS == 100
    names = sorted(LIBRARY_READS)
    invoked = 0
    entered = asyncio.Event()
    finish = asyncio.Event()

    async def read(_: ToolContext | None, args: ListFoldersArgs) -> dict[str, Any]:
        nonlocal invoked
        invoked += 1
        entered.set()
        await finish.wait()
        return {"result": "visible only to active callers"}

    async def refuse(*_: object) -> tuple[str, None]:
        return "denied", None

    tools = ToolRegistry(ready, [SkazTool(name, "", ListFoldersArgs, run=read) for name in names])
    tools.scope = refuse
    assert (await tools.call(LIST, {}, ToolContext("a"))).text == "denied"
    tools.scope = None
    first = asyncio.create_task(tools.call(LIST, {}, ToolContext("a")))
    await asyncio.wait_for(entered.wait(), 3)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    entered.clear()
    live = True
    other = asyncio.create_task(tools.call(LIST, {}, ToolContext("b"), active=lambda: live))
    await asyncio.wait_for(entered.wait(), 3)
    live = False
    finish.set()
    revoked = await other
    assert revoked.is_error and "visible" not in revoked.text
    outcomes = await asyncio.gather(*(tools.call(names[i % len(names)], {}, ToolContext("a"))
                                      for i in range(120)))
    assert sum(not result.is_error for result in outcomes) == 99
    assert invoked == 101  # one cancelled, one revoked and 99 completed
    assert (await tools.call(LIST, {}, ToolContext("a"))).text == READ_LIMIT_NOTE


def test_activation_read_budget_upgrades_existing_rows_once() -> None:
    db = sqlite3.connect(":memory:")
    try:
        db.executescript("""
            CREATE TABLE schema_versions(name TEXT PRIMARY KEY, version INTEGER);
            INSERT INTO schema_versions VALUES ('bb_chat_bindings', 1);
            CREATE TABLE bb_chat_activations (id TEXT PRIMARY KEY);
            INSERT INTO bb_chat_activations VALUES ('activation');
        """)
        apply_schemas(db, (bb_chat_bindings,))
        assert db.execute("SELECT read_message_id FROM bb_chat_activations").fetchone() == (None,)
        db.execute("UPDATE bb_chat_activations SET read_message_id = 'message'")
        db.execute("INSERT INTO bb_chat_read_counts VALUES ('chat', 'message', 41)")
        db.execute("UPDATE schema_versions SET version = 1")
        apply_schemas(db, (bb_chat_bindings,))
        assert db.execute("SELECT read_message_id FROM bb_chat_activations").fetchone() == ("message",)
        assert db.execute("SELECT reads FROM bb_chat_read_counts").fetchone() == (41,)
    finally:
        db.close()
