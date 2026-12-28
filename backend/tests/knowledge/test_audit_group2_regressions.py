"""Regression tests for Group 2 audit fixes (agent tools, MCP, ACP, permissions, study, BB)."""
from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from typing import Any

import httpx
import pytest
from fastapi import FastAPI

from skaz.knowledge.agents.acp_client import AcpConnection
from skaz.knowledge.api.schemas_chats import KbSend
from skaz.knowledge.chats.blocks import ChatWebResults
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.bb_compose import _checked_input, _Report
from skaz.knowledge.mcp.bb_models import BbCompose
from skaz.knowledge.mcp.tokens import McpRunScope, McpTokens
from skaz.knowledge.memory.switch import memory_access
from skaz.knowledge.permissions.store import RunRef
from skaz.knowledge.permissions.waits import RunWaits
from skaz.knowledge.permissions.web_search import WebSearchBroker, WebSearchStore
from skaz.knowledge.permissions.web_tool import web_search_tool
from skaz.knowledge.study.tools import ReadArgs, StudyTools

from .test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401


def test_tokens_reset_and_extend_run() -> None:
    now = 100.0
    tokens = McpTokens(ttl_s=60.0, max_calls=2, clock=lambda: now)
    token = tokens.issue(McpRunScope("run-1", frozenset({"skaz_search"})))
    assert tokens.count_call(token) is True
    assert tokens.count_call(token) is True
    assert tokens.count_call(token) is False

    # Resetting the run's call counter opens a fresh per-turn call budget.
    tokens.reset_run_calls("run-1")
    assert tokens.count_call(token) is True

    # Extending the run prevents expiry past the original deadline.
    now = 150.0
    tokens.extend_run("run-1", ttl_s=60.0)
    now = 190.0
    assert tokens.resolve(token) is not None


async def test_bb_multiturn_resets_calls_extends_ttl_and_forget_cancels_waits(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    folder = runtime.kb.create_folder("Topic")
    mat = runtime.kb.create_material(
        folder.id, "Doc", "text", [FragmentInput(text="First line.")], status="ready",
    )
    fields = _tuple("chat-bb-turn", "thread-bb-turn")
    await _binding(client, fields, {"kind": "all"})

    first = (await _control(client, "activate", {
        **fields, "request_id": "req-1", "dispatch_message_id": "msg-1",
    })).json()
    aid = first["activation_id"]
    grant = first["grant"]
    runtime.kb_bb_mcp._tokens.reset_run_calls(aid)
    for _ in range(runtime.kb_bb_mcp._tokens._max_calls):
        assert runtime.kb_bb_mcp._tokens.count_call(grant) is True
    assert runtime.kb_bb_mcp._tokens.count_call(grant) is False

    # Dispatching a new turn resets the call budget and extends activation lifetime.
    with memory_access(runtime.kb) as access, runtime.kb.db.write() as conn:
        ok = runtime.kb_bb_mcp._dispatch(conn, aid, "msg-2", runtime.kb_bb_mcp._clock_ms() + 1000, 0, access)
        assert ok is True
    assert runtime.kb_bb_mcp._tokens.count_call(grant) is True

    again = (await _control(client, "activate", {
        **fields, "request_id": "req-1",
    })).json()
    assert again["expires_at_ms"] > first["expires_at_ms"]

    # Waiters tied to activation_id are cancelled when the activation is revoked/_forget runs.
    ref = RunRef(aid, fields["chat_id"], "msg-2", "codex")
    wait_task = asyncio.create_task(runtime.kb_permissions.request(
        ref, "delete", page_id=None, title="Delete", preview={},
    ))
    await asyncio.sleep(0.02)
    assert (await _control(client, "revoke", {**fields, "activation_id": aid})).status_code == 204
    verdict = await asyncio.wait_for(wait_task, timeout=2.0)
    assert verdict.status == "cancelled"
    assert mat


def test_run_ref_same_run_ignores_clarifications() -> None:
    base = RunRef("run-1", "chat-1", "msg-1", "codex", clarification_message_ids=())
    clarified = RunRef("run-1", "chat-1", "msg-1", "codex", clarification_message_ids=("c1",))
    other = RunRef("run-1", "chat-1", "msg-2", "codex")
    assert base.same_run(clarified) is True
    assert clarified.same_run(base) is True
    assert base.same_run(other) is False
    assert base.same_run(None) is False


async def test_question_answer_skips_set_result_if_cancelled_mid_disk_call(
    client: httpx.AsyncClient, kb_app: FastAPI, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    broker = runtime.kb_questions
    loop = asyncio.get_running_loop()
    future: asyncio.Future[Any] = loop.create_future()
    qid = "q-race-1"
    broker._futures[qid] = future
    with runtime.kb.db.write() as conn:
        conn.execute(
            "INSERT INTO chat_threads(id, title, title_auto, pinned, engine, model, effort, "
            "recording_material_id, folder_ids, unread, last_preview, created_at, updated_at) "
            "VALUES ('chat-q', 'Q', 0, 0, 'codex', NULL, NULL, NULL, '[]', 0, '', "
            "'2026-01-01', '2026-01-01')",
        )
        conn.execute(
            "INSERT INTO agent_questions(id, chat_id, message_id, run_id, engine, question, options, status, "
            "answer, created_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)",
            (qid, "chat-q", "msg-q", "run-q", "codex", "Which?", '[{"label":"A"}]', "2026-01-01T00:00:00Z"),
        )
    orig_update = broker.store.update_question

    def race_update(*args: Any, **kwargs: Any) -> Any:
        result = orig_update(*args, **kwargs)
        if not future.done():
            future.cancel()
        return result

    try:
        monkeypatch.setattr(broker.store, "update_question", race_update)
        record = await broker.answer(qid, option_index=0)
        assert record.status == "answered"
        assert future.cancelled()
    finally:
        broker._futures.pop(qid, None)


async def test_web_tool_marks_is_error_on_cancellation_and_blocks_filter(
    client: httpx.AsyncClient, kb_app: FastAPI,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    store = WebSearchStore(runtime.kb.db)
    broker = WebSearchBroker(store, RunWaits())
    ref = RunRef("run-web-cancel", "chat-wc", "msg-wc", "codex")

    @dataclass
    class _Runner:
        async def choose(self, _engine: str) -> str:
            return "codex"

        async def search(self, _searcher: str, _query: str) -> Any:
            await asyncio.sleep(10)
            return type("Outcome", (), {"links": (), "error": None})()

    # Allow in chat beforehand so approve succeeds immediately.
    with runtime.kb.db.write() as conn:
        conn.execute(
            "INSERT INTO chat_threads(id, title, title_auto, pinned, engine, model, effort, "
            "recording_material_id, folder_ids, unread, last_preview, created_at, updated_at) "
            "VALUES ('chat-wc', 'WC', 0, 0, 'codex', NULL, NULL, NULL, '[]', 0, '', "
            "'2026-01-01', '2026-01-01')",
        )
        conn.execute("INSERT INTO web_search_grants(chat_id, granted_at) VALUES ('chat-wc', '2026-01-01')")
    tool = web_search_tool(broker, lambda rid: ref if rid == ref.run_id else None, _Runner())  # type: ignore[arg-type]

    class _Ctx:
        run_id = ref.run_id

    class _Args:
        query = "quantum entropy"

    assert tool.run is not None
    task: asyncio.Task[Any] = asyncio.create_task(tool.run(_Ctx(), _Args()))  # type: ignore[arg-type]
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    with runtime.kb.db.read() as conn:
        row = conn.execute(
            "SELECT execution, status FROM web_search_requests WHERE chat_id = 'chat-wc' "
            "ORDER BY created_at DESC LIMIT 1",
        ).fetchone()
    assert row is not None and row["execution"] == "error"

    # Denied/pending links never pollute ChatWebResults citation resolution.
    with runtime.kb.db.write() as conn:
        conn.execute(
            "INSERT INTO web_search_requests(id, chat_id, message_id, run_id, engine, query, "
            "domains, status, auto, reason, links, created_at, decided_at, execution) "
            "VALUES ('ws-denied', 'chat-wc', 'm1', 'r1', 'codex', 'q', '{}', "
            "'denied', 0, 'no', ?, '2026-01-01', NULL, 'done')",
            (json.dumps([{"url": "https://denied.example/x", "title": "Denied"}]),),
        )
        conn.execute(
            "INSERT INTO web_search_requests(id, chat_id, message_id, run_id, engine, query, "
            "domains, status, auto, reason, links, created_at, decided_at, execution) "
            "VALUES ('ws-allowed', 'chat-wc', 'm2', 'r2', 'codex', 'q2', '{}', "
            "'allowed', 1, NULL, ?, '2026-01-01', '2026-01-01', 'done')",
            (json.dumps([{"url": "https://ok.example/y", "title": "Allowed"}]),),
        )
    results = ChatWebResults(runtime.kb, "chat-wc")
    assert results.get("https://denied.example/x") is None
    assert results.get("https://ok.example/y") is not None


async def test_acp_client_serializes_concurrent_sends_and_returns_error_on_handler_crash() -> None:
    reader = asyncio.StreamReader()
    writes: list[bytes] = []

    class _FakeWriter:
        def __init__(self) -> None:
            self._closing = False

        def is_closing(self) -> bool:
            return self._closing

        def write(self, data: bytes) -> None:
            writes.append(data)

        async def drain(self) -> None:
            await asyncio.sleep(0.01)

        def close(self) -> None:
            self._closing = True

    async def on_request(method: str, _params: Any) -> dict[str, Any]:
        if method == "explode":
            raise RuntimeError("boom")
        return {"ok": True}

    conn = AcpConnection(reader, _FakeWriter(), on_request=on_request)  # type: ignore[arg-type]
    try:
        await asyncio.gather(*(conn.notify("ping", {"n": i}) for i in range(6)))
        assert len(writes) == 6
        for raw in writes:
            parsed = json.loads(raw.decode("utf-8"))
            assert parsed["method"] == "ping"

        writes.clear()
        await conn._answer(42, "explode", {})
        assert len(writes) == 1
        err_reply = json.loads(writes[0].decode("utf-8"))
        assert err_reply["id"] == 42 and err_reply["error"]["code"] == -32603
    finally:
        reader.feed_eof()
        await conn.close()


async def test_study_tools_pagination_byte_cap_and_bb_scoped_study_block(
    client: httpx.AsyncClient, kb_app: FastAPI, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    kb = runtime.kb
    folder = kb.create_folder("Study Folder")
    mat = kb.create_material(
        folder.id, "Source", "text", [FragmentInput(text="Heavy quote source.")], status="ready",
    )
    mat_id = mat.manifest.id
    # Simulate a huge deck summary spanning many lines (> 24 KB total).
    big_summary = "\n".join(
        f"[c-{i} · new] Q{i}: {'word ' * 40} :: A{i}: answer {i}" for i in range(1, 220)
    )
    monkeypatch.setattr(runtime.kb_study, "agent_summary", lambda _pid: big_summary)
    tools = StudyTools(runtime.kb_study, lambda rid: RunRef("r1", "c1", "m1", "codex"))
    page1 = await tools._read(None, ReadArgs(page_id="pg-huge-deck", offset=0, limit=50))
    assert page1.get("has_more") is True and isinstance(page1.get("next_offset"), int)
    page2 = await tools._read(None, ReadArgs(page_id="pg-huge-deck", offset=page1["next_offset"], limit=500))
    assert len(json.dumps(page1, ensure_ascii=False).encode("utf-8")) < 32_768
    assert len(json.dumps(page2, ensure_ascii=False).encode("utf-8")) < 32_768

    # Double-escaped JSON with quotes/XML brackets stays safely below 24 KB inner cap / 32 KB total.
    heavy_items = [{"id": f"c-{i}", "text": 'Quote "<script>&" ' * 45} for i in range(30)]
    from skaz.knowledge.study.tools import _fit, _outer_bytes
    chosen = _fit(heavy_items, tag="unclear items", limit_bytes=22_000)
    assert len(chosen) < len(heavy_items)
    assert _outer_bytes("unclear items", chosen) <= 22_000

    # BB usable_study allows a chat's own study block even under a material SourceScope.
    with kb.db.write() as conn:
        conn.execute(
            "INSERT INTO chat_threads(id, title, title_auto, pinned, engine, model, effort, "
            "recording_material_id, folder_ids, unread, last_preview, created_at, updated_at) "
            "VALUES ('bb-study-chat', 'SC', 0, 0, 'codex', NULL, NULL, NULL, '[]', 0, '', "
            "'2026-01-01', '2026-01-01')",
        )
        conn.execute(
            "INSERT INTO study_blocks(id, chat_id, message_id, kind, title, engine, origin, "
            "payload, created_at, updated_at) "
            "VALUES ('blk-bb-1', 'bb-study-chat', 'msg-1', 'test', 'Quiz', 'codex', 'agent', "
            "?, '2026-01-01', '2026-01-01')",
            (json.dumps({"kind": "test", "title": "Quiz", "questions": [
                {"id": "q1", "type": "short", "question": "What?", "answers": ["Yes"], "src": []},
            ]}),),
        )
    from skaz.knowledge.chats.model import MessageInput, OpenContext
    from skaz.knowledge.chats.resolve import MaterialReader
    from skaz.knowledge.permissions.source_scope import SourceScope

    scope = SourceScope(only=frozenset({mat_id}), excluded=frozenset(), folders=frozenset({folder.id}))
    compose = BbCompose(
        chat_id="bb-study-chat", thread_id="thr-s", project_id="proj-s", host_id="host_s",
        provider_id="codex", request_id="req-s",
        input=KbSend(text="Explain"),
    )
    checked = _checked_input(
        MessageInput(text="Explain", context=OpenContext(study_id="blk-bb-1")),
        MaterialReader(kb, runtime.kb_ingest.text_layer),
        scope,
        runtime.kb_study,
        "bb-study-chat",
        compose,
        (),
        lookup=lambda _chat_id: None,
        report=_Report(),
    )
    assert checked.context.study_id == "blk-bb-1"


async def test_bb_sync_chat_updates_title_model_and_fork_inherits_model(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    fields = _tuple("chat-sync-1", "thread-sync-1")
    await _binding(client, fields, {"kind": "all"})

    res = await client.post(
        f"{CONTROL}/sync-chat",
        headers=MAIN,
        json={
            "chat_id": fields["chat_id"], "title": "Renamed Title",
            "configure": True, "model": "gpt-5", "effort": "high",
        },
    )
    assert res.status_code == 204
    runtime = kb_app.state.runtime
    with runtime.kb.db.read() as conn:
        row = conn.execute(
            "SELECT title, model, effort FROM chat_threads WHERE id = ?", (fields["chat_id"],),
        ).fetchone()
    assert tuple(row) == ("Renamed Title", "gpt-5", "high")

    parent = await _binding(client, fields, {"kind": "all"})
    fork_fields = {
        **_tuple("chat-sync-fork", "thread-sync-fork"),
        "parent_chat_id": fields["chat_id"],
        "expected_parent_scope_revision": parent["scope_revision"],
        "scope": {"kind": "all"},
    }
    forked = await _control(client, "bind", fork_fields)
    assert forked.status_code == 200
    with runtime.kb.db.read() as conn:
        frow = conn.execute(
            "SELECT model, effort FROM chat_threads WHERE id = ?", ("chat-sync-fork",),
        ).fetchone()
    assert tuple(frow) == ("gpt-5", "high")
