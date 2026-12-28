# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Проверки: память и прошлые чаты через настоящий HTTP/MCP сервера (агент подставной)."""
from __future__ import annotations

from typing import Any

import httpx

from tests.knowledge.test_bb_chat_mcp import _binding, _control, _tuple, client  # noqa: F401
from tests.knowledge.test_bb_turn_receipts import _compose
from tests.knowledge.test_chat_history import _ask, _open, _rows
from tests.knowledge.test_chat_memory import _remember
from tests.knowledge.test_explore_agents import env as env  # noqa: F401
from tests.knowledge.test_explore_agents import main_agent, specialist  # noqa: F401
from tests.knowledge.test_explore_agents import topic as topic


async def test_a_secret_is_not_handed_to_another_chat(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    old, grant_old = await _open(client, "old")
    await _ask(client, old, grant_old, "q-1", "Мой пароль: hunter2secret, придумай получше",
               "Вместо password: hunter2secret возьмите фразу.")
    now, grant = await _open(client, "now")
    rows = await _rows(client, now, grant, "SELECT question, answer FROM exchanges WHERE chat_id='chat-old'")
    assert "hunter2secret" not in str(rows), rows


async def test_the_earlier_part_of_a_continued_conversation_is_not_another_chat(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    kb = kb_app.state.runtime.kb
    source, grant_old = await _open(client, "first")
    await _ask(client, source, grant_old, "q-1", "Скрипит тормоз велосипеда", "Зачистите колодки.")
    await _remember(kb, "chat-first", "Есть велосипед.", about="Скрипит тормоз велосипеда",
                    outcome="Помогла зачистка колодок")
    binding = (await client.get("/kb/internal/bb/bindings/chat-first", headers={
        "Authorization": "Bearer " + __import__("tests.conftest", fromlist=["TOKEN"]).TOKEN})).json()
    target = {**_tuple("chat-next", "thread-next"), "provider_id": "codex"}
    child = await _control(client, "bind", {
        **target, "scope": {"kind": "all"}, "parent_chat_id": "chat-first",
        "expected_parent_scope_revision": binding["scope_revision"], "continuation_version": "v1",
        "include_history": True, "model": "second", "continuation": True})
    assert child.is_success, child.text
    grant = (await _control(client, "activate", {**target, "request_id": "g2"})).json()
    text = (await _compose(client, target, "n-1", "Тормоз велосипеда опять скрипит")).json()["text"]
    rows = await _rows(client, target, grant, "SELECT chat_id, same_talk FROM chats")
    assert all(row["same_talk"] for row in rows) and "[chat_id chat-first]" not in text


async def test_what_me_already_says_is_not_told_twice(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    kb = kb_app.state.runtime.kb
    main = {"Authorization": "Bearer " + __import__("tests.conftest", fromlist=["TOKEN"]).TOKEN}
    view = (await client.get("/kb/me", headers=main)).json()
    made = await client.post("/kb/me/entries", headers=main, json={
        "text": "Кошку зовут Плюшка.", "area": "personal", "expected_revision": view["revision"]})
    assert made.status_code == 201, made.text
    old, grant_old = await _open(client, "old")
    await _ask(client, old, grant_old, "q-1", "Кошку зовут Плюшка.", "Запомню.")
    await _remember(kb, "chat-old", "Кошку зовут Плюшка.", about="Имя кошки")
    now, grant = await _open(client, "now")
    body = {**now, "request_id": "n-1", "input": {"text": "Привет"}, "defer_profile": True}
    reply = await _control(client, "compose", body)   # так делает приложение (chatProduct.compose)
    text = reply.json()["text"]
    released = await _control(client, "check-dispatch", {**now, "request_id": "n-1", "release_profile": True})
    me = released.json()["text"] if released.status_code == 200 else released.text
    assert (text + me).count("Кошку зовут Плюшка.") == 1


async def test_the_same_record_is_not_sent_with_every_message(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    kb = kb_app.state.runtime.kb
    old, grant_old = await _open(client, "old")
    await _ask(client, old, grant_old, "q-1", "Мою кошку зовут Плюшка", "Запомню.")
    await _remember(kb, "chat-old", "Кошку зовут Плюшка.", about="Как кормить кошку",
                    outcome="Помог сухой корм")
    now, grant = await _open(client, "now")
    sent = []
    for number in range(1, 11):
        text = (await _compose(client, now, f"n-{number}", "Ещё вопрос про кошку")).json()["text"]
        start = text.find("<skaz_memory_turn>")
        sent.append(text[start:text.find("</skaz_memory_turn>")] if start >= 0 else "")
        await _ask(client, now, grant, f"n-{number}", "Ещё вопрос про кошку", "Да.")
    assert sum(x.count("Кошку зовут Плюшка.") for x in sent) == 1


async def test_no_lookup_hint_without_the_tool(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    kb_app.state.runtime.kb.settings.set("chat_history_search", False)
    now, grant = await _open(client, "now")
    rules = grant["instructions"]
    assert "look it up" not in rules


async def test_the_agents_note_is_not_returned_as_the_users_words(env: Any, topic: dict[str, Any]) -> None:  # noqa: F811
    there = await specialist(env, topic["id"])
    talk = await main_agent(env)
    await talk.ask("Пойдём в тему про агентов")
    await talk.data("skaz_open_topic", topic_id=topic["id"], note="Владелец готовит доклад к марту.",
                    request="Пойдём в тему про агентов")
    card = (await env.client.get("/kb/explore/calls", params={"chat_id": talk.fields["chat_id"]})
            ).json()["items"][-1]
    await env.client.post(f"/kb/explore/calls/{card['id']}/take")
    await there.ask("Владелец готовит доклад к марту.")
    with env.runtime.kb.db.read() as connection:
        rows = [dict(r) for r in connection.execute(
            "SELECT e.chat_id, e.question, r.exchange_id IS NOT NULL AS not_for_memory FROM chat_exchanges e"
            " LEFT JOIN memory_read r ON r.exchange_id=e.id")]
    from skaz.knowledge.chats.history_sql import query_history
    from skaz.knowledge.store.database import KNOWLEDGE_DB_NAME
    kb = env.runtime.kb
    found = query_history(kb.data_dir / KNOWLEDGE_DB_NAME,
                          "SELECT chat_id, question FROM exchanges WHERE search MATCH 'доклад*'",
                          library_id=kb.view().library_id, current_chat_id=talk.fields["chat_id"])
    assert not found["rows"]
