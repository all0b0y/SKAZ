"""Приёмка A7.0, поправки к A6: место на ответ, написание названий, вежливость, начало разговора."""

from __future__ import annotations

from typing import Any

import pytest

from skaz.knowledge.markdown.source import FragmentInput
from tests.knowledge.test_bb_chat_mcp import MAIN, _control, _tuple, client  # noqa: F401
from tests.knowledge.test_bb_turn_receipts import _compose
from tests.knowledge.test_chat_history import _ask, _open, _rows
from tests.knowledge.test_chat_memory import World, _remember, world  # noqa: F401

from .test_context_more import text_of
from .test_memory_more import filled, recalled

SPELLED = (
    ("node", "Обновить Node.js на сервере"), ("mail", "Не приходит email от банка"),
    ("dock", "Док-станция по USB-C не видит монитор"), ("gpt", "ChatGPT отвечает медленно"),
    ("words", "Нужен хороший словарь английского"), ("flat", "Новая квартира на Лесной"),
)


@pytest.mark.parametrize("free", [8_000, 40_000])
@pytest.mark.parametrize("given", ["open", "attached"])
async def test_the_answer_keeps_its_room(client, kb_app, free, given):  # noqa: F811
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Длинное")
    item = kb.create_material(
        folder.id,
        "Длинный отчёт",
        "text",
        [FragmentInput(f"Строка отчёта номер {n} про мост и дорогу к нему.") for n in range(2_000)],
    ).manifest.id
    chat, _ = await _open(client, "now")
    question = "Что в этом отчёте про мост?"
    text = await text_of(client, chat, "tight", question, available_tokens=free, given=(
        {"context": {"open_material_id": item}} if given == "open" else {"attachments": [item]}))
    left = free - len((text + question).encode())
    assert left >= min(16_384, free // 2), f"на ответ и вызовы осталось {left} из {free}"
    assert item in text


@pytest.mark.parametrize("question,chat", [
    ("nodejs не ставится", "node"), ("e-mail снова не пришёл", "mail"), ("Кабель usbc перегревается", "dock"),
    ("Chat GPT опять тормозит", "gpt"), ("chat-gpt опять тормозит", "gpt"),
])
def test_a_name_written_together_or_apart_is_the_same(ready, question, chat):
    filled(ready, SPELLED)
    assert chat in recalled(ready, question)


@pytest.mark.parametrize("question", ["Хороший вопрос, можно подробнее?", "А есть что-нибудь новое?"])
def test_a_word_of_praise_is_not_a_subject(ready, question):
    filled(ready, SPELLED)
    assert recalled(ready, question) == []


async def test_a_polite_reply_costs_no_call(world: World) -> None:  # noqa: F811
    for name, words in (
        ("a", "Понял, спасибо большое"),
        ("b", "Отлично!"),
        ("c", "Great, thank you so much"),
    ):
        world.chat(name, "2026-11-02", (words, "Пожалуйста."))
    await world.memory.tick()  # the model has no reply prepared: a call would fail
    assert world.memory.problem is None and world.memory.waiting() == 0


async def test_the_former_part_of_this_talk_can_be_read_and_is_not_another_chat(client, kb_app):  # noqa: F811
    first, grant = await _open(client, "first")
    await _ask(client, first, grant, "q-1", "Скрипит тормоз велосипеда", "Зачистите колодки.")
    await _remember(
        kb_app.state.runtime.kb,
        "chat-first",
        "Есть велосипед.",
        about="Скрипит тормоз велосипеда",
        outcome="Помогла зачистка колодок",
    )
    side, other = await _open(client, "side")
    await _ask(client, side, other, "s-1", "Как смазать цепь?", "Капните масло.")
    bound = (await client.get("/kb/internal/bb/bindings/chat-first", headers=MAIN)).json()
    target = {**_tuple("chat-next", "thread-next"), "provider_id": "codex"}
    child = await _control(client, "bind", {
        **target, "scope": {"kind": "all"}, "parent_chat_id": "chat-first", "continuation": True,
        "expected_parent_scope_revision": bound["scope_revision"], "continuation_version": "v1",
        "include_history": True})
    assert child.is_success, child.text
    new: dict[str, Any] = (await _control(client, "activate", {**target, "request_id": "g2"})).json()

    chats = await _rows(client, target, new, "SELECT chat_id, same_talk FROM chats ORDER BY chat_id")
    assert chats == [{"chat_id": "chat-first", "same_talk": 1}, {"chat_id": "chat-side", "same_talk": 0}]
    found = await _rows(client, target, new, "SELECT question, answer, same_talk FROM exchanges "
                                             "WHERE search MATCH 'тормоз*'")
    assert found == [
        {"question": "Скрипит тормоз велосипеда", "answer": "Зачистите колодки.", "same_talk": 1}
    ]
    assert await _rows(client, target, new, "SELECT chat_id FROM episodes") == []
    text = (await _compose(client, target, "n-1", "Тормоз велосипеда опять скрипит")).json()["text"]
    assert "[chat_id chat-first]" not in text
