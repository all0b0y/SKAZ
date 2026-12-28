# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
import asyncio
import json
import sqlite3
import uuid
from contextlib import contextmanager
from threading import Event
from time import perf_counter

import pytest

from skaz.knowledge.agents.tools import ListFoldersArgs, SkazTool, ToolRegistry
from skaz.knowledge.permissions.store import PermissionRecord, QuestionOption
from tests.knowledge.chat_support import connect
from tests.knowledge.test_bb_chat_mcp import MAIN, _control, _mcp, client  # noqa: F401
from tests.knowledge.test_bb_product_controls import _activate, _pending
from tests.knowledge.test_bb_questions import _ask
from tests.knowledge.test_bb_study import AT_ONCE, _bound, _call, _send, _source_question, _tuple


def result_text(response):
    return response.json()["result"]["content"][0]["text"]


async def test_question_explains_blank_choices(client):
    fields, token, _ = await _activate(client, "blank")
    response = await _mcp(client, token, fields["thread_id"], "tools/call", {
        "name": "skaz_ask_user", "arguments": {
            "question": "Какую версию?", "options": [{"label": "   "}, {"label": "Одна"}],
        },
    })
    assert response.json()["result"]["isError"]
    assert "options.0.label" in result_text(response)
    fixed = asyncio.create_task(_ask(client, token, fields["thread_id"]))
    path = f"/kb/internal/bb/product/{fields['chat_id']}"
    try:
        await _pending(client, path, "question")
        duplicate = await asyncio.wait_for(_ask(client, token, fields["thread_id"]), 2)
        message = duplicate["content"][0]["text"]
        assert "previous question is still open" in message.lower(), message
    finally:
        fixed.cancel()
        await asyncio.gather(fixed, return_exceptions=True)


async def test_mcp_question_cancellation_follows_request_id(client, kb_app, monkeypatch):
    monkeypatch.setattr("skaz.knowledge.permissions.ask_tool.BB_WAIT_S", 5)
    fields, token, product = await _activate(client, "mcp-cancel")
    thread = fields["thread_id"]
    task = asyncio.create_task(_ask(client, token, thread))
    try:
        item = await _pending(client, product, "question")
        response = await client.post(
            f"/kb/mcp/bb/{thread}", headers={"Authorization": f"Bearer {token}"},
            json={"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 1}},
        )
        assert response.status_code == 202
        await asyncio.wait({task}, timeout=0.15)
        question = kb_app.state.runtime.kb_questions.store.question(item["id"])
        assert question.status == "cancelled" and task.done()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_late_question_answer_is_not_prepared_twice(client, monkeypatch):
    monkeypatch.setattr("skaz.knowledge.permissions.ask_tool.BB_WAIT_S", 0.05)
    fields, token, product = await _activate(client, "late-repeat")
    result = await _ask(client, token, fields["thread_id"])
    assert json.loads(result["content"][0]["text"])["status"] == "timed_out"
    card = await _pending(client, product, "question")
    path = f"{product}/{card['id']}/answer"
    replies = await asyncio.gather(*(client.post(path, headers=MAIN, json={"text": "Мой вариант"}) for _ in range(3)))
    sends = [reply.json() for reply in replies]
    assert all(one["kind"] == "message" and "Мой вариант" in one["text"] for one in sends), sends
    [same] = {one["request_id"] for one in sends}
    assert str(uuid.UUID(same)) == same
    other = (await client.post(path, headers=MAIN, json={"text": "Другой ответ"})).json()
    assert other["request_id"] != same, "другой ответ — другое сообщение"


async def test_study_test_retry_reuses_saved_item(kb_client, kb_app):
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-retry")
    await _send(kb_client, grant, fields, "req-retry", AT_ONCE)
    args = {"title": "Энтропия", "questions": [_source_question(library)]}
    first = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test", args)
    second = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test", args)
    assert first["page_id"] == second["page_id"]


async def test_study_deck_retry_reuses_saved_item(kb_client, kb_app):
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-deck")
    await _send(kb_client, grant, fields, "req-deck", "Сделай карточку из лекции про энтропию.")
    quote = "мера беспорядка системы"
    args = {"title": "Карточки по энтропии", "cards": [{
        "question": "Что такое энтропия?", "answer": quote,
        "citations": [{"material_id": library.lecture, "seg": 1, "quote": quote}],
    }]}
    first = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck", args)
    second = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck", args)
    assert first["page_id"] == second["page_id"]


async def test_finished_turn_rejects_library_reads(kb_client, kb_app):
    await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    receipt = "req-finished"
    grant = await _bound(kb_client, fields, "grant-finished")
    await _send(kb_client, grant, fields, receipt, "List my materials")
    params = {"name": "skaz_list_materials"}
    before = await _mcp(kb_client, grant["grant"], fields["thread_id"], "tools/call", params)
    assert before.json()["result"]["isError"] is False
    complete = await _control(kb_client, "complete-turn", {
        **fields, "request_id": receipt, "answer_id": "finished", "text": "Finished.",
    })
    assert complete.status_code == 204, complete.text
    after = await _mcp(kb_client, grant["grant"], fields["thread_id"], "tools/call", params)
    assert not after.is_success or after.json().get("result", {}).get("isError") is True, "The tool read after completion"


async def test_registry_checks_timeout_for_async_run(ready):
    async def work(_context, _args):
        await asyncio.sleep(0.06)
        return {"ok": True}

    tool = SkazTool("skaz_probe_read", "Synthetic slow read", ListFoldersArgs,
                    run=work, timeout_s=0.01)
    registry = ToolRegistry(ready, (tool,))
    start = perf_counter()
    outcome = await registry.call(tool.name, {})
    assert outcome.is_error


async def test_history_page_batched_reads(client, kb_app, monkeypatch):
    runtime = kb_app.state.runtime
    fields, _, product = await _activate(client, "history-count")
    ref = next(session for session in runtime.kb_bb_mcp._sessions.values()
               if session.thread.chat_id == fields["chat_id"])
    chat_id = fields["chat_id"]
    stamp = "2026-12-01T00:00:00Z"
    for ordinal in range(201):
        runtime.kb_permissions.store.add_permission(PermissionRecord(
            id=f"audit-record-{ordinal:03}", chat_id=chat_id, message_id=ref.activation_id,
            run_id=ref.activation_id, engine="opencode", kind="create", page_id=None,
            title="Synthetic permission record", preview={}, status="denied", reason=None, auto=False,
            applied=False, created_at=stamp, decided_at=stamp,
        ))
    original = runtime.kb.db.read
    counts = []

    @contextmanager
    def counted():
        counts.append(None)
        with original() as connection:
            yield connection

    monkeypatch.setattr(runtime.kb.db, "read", counted)
    all_reads = []
    all_times = []
    all_bodies = []
    for offset in (0, 100, 200):
        counts.clear()
        start = perf_counter()
        response = await client.get(product, headers=MAIN, params={"offset": offset})
        assert response.is_success
        all_times.append(round((perf_counter() - start) * 1000, 1))
        all_reads.append(len(counts))
        all_bodies.append(len(response.content))
        assert len(response.json()["interactions"]) == (1 if offset == 200 else 100)
    assert max(all_reads) <= 12


async def test_grant_storage_failure_does_not_leave_tool_waiting(client, kb_app, monkeypatch):
    fields, token, product = await _activate(client, "grant-fail")
    runtime = kb_app.state.runtime
    request = {"name": "skaz_wiki_create_page", "arguments": {
        "title": "Synthetic page", "kind": "concept", "blocks": [{"text": "Synthetic paragraph."}],
    }}
    task = asyncio.create_task(_mcp(client, token, fields["thread_id"], "tools/call", request))
    try:
        item = await _pending(client, product, "wiki_edit")

        def failing_write(*_args):
            raise sqlite3.OperationalError("synthetic failure")

        monkeypatch.setattr(runtime.kb_permissions.store, "grant", failing_write)
        path = f"{product}/{item['id']}/decide"
        response = await client.post(path, headers=MAIN, json={"decision": "allow_chat"})
        assert response.status_code == 500
        stored = runtime.kb_permissions.get(item["id"])
        assert stored.status == "pending" or task.done()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_cancel_during_question_insert_cleans_pending_record(client, kb_app, monkeypatch):
    fields, _, _ = await _activate(client, "question-insert-cancel")
    runtime = kb_app.state.runtime
    broker = runtime.kb_questions
    active = next(s.activation_id for s in runtime.kb_bb_mcp._sessions.values()
                  if s.thread.chat_id == fields["chat_id"])
    ref = runtime.kb_bb_mcp.turn_ref(active)
    assert ref is not None
    started, release = Event(), Event()
    add = broker.store.add_question

    def slow_insert(record, **kwargs):
        started.set()
        assert release.wait(3)
        return add(record, **kwargs)

    monkeypatch.setattr(broker.store, "add_question", slow_insert)
    options = [QuestionOption("Да"), QuestionOption("No")]
    task = asyncio.create_task(broker.ask(ref, "Применить этот вариант?", options, wait_s=5))
    try:
        assert await asyncio.to_thread(started.wait, 2)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        records = broker.store.pending_questions(chat_id=ref.chat_id)
        assert records == []
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
