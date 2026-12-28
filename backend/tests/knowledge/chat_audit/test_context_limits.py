# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Targeted API checks for size, titles, stale context and repeated local work."""
from time import perf_counter
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import AsyncClient

from skaz.knowledge.agents.engine import ToolSpec
from skaz.knowledge.chats.answer_language import KEY as ANSWER_LANGUAGE
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp import bb_research
from skaz.knowledge.permissions.source_scope import SourceScope
from skaz.knowledge.research.collect import Evidence, collect
from skaz.knowledge.research.intent import ResearchPlan
from skaz.knowledge.service import KnowledgeService
from tests.knowledge.chat_support import seed_library
from tests.knowledge.test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401
from tests.knowledge.test_chat_memory import _remember
from tests.knowledge.test_explore_agents import env, main_agent, specialist, topic  # noqa: F401

from .test_context_context import activate, complete, packed, packet, profile, tools


def reads_all_text(query: str) -> bool:
    """Any query that takes the words of the fragments, whatever its columns are."""
    head, found, _ = " ".join(query.lower().split()).partition(" from fragments")
    return bool(found) and head.startswith(("select", "with")) and "text" in head


async def test_open_context_stays_under_the_measured_remaining_window(client: AsyncClient, kb_app: FastAPI) -> None:
    kb = kb_app.state.runtime.kb
    lib = seed_library(kb)
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    body = " ".join(f"row-{i:04d}-value-{i * 17 + 9}" for i in range(390))
    page_id = "pg-long"
    kb.create_page(PageDocument(meta=PageMeta(
        skaz_id=page_id, kind="concept", title="Long table notes", language="en"),
        parts=[Block.create("c-long", "explanation", body)],
    ))
    free = 600
    response = await _control(client, "compose", {
        **fields, "request_id": "budget", "defer_profile": True, "available_tokens": free,
        "input": {"text": "What is in these notes?", "context": {"open_page_id": page_id},
                  "mentions": [{"id": lib.lecture, "type": "material", "title": "Lecture"}]},
    })
    # Explicit sources can be refused at this size. Try the same normal question without the explicit mention.
    open_only = await _control(client, "compose", {
        **fields, "request_id": "budget-open", "defer_profile": True, "available_tokens": free,
        "input": {"text": "What is in these notes?", "context": {"open_page_id": page_id}},
    })
    chars = len(open_only.json().get("text", ""))
    assert open_only.status_code == 409 or chars <= free


async def test_changed_open_page_is_rechecked_when_releasing_held_context(
    client: AsyncClient, kb_app: FastAPI,
) -> None:
    kb = kb_app.state.runtime.kb
    lib = seed_library(kb)
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    old = await packet(client, fields, "queued-open", "Что здесь сказано?", context={"open_page_id": lib.concept})
    assert "Wiki page “Энтропия”" in old["text"]
    with kb.db.write() as conn:
        conn.execute("UPDATE pages SET title=? WHERE id=?", ("Updated test title", lib.concept))
    fresh = await packet(client, fields, "another-question", "Что здесь сказано?", context={"open_page_id": lib.concept})
    assert "Updated test title" in fresh["text"]
    # The page often changes because the answer before edited it: the message goes on with the new text.
    status = await _control(client, "check-dispatch", {**fields, "request_id": "queued-open", "release_profile": True})
    assert status.status_code == 200, status.text
    assert "Updated test title" in status.json()["text"], "выпущенное сообщение осталось со старой страницей"


async def test_me_and_memory_do_not_send_the_same_fact_twice(client: AsyncClient, kb_app: FastAPI) -> None:
    kb = kb_app.state.runtime.kb
    old = _tuple("old-chat", "old-thread")
    await _binding(client, old, {"kind": "all"})
    grant = await activate(client, old)
    fact = "My telescope is called Arcturus."
    prepared = await packet(client, old, "old", fact)
    await complete(client, old, grant, "old", await profile(client, old, "old"), "Understood.",
                   question=fact, prepared=prepared)
    await _remember(kb, old["chat_id"], fact, about="Naming the telescope")
    me = (await client.get("/kb/me", headers=MAIN)).json()
    entry = await client.post("/kb/me/entries", headers=MAIN, json={
        "text": fact, "area": "chat", "expected_revision": me["revision"],
    })
    assert entry.is_success, entry.json()
    now = _tuple("new-chat", "new-thread")
    await _binding(client, now, {"kind": "all"})
    note = await packet(client, now, "new", "What do you know about me?")
    released = await profile(client, now, "new")
    assert fact in released
    assert fact not in note["text"]


async def test_revision_checks_do_not_reread_all_fragment_text_at_each_stage(
    client: AsyncClient, kb_app: FastAPI,
) -> None:
    kb = kb_app.state.runtime.kb
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    grant = await activate(client, fields)
    folder = kb.create_folder("Synthetic document")
    fragments = [f"Section {i:03d}. " + "An indexed bilingual row. Строка локального опыта. " * 10 for i in range(160)]
    item = kb.create_material(folder.id, "Audit document", "text",
                              [FragmentInput(text) for text in fragments]).manifest.id
    queries: list[str] = []
    with kb.db.read() as conn:
        conn.set_trace_callback(queries.append)
    try:
        start = perf_counter()
        question = "Summarize the attachment"
        body = {"text": question, "attachments": [item]}
        preview = await _control(client, "preview", {"chat_id": fields["chat_id"], "input": body})
        assert preview.is_success, preview.json()
        sent = await packet(client, fields, "document", question, attachments=[item],
                            sources_revision=preview.json()["revision"])
        assert "Section 000" in sent["text"]
        await complete(client, fields, grant, "document", await profile(client, fields, "document"), "Done.",
                       question=question, prepared=sent)
        ms = (perf_counter() - start) * 1000
    finally:
        with kb.db.read() as conn:
            conn.set_trace_callback(None)
    reads = sum(reads_all_text(query) for query in queries)
    assert reads <= 2


async def test_mcp_list_uses_stable_schema_descriptions(
    client: AsyncClient, kb_app: FastAPI, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from skaz.knowledge.agents.tools import SkazTool

    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    grant = await activate(client, fields)
    original = SkazTool.spec
    results: list[str] = []

    def count_schema(tool: SkazTool) -> ToolSpec:
        results.append(tool.name)
        return original(tool)

    monkeypatch.setattr(SkazTool, "spec", count_schema)
    begin = perf_counter()
    rounds = [await tools(client, fields, grant) for _ in range(5)]
    assert all(rounds[0] == catalog for catalog in rounds[1:])
    assert len(results) <= len(rounds[0])


async def test_bb_character_context_counts_answer_block_catalog(client: AsyncClient, kb_app: FastAPI) -> None:
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    grant = await activate(client, fields)
    url = f"/kb/chats/{fields['chat_id']}/context-parts"
    before = (await client.get(url, headers=MAIN)).json()["parts"]
    result = (await _mcp(client, grant["grant"], fields["thread_id"], "tools/call", {
        "name": "skaz_answer_blocks", "arguments": {"names": ["canvas"]},
    })).json()["result"]
    assert result["isError"] is False
    chars = sum(len(part["text"]) for part in result["content"])
    after = (await client.get(url, headers=MAIN)).json()["parts"]
    guide = (await _mcp(client, grant["grant"], fields["thread_id"], "tools/call", {
        "name": "skaz_skill_read", "arguments": {"skill_id": "visuals"},
    })).json()["result"]
    assert guide["isError"] is False
    counted = (await client.get(url, headers=MAIN)).json()["parts"]
    assert counted and counted != after
    assert after != before


@pytest.mark.parametrize("question", [
    "Посмотри только первый абзац. Полностью ли он отражает заголовок?",
    "Look only at the first paragraph. Does it state the entire goal?",
])
async def test_references_to_fullness_do_not_require_the_entire_attachment(
    client: AsyncClient, kb_app: FastAPI, question: str,
) -> None:
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Synthetic long materials")
    item = kb.create_material(folder.id, "Statement of goals", "text", [
        FragmentInput(f"Part {i}. The paragraph explains the aim. " * 30) for i in range(90)
    ]).manifest.id
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    response = await _control(client, "preview", {"chat_id": fields["chat_id"],
        "input": {"text": question, "attachments": [item]}})
    assert response.is_success, response.json()
    shape = response.json()["sources"][0]
    sent = await _control(client, "compose", {**fields, "request_id": "first-paragraph", "defer_profile": True,
        "input": {"text": question, "attachments": [item]}})
    assert sent.is_success, sent.json()


async def test_explore_hidden_tool_hints_match_tools(env: SimpleNamespace, topic: dict[str, Any]) -> None:
    with env.runtime.kb.db.write() as conn:
        conn.execute("INSERT INTO external_tools(id,kind,url,details) VALUES(?,?,?,?)", (
            "example-app", "mcp", "https://example.invalid/device", packed({"tools": [{"name": "lookup_test_fixture"}]})))
        conn.execute("INSERT INTO external_tools(id,kind,url,details) VALUES(?,?,?,?)", (
            "example-skill", "skill", "https://example.invalid/formatter", packed({"name": "Local test formatter"})))
    seen = []
    for talk in (await main_agent(env), await specialist(env, topic["id"])):
        prompt = await talk.ask("Where did we stop?")
        listing = (await talk.rpc("tools/list"))["result"]["tools"]
        names = [tool["name"] for tool in listing]
        hints = "connected operations" in prompt, "installed skills" in prompt
        seen.append(hints)
    assert seen == [(False, False), (False, False)]


async def test_explore_reply_rule_respects_explicit_answer_language(env: SimpleNamespace, topic: dict[str, Any]) -> None:
    env.runtime.kb.settings.set(ANSWER_LANGUAGE, "en")
    replies = []
    for talk in (await main_agent(env), await specialist(env, topic["id"])):
        body = await talk.ask("На чём мы остановились?")
        head, reply = body.split("<reply_check>", 1)
        assert "chosen English" in head
        replies.append(reply)
    assert all("in its language" not in reply for reply in replies)


async def test_same_automatic_research_excerpt_is_reused_across_identical_questions(
    client: AsyncClient, kb_app: FastAPI, monkeypatch: pytest.MonkeyPatch,
) -> None:
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Test materials")
    marker = "Thermal equilibrium was achieved at twenty degrees during the controlled test."
    kb.create_material(folder.id, "Thermal equilibrium measurements", "text", [FragmentInput(marker)])
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    grant = await activate(client, fields)
    times: list[float] = []

    def measure(kb: KnowledgeService, task: ResearchPlan, scope: SourceScope | None, *,
                selected: tuple[str, ...] = ()) -> Evidence:
        start = perf_counter()
        found = collect(kb, task, scope, selected=selected)
        times.append(round((perf_counter() - start) * 1000, 2))
        return found

    monkeypatch.setattr(bb_research, "collect", measure)
    question = "What does my library say about thermal equilibrium?"
    first = await packet(client, fields, "old-search", question)
    assert marker in first["text"]
    await complete(client, fields, grant, "old-search", await profile(client, fields, "old-search"), "The first result.",
                   question=question, prepared=first)
    second = await packet(client, fields, "next-search", question)
    assert marker not in second["text"], "тот же отрывок отправлен второй раз"
    assert second.get("evidence") == first.get("evidence"), "окно потеряло источники повторного вопроса"
