# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Проверки: фоновое чтение чатов, вопрос без ответа, короткие названия, объёмы и время."""
from __future__ import annotations

from skaz.knowledge.chats.history import record_question
from tests.knowledge.test_chat_memory import World, world  # noqa: F401


async def test_a_stopped_last_answer_does_not_hold_the_chat_back(world: World) -> None:  # noqa: F811
    # вчера-сегодня: три хода, последний остановлен пользователем час назад; сейчас 09:00
    world.chat("a", "2026-12-01", ("Живу в Туле", "Ясно."))
    with world.kb.db.write() as c:
        record_question(c, "a", "stopped", "2026-12-01T07:00:00Z", "А теперь длинный рассказ")
    world.now = world.now.replace(day=1, hour=12)
    world.model.replies.append({"episodes": [], "facts": []})
    done = await world.memory.tick()
    with world.kb.db.read() as c:
        pass
    assert done == "read"


async def test_the_pause_message_goes_when_the_user_changes_the_model(world: World) -> None:  # noqa: F811
    world.chat("a", "2026-11-02", ("Живу в Туле", "Ясно."))
    world.model.replies.append("not json")
    assert await world.memory.tick() is None
    for n in range(4):  # ещё четыре неудачи: пауза 8 часов
        world.memory._pause_until = None
        world.model.replies.append("not json")
        await world.memory.tick()
    world.memory.retry()  # так делает PATCH /kb/memory при смене модели
    assert world.memory.problem is None, world.memory.problem
