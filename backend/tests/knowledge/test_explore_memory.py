"""Explore and the memory of the chats: what the user says about themselves in a topic is remembered, what the
main agent wrote for them is not, and what was worked out in a topic stays in its dossier."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from skaz.knowledge.chats.history import record_answer
from skaz.knowledge.memory.service import ChatMemory
from skaz.knowledge.memory.store import current_facts
from tests.knowledge.test_chat_memory import Model
from tests.knowledge.test_explore_agents import env as env
from tests.knowledge.test_explore_agents import main_agent, specialist
from tests.knowledge.test_explore_agents import topic as topic

LATER = datetime.now(UTC) + timedelta(hours=1)
SAID = "Я преподаю физику в вечерней школе. Что из этого взять на урок?"


def _memory(env: Any) -> tuple[ChatMemory, Model]:
    model = Model()
    engines: Any = lambda: model  # noqa: E731
    return ChatMemory(env.runtime.kb, engines, clock=lambda: LATER), model


def _answer(env: Any, chat_id: str, text: str) -> None:
    with env.runtime.kb.db.write() as connection:
        for row in connection.execute("SELECT request_id FROM chat_exchanges WHERE chat_id = ?",
                                      (chat_id,)).fetchall():
            record_answer(connection, chat_id, row[0], text)


async def test_the_note_of_the_main_agent_is_never_taken_for_the_users_words(
    env: Any, topic: dict[str, Any]
) -> None:
    there = await specialist(env, topic["id"])
    talk = await main_agent(env)
    await talk.ask("Пойдём в тему про агентов")
    await talk.data("skaz_open_topic", topic_id=topic["id"], note="Владелец готовит доклад к марту.",
                    request="Пойдём в тему про агентов")
    card = (await env.client.get("/kb/explore/calls", params={"chat_id": talk.fields["chat_id"]})
            ).json()["items"][-1]
    await env.client.post(f"/kb/explore/calls/{card['id']}/take")
    await there.ask("Владелец готовит доклад к марту.")
    await there.ask(SAID)
    for chat in (there, talk):
        _answer(env, chat.fields["chat_id"], "Хорошо.")

    memory, model = _memory(env)
    model.replies.append({"episodes": [], "facts": []})
    assert await memory.tick() == "read"
    (asked,) = model.asked
    assert SAID in asked and "Пойдём в тему" in asked
    assert "доклад к марту" not in asked


async def test_a_topic_gives_facts_about_the_user_and_keeps_its_conclusions(
    env: Any, topic: dict[str, Any]
) -> None:
    there = await specialist(env, topic["id"])
    await there.ask(SAID)
    _answer(env, there.fields["chat_id"], "Берите опыт с двумя слоями.")
    memory, model = _memory(env)
    model.replies.append({
        "episodes": [{"chat": "C1", "about": "Разобрал опыт с двумя слоями для урока физики",
                      "outcome": "Решил взять опыт с двумя слоями", "manner": "", "words": ""}],
        "facts": [{"name": "N1", "message": "M1", "quote": "Я преподаю физику в вечерней школе",
                   "text": "Преподаёт физику в вечерней школе.", "kind": "fact", "ends": "", "always": False,
                   "known": "", "relation": "new", "words": ""}]})
    assert await memory.tick() == "read"
    with env.runtime.kb.db.read() as connection:
        library = env.runtime.kb.view().library_id
        assert [fact.text for fact in current_facts(connection, library, "2027-01-01")] == [
            "Преподаёт физику в вечерней школе."]
    # At the start of a chat, and when the question is about the very same thing.
    told = memory.block("another chat", "Какой опыт с двумя слоями показать на уроке физики?")
    assert "Преподаёт физику" in told
    assert "двумя слоями" not in told
