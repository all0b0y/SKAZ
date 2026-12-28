"""Приёмка A6.7 и A6.8: что вспоминается, что читается в фоне."""
from __future__ import annotations

from datetime import timedelta
from typing import Any

import pytest

from skaz.knowledge.chats.history import record_question
from skaz.knowledge.memory.recall import memory_block
from tests.knowledge.test_bb_chat_mcp import MAIN, _control, _tuple, client  # noqa: F401
from tests.knowledge.test_bb_turn_receipts import _compose
from tests.knowledge.test_chat_history import _ask, _open, _rows
from tests.knowledge.test_chat_memory import World, _remember, world  # noqa: F401
from tests.knowledge.test_explore_agents import env as env
from tests.knowledge.test_explore_agents import specialist
from tests.knowledge.test_explore_agents import topic as topic

CHATS = (
    ("speech", "Темп речи на выступлении"),
    ("rust", "Rust ругается на два mut"),
    ("cat", "Кошка Плюшка не ест корм"),
    ("work", "Переписываю резюме для новой работы"),
    ("cors", "Проверить текст ошибки CORS в браузере"),
    ("week", "Расписание тренировок на неделю"),
    ("wifi", "Роутер Keenetic теряет Wi-Fi по вечерам"),
    ("ai", "Какие курсы по ИИ выбрать"),
    ("cpp", "Утечка памяти в программе на C++"),
    ("ci", "Сборка падает в CI"),
    ("engine", "Книга про то, как всё работает"),
)


def filled(kb: Any, chats: Any) -> None:
    with kb.db.write() as connection:
        for number, (name, about) in enumerate(chats, 1):
            stamp = f"2026-10-{number:02d}T10:00:00Z"
            connection.execute("INSERT INTO chat_threads(id,title,engine,created_at,updated_at) "
                               "VALUES (?,?,'codex','x','x')", (name, about))
            record_question(connection, name, name, stamp, about)
            row = connection.execute("SELECT id FROM chat_exchanges WHERE chat_id=?", (name,)).fetchone()
            connection.execute(
                "INSERT INTO memory_episodes(chat_id,exchange_id,happened_at,about,outcome,manner,words)"
                " VALUES (?,?,?,?,'','','')",
                (name, row[0], stamp, about),
            )


def recalled(kb: Any, question: str) -> list[str]:
    with kb.db.read() as connection:
        block = memory_block(
            connection, kb.view().library_id or "", "2026-12-27", question, whole=False, chat_id="now"
        )
    return [part.split("]")[0] for part in block.split("[chat_id ")[1:]]


@pytest.mark.parametrize(
    "question",
    [
        "а что там с тем?",
        "Сколько будет дважды два?",
        "Составь список покупок на неделю",
        "Как работает двигатель?",
        "Можешь проверить этот текст?",
        "Спасибо, теперь работает",
        "How does it work?",
    ],
)
def test_an_ordinary_word_is_not_a_subject(ready, question):
    filled(ready, CHATS)
    assert recalled(ready, question) == []


@pytest.mark.parametrize("question,chat", [
    ("wifi опять отваливается", "wifi"), ("Wi-Fi опять отваливается", "wifi"), ("Что там с ИИ?", "ai"),
    ("пишу на C++, помоги", "cpp"), ("Опять упал CI", "ci"), ("Плюшка снова отказывается от еды", "cat"),
    ("Keenetic перезагрузился", "wifi"), ("Мой темп речи слишком быстрый", "speech"),
])
def test_a_name_is_found_however_it_is_written(ready, question, chat):
    filled(ready, CHATS)
    assert chat in recalled(ready, question)


def test_of_many_records_the_newest_come_first(ready):
    filled(ready, [(f"p{n}", f"Плюшка, запись номер {n}") for n in range(1, 13)])
    assert recalled(ready, "а что там с Плюшкой?") == ["p12", "p11", "p10", "p9"]


async def test_a_continuation_without_history_sees_the_former_chat(client, kb_app):  # noqa: F811
    first, grant = await _open(client, "first")
    await _ask(client, first, grant, "q-1", "Скрипит тормоз велосипеда", "Зачистите колодки.")
    bound = (await client.get("/kb/internal/bb/bindings/chat-first", headers=MAIN)).json()
    target = {**_tuple("chat-next", "thread-next"), "provider_id": "codex"}
    child = await _control(client, "bind", {
        **target, "scope": {"kind": "all"}, "parent_chat_id": "chat-first", "continuation": True,
        "expected_parent_scope_revision": bound["scope_revision"], "continuation_version": "v1",
        "include_history": False})
    assert child.is_success, child.text
    new = (await _control(client, "activate", {**target, "request_id": "g2"})).json()
    assert [
        row["chat_id"]
        for row in await _rows(client, target, new, "SELECT chat_id FROM chats WHERE same_talk=0")
    ] == ["chat-first"]


async def test_me_is_not_repeated_by_a_later_question(client, kb_app):  # noqa: F811
    fact = "Кошку зовут Плюшка."
    view = (await client.get("/kb/me", headers=MAIN)).json()
    made = await client.post("/kb/me/entries", headers=MAIN, json={
        "text": fact, "area": "personal", "expected_revision": view["revision"]})
    assert made.status_code == 201, made.text
    old, grant = await _open(client, "old")
    await _ask(client, old, grant, "q-1", fact, "Запомню.")
    await _remember(kb_app.state.runtime.kb, "chat-old", fact, about="Имя кошки")
    now, new = await _open(client, "now")
    await _ask(client, now, new, "n-1", "Привет", "Привет.")
    text = (await _compose(client, now, "n-2", "Как зовут мою кошку Плюшку?", )).json()["text"]
    memory = text[text.find("<skaz_memory_turn>"):text.find("</skaz_memory_turn>")]
    assert fact not in memory


async def test_the_specialist_is_not_sent_to_look_up_chats(env: Any, topic: dict[str, Any]) -> None:
    talk = await specialist(env, topic["id"])
    await talk.ask("С чего начать?")
    assert "look it up" not in talk.rules


async def test_the_answer_to_an_agents_note_stays_searchable(env: Any, topic: dict[str, Any]) -> None:
    from skaz.knowledge.chats.history import record_answer
    from skaz.knowledge.chats.history_sql import query_history
    from skaz.knowledge.store.database import KNOWLEDGE_DB_NAME
    from tests.knowledge.test_explore_agents import main_agent

    there = await specialist(env, topic["id"])
    talk = await main_agent(env)
    note = "Владелец готовит доклад к марту."
    await talk.ask("Пойдём в тему про агентов")
    await talk.data("skaz_open_topic", topic_id=topic["id"], note=note, request="Пойдём в тему про агентов")
    card = (await env.client.get("/kb/explore/calls", params={"chat_id": talk.fields["chat_id"]})).json()[
        "items"
    ][-1]
    await env.client.post(f"/kb/explore/calls/{card['id']}/take")
    await there.ask(note)
    kb = env.runtime.kb
    with kb.db.write() as connection:
        key = connection.execute("SELECT request_id FROM chat_exchanges WHERE chat_id=? ORDER BY id DESC",
                                 (there.fields["chat_id"],)).fetchone()[0]
        record_answer(connection, there.fields["chat_id"], key, "Начните с обзора архитектур.")
    found = query_history(kb.data_dir / KNOWLEDGE_DB_NAME, "SELECT question, answer FROM exchanges "
                          "WHERE search MATCH 'архитектур*'", library_id=kb.view().library_id,
                          current_chat_id=talk.fields["chat_id"])
    assert [tuple(row) for row in found["rows"]] == [("", "Начните с обзора архитектур.")]


# -- фон ----------------------------------------------------------------------------------------
async def test_an_answer_being_written_is_not_read(world: World) -> None:  # noqa: F811
    world.now = world.now.replace(hour=12)
    with world.kb.db.write() as connection:
        connection.execute(
            "INSERT INTO chat_threads(id,title,engine,created_at,updated_at) VALUES ('a','a','codex','x','x')"
        )
        record_question(
            connection,
            "a",
            "q",
            (world.now - timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "Живу в Туле",
        )
    assert await world.memory.tick() is None


async def test_a_plain_thank_you_costs_no_call(world: World) -> None:  # noqa: F811
    for name, words in (("a", "Спасибо!"), ("b", "Привет"), ("c", "продолжай"), ("d", "Ок, thanks")):
        world.chat(name, "2026-11-02", (words, "Пожалуйста."))
    done = await world.memory.tick()  # the model has no reply prepared: a call would fail
    assert world.memory.problem is None and world.memory.waiting() == 0, (done, world.memory.problem)


async def test_a_thank_you_with_a_fact_is_read(world: World) -> None:  # noqa: F811
    world.chat("a", "2026-11-02", ("Спасибо! У меня аллергия на орехи", "Учту."), ("Спасибо", "Не за что."))
    world.model.replies.append({"episodes": [], "facts": []})
    assert await world.memory.tick() == "read"
    assert world.memory.waiting() == 0


async def test_the_pause_has_an_end_the_window_can_show(client, kb_app):  # noqa: F811
    memory = kb_app.state.runtime.kb_memory
    assert (await client.get("/kb/memory", headers=MAIN)).json()["next_try_at"] is None
    until = memory._clock() + timedelta(hours=4)
    memory._pause_until, memory.problem = until, "The model did not answer in time."
    shown = (await client.get("/kb/memory", headers=MAIN)).json()
    assert shown["problem"] and shown["next_try_at"].startswith(f"{until:%Y-%m-%dT%H:%M}")
    memory.retry()
    shown = (await client.get("/kb/memory", headers=MAIN)).json()
    assert shown["next_try_at"] is None and shown["problem"] is None
