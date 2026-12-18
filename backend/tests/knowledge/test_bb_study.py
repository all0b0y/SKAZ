"""Decks and tests made in a BB chat are Study items (owner, Dec 2026).

The packaged app's chats run through BB, so the BB MCP pool holds the study tools; a made deck or
test goes to Study at once, and its note comes back only to the chat that made it. Study items from
the agent's own knowledge are allowed only by the words of the message BB dispatched to the run.
"""
from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import httpx

from skaz.knowledge.agents.last_choice import LastChoice
from skaz.knowledge.study.checks import allows_agent_knowledge
from skaz.knowledge.study.tools import STUDY_TOOL_NAMES

from .chat_support import Library, connect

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


async def test_own_knowledge_items_follow_the_words_of_the_dispatched_message(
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
    early = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test", questions)
    assert early["questions"] == 1 and [item["question"] for item in early["dropped"]] == [2]

    dispatch = await kb_client.post(
        f"/kb/mcp/bb/{fields['thread_id']}/dispatch/req-own",
        headers={"Authorization": f"Bearer {grant['grant']}", "X-SKAZ-Dispatch-Key": grant["dispatch_key"]},
    )
    assert dispatch.status_code == 204, dispatch.text
    allowed = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test", questions)
    assert allowed["questions"] == 2 and allowed["dropped"] == []

    # Another message's words never carry over: a plain request is dispatched next.
    plain = {"text": "Сделай тест по лекции."}
    await kb_client.post(f"{CONTROL}/compose", json={**fields, "request_id": "req-plain", "input": plain})
    await kb_client.post(
        f"/kb/mcp/bb/{fields['thread_id']}/dispatch/req-plain",
        headers={"Authorization": f"Bearer {grant['grant']}", "X-SKAZ-Dispatch-Key": grant["dispatch_key"]},
    )
    later = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test", questions)
    assert later["questions"] == 1 and [item["question"] for item in later["dropped"]] == [2]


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
