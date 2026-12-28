"""Карточка из вопроса ответа, когда колоды ещё нет: колода создаётся сразу с ней."""
from __future__ import annotations

from typing import Any

import httpx

from tests.knowledge.chat_audit.test_study_rules import ENTROPY
from tests.knowledge.chat_support import connect

PATH = "/kb/paper/study/decks"


async def test_a_card_from_a_chat_makes_its_deck(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    library = await connect(kb_client, kb_app.state.runtime)
    cite = {"material_id": library.lecture, "seg": 1}
    card = {
        "question": "Что измеряет энтропия?",
        "answer": "Беспорядок — см. лекцию",
        "citations": [{**cite, "quote": ENTROPY}],
    }
    made = await kb_client.post(PATH, json={"title": "Cards from chats", **card})
    assert made.status_code == 201, made.text
    assert made.json()["title"] == "Cards from chats"
    page_id = made.json()["page_id"]
    path = f"{PATH}/{page_id}/cards"
    for body in (
        card,
        {"question": "Вторая?", "answer": "Да", "citations": [cite]},
        {"question": "Третья?", "answer": "Нет"},
    ):
        assert (await kb_client.post(path, json=body)).status_code == 204
    cards = kb_app.state.runtime.kb_study.deck(page_id)["cards"]
    assert {row["question"]: row["basis"] for row in cards} == {
        "Что измеряет энтропия?": "source",
        "Вторая?": "source",
        "Третья?": "agent",
    }
    assert len(cards) == 3
    shelf = (await kb_client.get("/kb/paper/study/section", params={"section": "decks"})).json()
    assert [(row["page_id"], row["cards"]) for row in shelf if row["page_id"] == page_id] == [(page_id, 3)]


async def test_a_second_deck_of_the_same_name_does_not_replace_the_first(
    kb_client: httpx.AsyncClient, kb_app: Any
) -> None:
    await connect(kb_client, kb_app.state.runtime)
    made = [
        (
            await kb_client.post(
                PATH, json={"title": "Cards from chats", "question": f"Вопрос {n}?", "answer": "Да"}
            )
        ).json()
        for n in (1, 2)
    ]
    assert made[0]["page_id"] != made[1]["page_id"]
    for n, row in enumerate(made, 1):
        assert [card["question"] for card in kb_app.state.runtime.kb_study.deck(row["page_id"])["cards"]] == [
            f"Вопрос {n}?"
        ]


async def test_a_deck_needs_a_name_and_a_whole_card(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    await connect(kb_client, kb_app.state.runtime)
    for body in (
        {"title": " ", "question": "q", "answer": "a"},
        {"title": "T", "question": "", "answer": "a"},
        {"title": "T", "question": "q"},
        {"title": "T" * 201, "question": "q", "answer": "a"},
    ):
        refused = await kb_client.post(PATH, json=body)
        assert refused.status_code == 422, refused.text
