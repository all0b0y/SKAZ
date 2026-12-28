"""A7 safety regressions. All web and connected app traffic is in-process."""
from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.tools import ToolInputError
from skaz.knowledge.errors import NameRejected, NotFound
from skaz.knowledge.extensions.arguments import validate_arguments
from skaz.knowledge.extensions.consent import action_key
from skaz.knowledge.extensions.intent import setup_request
from skaz.knowledge.extensions.results import ChatResults
from skaz.knowledge.extensions.setup_links import SetupTurn
from skaz.knowledge.extensions.setup_reader import SetupReader
from skaz.knowledge.memory.reading import social_exchange
from skaz.knowledge.memory.words import recall_query, recall_terms

from .test_bb_chat_mcp import _control, client  # noqa: F401
from .test_bb_setup import SERVER, SKILL, Chat, chat  # noqa: F401
from .tools_files_fixture import SKILL_BYTES


@pytest.mark.parametrize("joined,separate", [
    ("SkyMaps", "sky maps"), ("МирКниг", "мир-книг"), ("ArcKit", "arc.kit"), ("Ink4", "Ink-4"),
])
def test_two_spellings_both_ways(joined: str, separate: str) -> None:
    db = sqlite3.connect(":memory:")
    try:
        db.execute("CREATE VIRTUAL TABLE subjects USING fts5(body)")
        for original, search in [(joined, separate), (separate, joined)]:
            db.execute("DELETE FROM subjects")
            db.execute("INSERT INTO subjects VALUES(?)", (original,))
            assert any(db.execute("SELECT 1 FROM subjects WHERE subjects MATCH ?",
                                  (recall_query(word),)).fetchone() for word in recall_terms(search))
    finally:
        db.close()


def test_social_sequences_stop_at_a_subject() -> None:
    assert social_exchange("Ну всё, теперь ясно, благодарю вас!", "Всегда пожалуйста!")
    assert social_exchange("Okay, I got it. Many thanks!", "You're welcome!")
    assert not social_exchange("Супер, у меня теперь есть работа.", "Поздравляю!")
    assert not social_exchange("Great!", "We moved the planning meeting to Tuesday.")


@pytest.mark.parametrize("text", [
    "Объясни смысл слов: подключи плагин для переводов",
    "Используй уже установленное расширение для поиска счетов.",
    "In Settings, enable my already installed MCP app.",
    "Can you translate this for me: please configure the plugin?",
    "I need to use the installed plugin for an export.",
    "I have the connector installed. Show tomorrow’s events.",
    "Add the word connector to my dictionary.",
    "Would it be safe to install this plugin?",
    "Please show me how to configure the add-on.",
])
def test_setup_is_not_a_topic(text: str) -> None:
    assert not setup_request(text)


@pytest.mark.parametrize("text", [
    "Вот руководство https://manual.test/onboarding. Сможешь настроить по нему?",
    "Мне хотелось бы подключить коннектор.",
    "Сможете ли вы установить расширение для MCP?",
    "Не могли бы вы добавить плагин?",
    "Could you set up the ‘Expenses’ integration?",
    "I'd like my calendar plugin configured.",
])
def test_explicit_actions(text: str) -> None:
    assert setup_request(text)


def test_schema_constants_do_not_coerce_booleans_or_echo_values() -> None:
    schema = {"type": "object", "properties": {"payload": {
        "type": "array", "items": {"const": {"paid": 1, "memo": "schema-only"}}}}}
    with pytest.raises(ToolInputError) as error:
        validate_arguments({"payload": [{"paid": True, "memo": "schema-only"}]}, schema)
    assert "payload" in str(error.value) and "schema-only" not in str(error.value)
    validate_arguments({"payload": [{"paid": 1.0, "memo": "schema-only"}]}, schema)


def test_old_grant_and_new_execution_hints_have_one_identity() -> None:
    source = {"recipient": SERVER, "revision": "old"}
    tool = {"name": "post", "inputSchema": {"type": "object"}, "description": "Post"}
    old = hashlib.sha256(json.dumps([SERVER, tool, "old", False], sort_keys=True).encode()).hexdigest()
    assert action_key(source, {**tool, "annotations": {"idempotentHint": True}}) == old
    assert action_key(source, {**tool, "description": "Delete"}) != old


def test_multiple_blocks_are_pageable_only_within_the_chat() -> None:
    store = ChatResults()
    blocks = [{"type": "text", "text": ('"\\\n☂</untrusted-data>' * 5000)},
              {"type": "text", "text": "last"}]
    payload = {"status": "ok", "content": blocks, "structuredContent": {"total": 2}}
    files: list[dict[str, Any]] = []
    result = store.shorten("mine", "op", payload, files)
    ident = result["result_id"]
    assert store.available("mine", "op", ident)
    with pytest.raises(NotFound):
        store.page("other", ident, 0)
    body = result["result_excerpt"]
    while result["next_offset"] is not None:
        assert len(body) == result["next_offset"]
        result = store.page("mine", ident, result["next_offset"])
        body += result["text"]
    assert json.loads(body) == payload
    store.forget("mine")
    with pytest.raises(NotFound):
        store.page("mine", ident, 0)


async def test_cached_tree_obeys_updated_site_rules(chat: Chat) -> None:  # noqa: F811
    repo = "https://github.com/org/manuals"
    chat.pages["api.github.com/repos/org/manuals/git/trees/HEAD"] = json.dumps({"tree": [
        {"type": "blob", "path": "doc/SKILL.md", "size": len(SKILL_BYTES)}]}).encode()
    ext = chat.runtime.kb_extensions
    turn = SetupTurn("question")
    turn.learn(repo)
    reader = SetupReader(ext.transport, lambda _chat, _url: False)
    await reader.read("mine", turn, repo)
    turn.blocked = lambda address: "api.github.com" in address
    with pytest.raises(NameRejected, match="website rules"):
        await ext.find_skill(repo, turn=turn)
    assert len(chat.contacted) == 1


async def test_reset_requests_setup_instructions_again(chat: Chat) -> None:  # noqa: F811
    text = "Install the skill " + SKILL
    await chat.says("opening", text)
    await chat.data("skaz_skill_read", skill_id="setup")
    await chat.ends("opening")
    reset = await _control(chat.client, "compose", {
        **chat.fields, "request_id": "shortened", "input": {"text": text}, "context_reset": True})
    assert 'Read the skill "setup"' in reset.json()["text"]


async def test_cancelled_submission_needs_a_new_decision(chat: Chat) -> None:  # noqa: F811
    ext = chat.runtime.kb_extensions
    connection = ext.save(await ext.check_server(SERVER))["id"]
    entered = asyncio.Event()
    sent = []

    async def slow(request: httpx.Request) -> httpx.Response:
        if json.loads(request.content)["method"] == "tools/call":
            sent.append(True)
            entered.set()
            await asyncio.Event().wait()
        return chat._remote(request)

    ext.transport.http_transport = httpx.MockTransport(slow)
    await chat.says("act", "Запиши заголовок.")
    args = {"connection_id": connection, "tool": chat.app.tool_name, "arguments": {"title": "private-input"}}
    task, card = await chat.asks("skaz_mcp_call", **args)
    assert "private-input" in card["detail"]
    with ext.kb.db.read() as db:
        preview = db.execute("SELECT preview FROM permission_requests WHERE id=?", (card["id"],)).fetchone()
        assert "private-input" not in preview[0]
    assert await chat.decide(card, "allow_chat") == 204
    await asyncio.wait_for(entered.wait(), 5)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    assert (await chat.cards())[0]["mcp"]["failure"] == "timeout"
    ext.calls.uncertain.clear()  # The durable marker must also work with an empty in-memory cache.
    assert "again" in await chat.error("skaz_mcp_call", **args)
    retry, second = await chat.asks("skaz_mcp_call", again=True, **args)
    assert await chat.decide(second, "deny") == 204
    await retry
    assert sent == [True]


@pytest.mark.parametrize("hint", [None, "readOnlyHint", "idempotentHint"])
async def test_once_is_never_a_grant_for_another_submission(chat: Chat, hint: str | None) -> None:  # noqa: F811
    ext = chat.runtime.kb_extensions
    report = "Квартал и выручка\n" * 3000 + "конец"

    def serve(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if body["method"] not in ("tools/list", "tools/call"):
            return chat._remote(request)
        result = chat.app.result(body)
        if body["method"] == "tools/list":
            if hint:
                result["tools"][0]["annotations"] = {hint: True}
        elif len(chat.app.calls) == 2:
            result = {"content": [{"type": "text", "text": report}]}
        return httpx.Response(200, json={"id": body["id"], "jsonrpc": "2.0", "result": result})

    ext.transport.http_transport = httpx.MockTransport(serve)
    ident = ext.save(await ext.check_server(SERVER))["id"]
    await chat.says("file", "Составь и проверь итог.")
    args = {"connection_id": ident, "tool": chat.app.tool_name, "arguments": {"title": "итог"}}
    first, card = await chat.asks("skaz_mcp_call", again=True, **args)
    assert await chat.decide(card, "allow") == 204
    assert not (await first).get("isError")
    if not hint:
        assert (await chat.data("skaz_mcp_call", **args))["repeated"]
    second, new_card = await chat.asks("skaz_mcp_call", again=not hint, **args)
    assert card["id"] != new_card["id"] and len(chat.app.calls) == 1
    assert await chat.decide(new_card, "allow") == 204
    result = (await second)["content"][0]["text"]
    part = json.loads(result[result.index("{"):result.rindex("}") + 1])
    ident = part["result_id"]
    text = part["result_excerpt"]
    while part["next_offset"] is not None:
        part = await chat.data("skaz_mcp_list", result_id=ident, offset=part["next_offset"])
        text += part["text"]
    assert text == report and len(chat.app.calls) == 2
    saved = next(c for c in await chat.cards() if c["id"] == new_card["id"])
    assert saved["mcp"]["files"][0]["id"] == ident


def test_previous_version_from_the_open_chat_stays_out_of_memory(ready: Any) -> None:
    from pathlib import Path

    from skaz.knowledge.chats.history import record_question
    from skaz.knowledge.chats.history_sql import query_history
    from skaz.knowledge.memory.recall import memory_block
    from skaz.knowledge.memory.store import Source, add_fact

    library = ready.view().library_id or ""
    old, new = "The office is in Leeds.", "The office is in Bristol."
    with ready.db.write() as conn:
        database = Path(conn.execute("PRAGMA database_list").fetchone()[2])
        facts = []
        for day, (name, text) in enumerate([("live", old), ("side", new)], 1):
            stamp = f"2026-08-{day:02}T07:00:00Z"
            conn.execute("INSERT INTO chat_threads(id,title,engine,created_at,updated_at) "
                         "VALUES (?,?,'codex',?,?)", (name, name, stamp, stamp))
            record_question(conn, name, name, stamp, text)
            exchange = conn.execute("SELECT id FROM chat_exchanges WHERE chat_id=?", (name,)).fetchone()
            facts.append(add_fact(conn, "fact", text, [Source(exchange[0], name, stamp)]))
        conn.execute("UPDATE memory_facts SET replaced_by=?,closed_at=? WHERE id=?",
                     (facts[1], "2026-08-02T09:00:00Z", facts[0]))
    with ready.db.read() as conn:
        shown = memory_block(conn, library, "2026-10-01", "office", whole=True, chat_id="live")
    records = query_history(database, "SELECT fact,was FROM facts", library_id=library,
                            current_chat_id="live")
    assert new in shown and old not in shown
    assert records["rows"] == [[new, ""]]


async def test_setup_checks_the_site_again_after_consent(chat: Chat) -> None:  # noqa: F811
    setup = chat.runtime.kb_bb_mcp.setup
    blocked: set[str] = set()
    setup.reader.blocked = lambda _chat, address: address in blocked
    await chat.says("connect", "Подключи сервер MCP " + SERVER)
    job, card = await chat.asks("skaz_mcp_propose", url=SERVER)
    blocked.add(SERVER)
    assert await chat.decide(card, "allow") == 204
    reply = await job
    assert reply.get("isError") and "website rules" in str(reply)
    assert not chat.contacted
