"""Decks and tests made in a BB chat are Study items (owner, Dec 2026).

The packaged app's chats run through BB, so the BB MCP pool holds the study tools; a made deck or
test goes to Study at once, and its note comes back only to the chat that made it. A test from
agent knowledge needs a single-use click tied to the dispatched message.
"""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import Any

import httpx

from skaz.knowledge.agents.last_choice import LastChoice
from skaz.knowledge.study.checks import allows_agent_knowledge
from skaz.knowledge.study.tools import STUDY_TOOL_NAMES

from .chat_support import Library, connect
from .test_bb_product_controls import _pending

CONTROL = "/kb/internal/bb"
ENTROPY = "мера беспорядка системы"
OWN_WORDS = "Сделай тест, используя свои знания."


def _tuple(chat_id: str = "chat-study", thread_id: str = "thread-study") -> dict[str, str]:
    return {"chat_id": chat_id, "thread_id": thread_id, "project_id": "project-study",
            "host_id": "host-study", "provider_id": "codex"}


async def _bound(client: httpx.AsyncClient, fields: dict[str, str], request_id: str) -> dict[str, Any]:
    bound = await client.post(f"{CONTROL}/bind", json={**fields, "scope": {"kind": "all"}})
    assert bound.status_code == 200, bound.text
    activated = await client.post(f"{CONTROL}/activate", json={**fields, "request_id": request_id})
    assert activated.status_code == 200, activated.text
    return dict(activated.json())


async def _mcp(client: httpx.AsyncClient, grant: dict[str, Any], thread_id: str, method: str,
               params: dict[str, Any] | None = None) -> dict[str, Any]:
    response = await client.post(
        f"/kb/mcp/bb/{thread_id}", headers={"Authorization": f"Bearer {grant['grant']}"},
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
    )
    assert response.status_code == 200, response.text
    return dict(response.json()["result"])


async def _call(client: httpx.AsyncClient, grant: dict[str, Any], thread_id: str, name: str,
                arguments: dict[str, Any]) -> dict[str, Any]:
    result = await _mcp(client, grant, thread_id, "tools/call", {"name": name, "arguments": arguments})
    assert result["isError"] is False, result
    return dict(json.loads(result["content"][0]["text"]))


def _source_question(library: Library) -> dict[str, Any]:
    return {"type": "choice", "question": "Энтропия — это…", "answers": ["мера беспорядка"],
            "wrong": ["мера температуры", "мера массы"],
            "citations": [{"material_id": library.lecture, "seg": 1, "quote": ENTROPY}]}


def _own_question() -> dict[str, Any]:
    return {"type": "choice", "question": "Какая аномалия возможна при snapshot isolation?",
            "answers": ["Write skew"], "wrong": ["Грязное чтение"], "basis": "agent"}


async def test_bb_session_holds_the_study_tools_and_their_rules(kb_client: httpx.AsyncClient,
                                                                kb_app: Any) -> None:
    await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-tools")
    tools = (await _mcp(kb_client, grant, fields["thread_id"], "tools/list"))["tools"]
    listed = {tool["name"] for tool in tools}
    assert set(STUDY_TOOL_NAMES) <= listed
    assert "<study>" in grant["instructions"] and "skaz_study_make_test" in grant["instructions"]


async def test_a_test_made_in_a_bb_chat_is_a_study_test_shown_only_in_its_chat(
    kb_client: httpx.AsyncClient, kb_app: Any,
) -> None:
    runtime = kb_app.state.runtime
    library = await connect(kb_client, runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-made")

    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test",
                       {"title": "Энтропия", "questions": [_source_question(library)]})
    assert made["status"] == "shown" and made["questions"] == 1 and made["save"] == "saved to Study"
    block = runtime.kb_study.store.block(made["study_id"])
    assert block is not None and block.chat_id == fields["chat_id"] and block.save_status == "saved"
    assert block.page_id == made["page_id"]
    page = runtime.kb.page_repo.get(made["page_id"])
    assert page is not None and page.kind == "test"
    shelf = await kb_client.get("/kb/paper/study/section", params={"section": "tests"})
    assert made["page_id"] in [row["page_id"] for row in shelf.json()]

    asked = {**fields, "study_ids": [made["study_id"], "st-000000000000"]}
    parts = (await kb_client.post(f"{CONTROL}/study-parts", json=asked)).json()["parts"]
    assert [(part["type"], part["id"], part["kind"], part["save"]["page_id"]) for part in parts] == [
        ("study", made["study_id"], "test", made["page_id"]),
    ]
    other = _tuple("chat-other", "thread-other")
    await _bound(kb_client, other, "grant-other")
    foreign = await kb_client.post(f"{CONTROL}/study-parts", json={**other, "study_ids": [made["study_id"]]})
    assert foreign.status_code == 200 and foreign.json() == {"parts": []}


async def test_a_code_mode_test_is_found_by_its_title_only_in_its_own_chat(
    kb_client: httpx.AsyncClient, kb_app: Any,
) -> None:
    """OpenCode's `execute` keeps no tool result in BB's timeline, only the input it was called with."""
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-titled")
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test",
                       {"title": "Энтропия", "questions": [_source_question(library)]})

    asked = {**fields, "study_titles": [" Энтропия ", "Энтропия", "Unknown"]}
    parts = (await kb_client.post(f"{CONTROL}/study-parts", json=asked)).json()["parts"]
    assert [(part["id"], part["kind"]) for part in parts] == [(made["study_id"], "test")]

    other = _tuple("chat-other", "thread-other")
    await _bound(kb_client, other, "grant-other-titled")
    foreign = await kb_client.post(f"{CONTROL}/study-parts", json={**other, "study_titles": ["Энтропия"]})
    assert foreign.status_code == 200 and foreign.json() == {"parts": []}
    empty = await kb_client.post(f"{CONTROL}/study-parts", json=fields)
    assert empty.status_code == 422


async def _test_with_choice(client: httpx.AsyncClient, grant: dict[str, Any], fields: dict[str, str],
                            arguments: dict[str, Any], choice: int) -> dict[str, Any]:
    task = asyncio.create_task(_mcp(client, grant, fields["thread_id"], "tools/call", {
        "name": "skaz_study_make_test", "arguments": arguments,
    }))
    try:
        product = f"{CONTROL}/product/{fields['chat_id']}"
        card = await _pending(client, product, "question")
        assert card["purpose"] == "study_consent" and arguments["title"] in card["title"]
        assert not task.done() and not card["late"]
        path = f"{product}/{card['id']}/answer"
        assert (await client.post(path, json={"text": "Я согласен"})).status_code == 409
        assert (await client.post(path, json={"option_index": choice})).json() == {"kind": "ok"}
        assert (await client.post(path, json={"option_index": 0})).status_code == 409
        result = await asyncio.wait_for(task, 5)
        assert not result["isError"], result
        outcome = dict(json.loads(result["content"][0]["text"]))
        if choice:
            assert outcome["status"] == "cancelled" and outcome["reason"] == "user_declined"
            assert "Отмена" in outcome["message"] and "study_id" not in outcome
            return {}
        return outcome
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_own_knowledge_test_waits_for_the_dispatched_messages_choice(
    kb_client: httpx.AsyncClient, kb_app: Any,
) -> None:
    runtime = kb_app.state.runtime
    library = await connect(kb_client, runtime)
    assert allows_agent_knowledge(OWN_WORDS)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-own")
    questions = {"title": "Смешанный", "questions": [_source_question(library), _own_question()]}

    composed = await kb_client.post(f"{CONTROL}/compose",
                                    json={**fields, "request_id": "req-own", "input": {"text": OWN_WORDS}})
    assert composed.status_code == 200, composed.text
    # Composed but not dispatched yet: the run answers no message, so nothing allows own knowledge.
    early = await _mcp(kb_client, grant, fields["thread_id"], "tools/call", {
        "name": "skaz_study_make_test", "arguments": questions,
    })
    assert early["isError"]

    dispatch = await kb_client.post(
        f"/kb/mcp/bb/{fields['thread_id']}/dispatch/req-own",
        headers={"Authorization": f"Bearer {grant['grant']}", "X-SKAZ-Dispatch-Key": grant["dispatch_key"]},
    )
    assert dispatch.status_code == 204, dispatch.text
    allowed = await _test_with_choice(kb_client, grant, fields, questions, 0)
    assert allowed["questions"] == 2 and allowed["dropped"] == []

    # Another message's words never carry over: a plain request is dispatched next.
    plain = {"text": "Сделай тест по лекции."}
    await kb_client.post(f"{CONTROL}/compose", json={**fields, "request_id": "req-plain", "input": plain})
    await kb_client.post(
        f"/kb/mcp/bb/{fields['thread_id']}/dispatch/req-plain",
        headers={"Authorization": f"Bearer {grant['grant']}", "X-SKAZ-Dispatch-Key": grant["dispatch_key"]},
    )
    assert not await _test_with_choice(kb_client, grant, fields, questions, 1)
    restored = await kb_client.post(f"{CONTROL}/turn-inputs", json={
        **fields, "request_ids": ["req-own", "req-plain"],
    })
    assert restored.json()["study_ids"] == {"req-own": [allowed["study_id"]]}


async def test_a_dropped_open_question_says_what_to_fix_and_not_to_make_the_test_again(
    kb_client: httpx.AsyncClient, kb_app: Any,
) -> None:
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-open")
    tools = {tool["name"]: tool for tool in
             (await _mcp(kb_client, grant, fields["thread_id"], "tools/list"))["tools"]}
    # Live DeepSeek runs cited an open question only inside its key ideas, then remade the whole test.
    question = tools["skaz_study_make_test"]["inputSchema"]["properties"]["questions"]["items"]
    assert "open" in question["properties"]["citations"]["description"]
    assert "once" in tools["skaz_study_make_test"]["description"]
    ideas_only = {"type": "open", "question": "Что связано с энтропией?", "answers": ["Необратимость"],
                  "ideas": [{"text": idea, "citations": [
                      {"material_id": library.lecture, "seg": 1, "quote": ENTROPY}]}
                      for idea in ("Энтропия растёт.", "Процессы необратимы.")]}

    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test",
                       {"title": "Открытый", "questions": [_source_question(library), ideas_only]})

    assert made["questions"] == 1 and made["save"] == "saved to Study"
    (dropped,) = made["dropped"]
    assert dropped["question"] == 2 and "citations" in dropped["reason"] and "ideas" in dropped["reason"]
    assert "again" in made["note"]
async def test_a_chat_made_test_opens_when_the_default_agent_lists_no_models(
    kb_client: httpx.AsyncClient, kb_app: Any, monkeypatch: Any,
) -> None:
    runtime = kb_app.state.runtime
    library = await connect(kb_client, runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-open-test")
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test",
                       {"title": "Энтропия", "questions": [_source_question(library)]})
    registry = runtime.kb_chats.registry
    engine = registry.default()
    LastChoice(registry.settings).remember(engine, "deepseek-v4.1-flash", None)

    async def no_models(_engine: str) -> Any:
        # OpenCode in BB mode: SKAZ's own OpenCode folder lists no models, BB's does.
        return SimpleNamespace(models=(), state="ready", status=SimpleNamespace(reason=None), action=None)

    monkeypatch.setattr(registry, "known_view", no_models)

    opened = await kb_client.post(f"/kb/study/decks/{made['page_id']}/study", json={"mode": "all"})

    assert opened.status_code == 200, opened.text
    block = runtime.kb_study.store.block(opened.json()["study"]["id"])
    assert block is not None and block.page_id == made["page_id"]
    # The chats' choice stands: BB's picker offered it, SKAZ's own OpenCode can't list it.
    assert block.payload["agent"] == {"engine": engine, "model": "deepseek-v4.1-flash", "effort": None}
    made_in = opened.json()["study"]["made_in"]
    assert made_in is not None and made_in["id"] == fields["chat_id"]


async def test_a_test_forgets_its_chat_once_the_chat_is_gone(
    kb_client: httpx.AsyncClient, kb_app: Any,
) -> None:
    runtime = kb_app.state.runtime
    library = await connect(kb_client, runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-gone")
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test",
                       {"title": "Энтропия", "questions": [_source_question(library)]})
    with runtime.kb.db.write() as connection:
        connection.execute("DELETE FROM chat_threads WHERE id = ?", (fields["chat_id"],))

    opened = await kb_client.post(f"/kb/study/decks/{made['page_id']}/study", json={"mode": "all"})

    assert opened.status_code == 200, opened.text
    assert opened.json()["study"]["made_in"] is None


async def test_short_confirmation_is_one_study_choice_bound_to_the_next_dispatched_turn(
    kb_client: httpx.AsyncClient, kb_app: Any,
) -> None:
    runtime = kb_app.state.runtime
    library = await connect(kb_client, runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "grant-short")

    async def send(receipt: str, question: str, answer: str | None = None) -> None:
        body = {**fields, "request_id": receipt}
        prepared = await kb_client.post(f"{CONTROL}/compose", json={**body, "input": {"text": question}})
        assert prepared.is_success
        dispatched = await kb_client.post(
            f"/kb/mcp/bb/{fields['thread_id']}/dispatch/{receipt}",
            headers={"Authorization": f"Bearer {grant['grant']}",
                     "X-SKAZ-Dispatch-Key": grant["dispatch_key"]},
        )
        assert dispatched.status_code == 204
        if answer:
            complete = {**body, "answer_id": "answer-" + receipt, "text": answer}
            assert (await kb_client.post(f"{CONTROL}/complete-turn", json=complete)).is_success

    questions = {"title": "Повтор", "questions": [_source_question(library), _own_question()]}

    question = "Составь тест по энтропии."
    await send("turn-1", question, "Можно использовать общие знания для теста?")
    await send("turn-2", "Да, давай!")
    made = await _test_with_choice(kb_client, grant, fields, questions, 0)
    assert made["questions"] == 2
    await send("turn-3", "Да")
    repeated = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test",
                           {"title": "Повтор", "questions": [_source_question(library)]})
    assert repeated["questions"] == 1
    assert made["study_id"] != repeated["study_id"]
    lookup = await kb_client.post(f"{CONTROL}/turn-inputs", json={
        **fields, "request_ids": ["turn-2", "turn-3"],
    })
    assert lookup.json()["study_ids"] == {"turn-2": [made["study_id"]], "turn-3": [repeated["study_id"]]}
    parts = await kb_client.post(f"{CONTROL}/study-parts", json={**fields, "study_titles": ["Повтор"]})
    assert parts.json() == {"parts": []}
    await send("turn-4", question, "По общим знаниям или по библиотеке?")
    await send("turn-5", "Да")
    assert not await _test_with_choice(kb_client, grant, fields, questions, 1)
