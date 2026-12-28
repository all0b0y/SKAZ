# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""«Непонятное» сверх 40, стоимость истории на большой библиотеке, согласие на общие знания словами."""
from __future__ import annotations

from skaz.knowledge.study.checks import allows_agent_knowledge
from tests.knowledge.chat_support import connect
from tests.knowledge.test_bb_study import _bound, _call, _send, _tuple


def _cards(library, start, n):
    return [{"question": f"Что такое энтропия, вариант {start + i}?", "answer": "Мера беспорядка",
             "citations": [{"material_id": library.lecture, "seg": 1, "quote": "мера беспорядка системы"}]}
            for i in range(n)]


async def test_01_all_marked_items_can_be_read(kb_client, kb_app):
    runtime = kb_app.state.runtime
    library = await connect(kb_client, runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck",
                       {"title": "Много", "cards": _cards(library, 0, 60)})
    ids = [c["id"] for c in runtime.kb_study.deck(made["page_id"])["cards"]]
    for card_id in ids[:55]:
        runtime.kb_study.mark(None, [card_id], "unclear", page_id=made["page_id"])
    got = await _call(kb_client, grant, fields["thread_id"], "skaz_study_unclear", {"limit": 100})
    assert got["total"] == 55, "агенту сказано, что всего помеченных меньше, и дальше страницы нет"
import pytest


@pytest.mark.parametrize("words", [
    "Карточки по TCP, можно из общих знаний",
    "Можешь использовать свои знания: сделай карточки по TCP", "Make flashcards about TCP from general knowledge",
])
def test_05_an_explicit_request_for_general_knowledge_cards_is_accepted(words):
    assert allows_agent_knowledge(words)
