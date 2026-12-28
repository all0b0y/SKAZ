"""Consent boundaries with a temporary library and an in-process search executor."""
from __future__ import annotations

import asyncio
import errno
import json
import sqlite3
from dataclasses import replace
from typing import Any
from unittest.mock import patch

import httpx
import pytest

from skaz.knowledge.agents.tools import SkazTool, ToolContext, ToolRegistry
from skaz.knowledge.chats.history import redacted
from skaz.knowledge.markdown.page import Block, Cite, PageDocument, parse_page
from skaz.knowledge.mcp.server import McpServer
from skaz.knowledge.mcp.tokens import McpRunScope
from skaz.knowledge.permissions.ask_tool import AskArgs
from skaz.knowledge.permissions.search_rules import ChatRules, WebRules
from skaz.knowledge.permissions.store import PermissionRecord, QuestionRecord, RunRef
from skaz.knowledge.permissions.web_search import WebSearchRecord
from skaz.knowledge.permissions.wiki_tools import ChangeIn, EditPageArgs
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.wiki.pages_io import page_path, reindex, rewrite

from .chat_support import connect
from .test_bb_product_controls import _activate, _pending
from .test_browser_policy import CONTEXT, DDG, DOCS, BrowserChat


def test_history_distinguishes_passphrases_and_non_card_numbers() -> None:
    line = "Reference 4539 1488 0343 6468"
    assert redacted(line) == line  # a bad check digit
    assert redacted("password: north east west south") == "…"
    assert redacted("Secret = «words with spaces»") == "…"
    assert redacted("Token: one part of a sentence") == "Token: one part of a sentence"


async def test_chat_approval_releases_eligible_searches_only(ready: KnowledgeService) -> None:
    chat = BrowserChat(ready)
    chat.broker.always_ask = lambda run: run == "later"
    contexts = [CONTEXT, CONTEXT, ToolContext("later", "codex"), ToolContext("other", "codex")]
    calls = [asyncio.create_task(chat.policy.search(ctx, DOCS, f"chapter {i}", chat.execute))
             for i, ctx in enumerate(contexts)]
    try:
        async with asyncio.timeout(3):
            while len(chat.broker.store.pending()) != len(calls):
                await asyncio.sleep(0.01)
            first = next(record for record in chat.records if record.run_id == "run")
            await chat.broker.decide(first.id, "allow_chat")
            results = await asyncio.gather(*calls[:2])
        assert [result["status"] for result in results] == ["ok", "ok"]
        assert sorted(chat.terms) == ["chapter 0", "chapter 1"]
        assert {record.run_id for record in chat.broker.store.pending()} == {"later", "other"}
    finally:
        for task in calls:
            task.cancel()
        await asyncio.gather(*calls, return_exceptions=True)


async def test_search_decision_rolls_back_if_spending_the_one_off_rule_fails(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat = BrowserChat(ready)
    chat.rules.set_global(WebRules(only_on=True, only=("example.org",)))
    chat.rules.set_chat("chat", ChatRules(everywhere_once=True))
    call = asyncio.create_task(chat.policy.search(CONTEXT, DDG, "coroutines", chat.execute))
    try:
        await asyncio.wait_for(chat.asked.wait(), 3)
        record = chat.records[0]

        def spend(chat_id: str) -> None:
            chat.rules.spend_once(chat_id)
            raise sqlite3.OperationalError("Failed while saving search rules")

        with monkeypatch.context() as patch:
            patch.setattr(chat.broker, "spend", spend)
            with pytest.raises(sqlite3.OperationalError):
                await chat.broker.decide(record.id, "allow_chat")
        assert chat.broker.get(record.id).status == "pending"
        assert chat.broker.store.granted_at("chat") is None
        assert chat.rules.chat("chat").everywhere_once
        await chat.broker.decide(record.id, "allow_chat")
        assert (await call)["status"] == "ok" and chat.terms == ["coroutines"]
    finally:
        call.cancel()
        await asyncio.gather(call, return_exceptions=True)


@pytest.mark.parametrize("change_citation", [True, False])
async def test_chat_grant_checks_the_target_even_if_only_the_quote_changed(
    kb_client: httpx.AsyncClient, kb_app: Any, change_citation: bool,
) -> None:
    runtime = kb_app.state.runtime
    library = await connect(kb_client, runtime)
    fields, _, _ = await _activate(kb_client, "snapshot")
    ref = RunRef("run", fields["chat_id"], "message", "codex")
    editor = runtime.kb_wiki_edits
    editor.broker.store.grant(ref.chat_id, "edit", "2026-12-01T01:02:03Z")
    plan = editor.plan_edit(ref, EditPageArgs(page_id=library.concept, changes=[
        ChangeIn(op="replace", block_id="c-e1", text="New wording."),
    ]))
    store, path = page_path(runtime.kb, library.concept)

    def concurrent(doc: PageDocument) -> PageDocument:
        if change_citation:
            old = doc.blocks()[0]
            return doc.with_block(replace(old, cites=(Cite(library.lecture, 1, "в изолированной системе"),),
                                          raw=None))
        return replace(doc, parts=[*doc.parts, Block.create("c-second", "explanation", "Another fact.")])

    rewrite(store, path, concurrent)
    reindex(runtime.kb, store, path)
    before = path.read_bytes()
    result = await editor.ask_and_apply(ref, plan)
    if change_citation:
        assert result["status"] != "applied" and "again" in result["reason"]
        assert path.read_bytes() == before
    else:
        assert result["status"] == "applied"
        assert [b.body for b in parse_page(path.read_text()).blocks()] == ["New wording.", "Another fact."]


async def _create(client: httpx.AsyncClient, fields: dict[str, str], token: str,
                  identity: int | str, title: str, *paragraphs: str) -> httpx.Response:
    args = {"title": title, "kind": "note", "blocks": [{"text": text} for text in paragraphs]}
    return await client.post(
        f"/kb/mcp/bb/{fields['thread_id']}", headers={"Authorization": f"Bearer {token}"},
        json={"jsonrpc": "2.0", "id": identity, "method": "tools/call",
              "params": {"name": "skaz_wiki_create_page", "arguments": args}},
    )


async def test_tracking_cancellation_cannot_move_a_call_to_the_next_message(ready: KnowledgeService) -> None:
    invoked: list[str | None] = []
    message = {"run": "first"}

    async def run(context: ToolContext | None, args: AskArgs) -> dict[str, str]:
        assert context is not None
        invoked.append(context.message_id)
        return {"status": "ok"}

    registry = ToolRegistry(ready, [SkazTool("skaz_ask_user", "Ask", AskArgs, run=run, timeout_s=None)])
    registry.current_message = message.get
    server = McpServer(registry)
    token = server.issue_mcp_token(McpRunScope("run", frozenset({"skaz_ask_user"})))
    body = json.dumps({"jsonrpc": "2.0", "method": "tools/call", "id": "ask",
                       "params": {"name": "skaz_ask_user", "arguments": {"question": "Which?"}}})
    asyncio.get_running_loop().call_soon(message.update, {"run": "second"})
    reply = await server.handle(headers={"authorization": f"Bearer {token}"}, body=body.encode())
    assert reply.body is not None
    assert invoked == ["first"] or (not invoked and reply.body["result"]["isError"])


async def test_cancel_only_the_matching_grant_and_request(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    runtime = kb_app.state.runtime
    runtime.kb.connect(None)
    a, token, product = await _activate(kb_client, "first")
    b, other, other_product = await _activate(kb_client, "second")
    calls = [
        asyncio.create_task(_create(kb_client, a, token, 7, "Withdraw", "Do not write.")),
        asyncio.create_task(_create(kb_client, a, token, "7", "Continue", "Same chat.")),
        asyncio.create_task(_create(kb_client, b, other, 7, "Separate", "Same number.")),
    ]
    try:
        await _pending(kb_client, other_product, "wiki_edit")
        async with asyncio.timeout(5):
            while len((await kb_client.get(product)).json()["interactions"]) != 2:
                await asyncio.sleep(0.01)
            cancelled = await kb_client.post(
                f"/kb/mcp/bb/{a['thread_id']}", headers={"Authorization": f"Bearer {token}"},
                json={"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 7}},
            )
            assert cancelled.status_code == 202
            assert (await calls[0]).json()["result"]["isError"]
        rows = {row["title"]: row for row in (await kb_client.get(product)).json()["interactions"]}
        assert rows["Withdraw"]["status"] == "cancelled" and rows["Continue"]["status"] == "pending"
        late = await kb_client.post(f"{product}/{rows['Withdraw']['id']}/decide", json={"decision": "allow"})
        assert late.status_code == 409
        assert not any(page.title == "Withdraw" for page in runtime.kb.page_repo.list_all())
        assert not calls[1].done() and not calls[2].done()
        [remaining] = (await kb_client.get(other_product)).json()["interactions"]
        assert remaining["status"] == "pending"
    finally:
        for task in calls:
            task.cancel()
        await asyncio.gather(*calls, return_exceptions=True)


async def test_maximum_preview_reaches_the_client_in_full(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    kb_app.state.runtime.kb.connect(None)
    fields, token, product = await _activate(kb_client, "full")
    paragraphs = ["Word " * 799 + f"{i:05}" for i in range(50)]
    task = asyncio.create_task(_create(kb_client, fields, token, "full", "Long text", *paragraphs))
    try:
        card = await _pending(kb_client, product, "wiki_edit")
        assert card["wiki"]["more"] == 0
        assert [row["after"] for row in card["wiki"]["changes"]] == paragraphs
        assert all(text in card["detail"] for text in paragraphs)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_mixed_history_reads_me_once_and_keeps_undo_flags(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    runtime = kb_app.state.runtime
    runtime.kb.connect(None)
    fields, _, product = await _activate(kb_client, "many")
    chat_id = fields["chat_id"]
    run = runtime.kb_bb_mcp.product_access(chat_id).run_id
    db, graph = runtime.kb.db, runtime.kb_me_graph
    store = runtime.kb_permissions.store
    stamp = "2026-12-02T12:00:00Z"
    with db.transaction():
        for i in range(25):
            wiki = PermissionRecord(
                id=f"page-{i}", chat_id=chat_id, message_id=run, run_id=run, engine="codex",
                kind="edit", page_id=None, title="Page", preview={}, status="allowed", reason=None,
                auto=False, applied=True, created_at=stamp, decided_at=stamp, undo={"files": []},
            )
            store.add_permission(wiki)
            store.add_permission(replace(
                wiki, id=f"me-{i}", kind="mcp_call",
                preview={"bb_me_source": f"forgotten-{i}"}, undo={"edit_id": str(i)},
            ))
            store.add_question(QuestionRecord(
                id=f"question-{i}", chat_id=chat_id, message_id=run, run_id=run, engine="codex",
                question="Which?", options=(), status="answered", answer="First",
                created_at=stamp, answered_at=stamp,
            ))
            runtime.kb_web.store.add(WebSearchRecord(
                id=f"search-{i}", chat_id=chat_id, message_id=run, run_id=run, engine="codex",
                query="Query", allowed_domains=(), blocked_domains=(), status="denied", auto=False,
                reason=None, links=(), created_at=stamp, decided_at=stamp,
            ))
    with (patch.object(db, "read", wraps=db.read) as reads,
          patch.object(graph, "open", wraps=graph.open) as opens):
        rows = (await kb_client.get(product)).json()["interactions"]
        assert reads.call_count <= 12
        opens.assert_called_once()
    assert len(rows) == 100
    assert {row["id"] for row in rows if row["undoable"]} == {f"page-{i}" for i in range(25)}
    assert all(row["effect"] == "applied" for row in rows if row["kind"] == "me_edit")


async def test_grant_rollback_retry_double_click_and_undo(
    kb_app: Any, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = kb_app.state.runtime
    runtime.kb.connect(None)
    fields, token, product = await _activate(kb_client, "atomic")
    task = asyncio.create_task(_create(kb_client, fields, token, "make", "Two clicks", "Just once."))
    try:
        card = await _pending(kb_client, product, "wiki_edit")
        store = runtime.kb_permissions.store
        grant = store.grant

        def fail_after_grant(*args: str) -> None:
            grant(*args)
            raise sqlite3.OperationalError("Failed while saving the grant")

        with monkeypatch.context() as patch:
            patch.setattr(store, "grant", fail_after_grant)
            with pytest.raises(sqlite3.OperationalError):
                await runtime.kb_permissions.decide(card["id"], "allow_chat")
        assert not store.granted(fields["chat_id"], "create")
        assert store.permission(card["id"]).status == "pending" and not task.done()
        path = f"{product}/{card['id']}"
        replies = await asyncio.gather(*(kb_client.post(path + "/decide", json={"decision": "allow_chat"})
                                         for _ in range(2)))
        assert sorted(reply.status_code for reply in replies) == [204, 409]
        outcome = json.loads((await task).json()["result"]["content"][0]["text"])
        assert outcome["status"] == "applied"
        [row] = (await kb_client.get(product)).json()["interactions"]
        assert row["undoable"] and row["wiki"]["changes"][0]["citations_after"] == 0
        light = store.permissions([card["id"]], include_undo=False)[card["id"]]
        assert light.has_undo and light.undo is None
        assert (await kb_client.post(path + "/undo")).status_code == 204
        assert runtime.kb.page_repo.get(outcome["page_id"]) is None
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize(("code", "cause"), [(errno.ENOSPC, "space"), (errno.EACCES, "permission")])
async def test_save_errors_have_a_public_reason_without_paths(
    kb_app: Any, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, code: int, cause: str,
) -> None:
    runtime = kb_app.state.runtime
    library = await connect(kb_client, runtime)
    fields, _, _ = await _activate(kb_client, "io")
    ref = RunRef("run", fields["chat_id"], "message", "codex")
    editor = runtime.kb_wiki_edits
    editor.broker.store.grant(ref.chat_id, "edit", "2026-12-01T01:02:03Z")
    plan = editor.plan_edit(ref, EditPageArgs(page_id=library.concept, changes=[
        ChangeIn(op="add", text="Cannot be saved."),
    ]))

    def fail() -> str:
        raise OSError(code, "write failed", "/private/user/file")

    monkeypatch.setattr(plan, "apply", fail)
    result = await editor.ask_and_apply(ref, plan)
    assert result["status"] != "applied"
    assert cause in result["reason"].lower() and "/private" not in result["reason"]
