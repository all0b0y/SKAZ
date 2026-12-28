"""Study: согласие на карточки из общих знаний, источник карточки, права чата при новом материале."""
from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from tests.knowledge.chat_support import connect
from tests.knowledge.test_bb_product_controls import _pending
from tests.knowledge.test_bb_study import CONTROL, _bound, _call, _mcp, _send, _tuple

ENTROPY = "мера беспорядка системы"
OWN = {"question": "Что такое TCP?", "answer": "Транспортный протокол", "basis": "agent"}


async def _decks(kb_app: Any) -> int:
    return len(kb_app.state.runtime.kb.page_repo.list_all(kind="deck"))


@pytest.mark.parametrize(("choice", "made"), [(0, 1), (1, 0)])
async def test_cards_from_own_knowledge_ask_first(
    kb_client: httpx.AsyncClient, kb_app: Any, choice: int, made: int
) -> None:
    await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по TCP")
    task = asyncio.create_task(_mcp(kb_client, grant, fields["thread_id"], "tools/call", {
        "name": "skaz_study_make_deck", "arguments": {"title": "TCP", "cards": [OWN]}}))
    try:
        card = await _pending(kb_client, f"{CONTROL}/product/{fields['chat_id']}", "question")
        assert await _decks(kb_app) == 0
        await kb_client.post(
            f"{CONTROL}/product/{fields['chat_id']}/{card['id']}/answer", json={"option_index": choice}
        )
        result = await asyncio.wait_for(task, 5)
        assert result["isError"] is (not made) and await _decks(kb_app) == made
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_cards_from_the_library_do_not_ask(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    cited = {"question": "Что такое энтропия?", "answer": "Мера беспорядка",
             "citations": [{"material_id": library.lecture, "seg": 1, "quote": ENTROPY}]}
    made = await asyncio.wait_for(_call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck",
                                        {"title": "Энтропия", "cards": [cited]}), 5)
    assert made["cards"] == 1


async def test_a_card_from_a_self_check_keeps_its_checked_source(
    kb_client: httpx.AsyncClient, kb_app: Any
) -> None:
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    cite = {"material_id": library.lecture, "seg": 1, "quote": ENTROPY}
    made = await _call(
        kb_client,
        grant,
        fields["thread_id"],
        "skaz_study_make_deck",
        {"title": "Энтропия", "cards": [{"question": "Первая?", "answer": "Да", "citations": [cite]}]},
    )
    path = f"/kb/paper/study/decks/{made['page_id']}/cards"
    for body in (
        {"question": "Что растёт в замкнутой системе?", "answer": "Энтропия", "citations": [cite]},
        {
            "question": "Откуда цитата?",
            "answer": "Ниоткуда",
            "citations": [{**cite, "quote": "таких слов в лекции нет"}],
        },
        {"question": "Своими словами?", "answer": "Да"},
    ):
        assert (await kb_client.post(path, json=body)).status_code == 204
    cards = {card["question"]: card for card in kb_app.state.runtime.kb_study.deck(made["page_id"])["cards"]}
    basis = {question: card["basis"] for question, card in cards.items()}
    assert basis == {
        "Первая?": "source",
        "Что растёт в замкнутой системе?": "source",
        "Откуда цитата?": "agent",
        "Своими словами?": "agent",
    }


async def test_the_same_self_check_card_is_kept_once(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    made = await _call(
        kb_client,
        grant,
        fields["thread_id"],
        "skaz_study_make_deck",
        {
            "title": "Энтропия",
            "cards": [
                {
                    "question": "Первая?",
                    "answer": "Да",
                    "citations": [{"material_id": library.lecture, "seg": 1, "quote": ENTROPY}],
                }
            ],
        },
    )
    path = f"/kb/paper/study/decks/{made['page_id']}/cards"
    for body in (
        {"question": "Вторая?", "answer": "Да"},
        {"question": " вторая? ", "answer": "Да"},
        {"question": "Вторая?", "answer": "Нет"},
    ):
        assert (await kb_client.post(path, json=body)).status_code == 204
    assert len(kb_app.state.runtime.kb_study.deck(made["page_id"])["cards"]) == 3


async def test_the_unclear_tool_names_the_place_that_exists(kb_app: Any) -> None:
    tools = {tool.name: tool for tool in kb_app.state.runtime.kb_bb_study_tools.tools()}
    said = tools["skaz_study_unclear"].description
    assert "under your answer" not in said and "Study" in said and "Clear now" in said


async def _open(http: httpx.AsyncClient, kb_app: Any) -> tuple[Any, dict[str, str], str, str, dict[str, Any]]:
    runtime = kb_app.state.runtime
    library = await connect(http, runtime)
    folder = runtime.kb.material_repo.get(library.lecture).folder_id
    fields = _tuple()
    bound = await http.post(
        f"{CONTROL}/bind", json={**fields, "scope": {"kind": "group", "folder_id": folder}}
    )
    assert bound.status_code == 200, bound.text
    composed = await http.post(
        f"{CONTROL}/compose", json={**fields, "request_id": "r1", "input": {"text": "Вопрос"}}
    )
    assert composed.status_code == 200, composed.text
    grant = (await http.post(f"{CONTROL}/activate", json={**fields, "request_id": "r1"})).json()
    return runtime, fields, folder, library.lecture, grant


async def _read(
    http: httpx.AsyncClient, fields: dict[str, str], grant: dict[str, Any], material: str
) -> tuple[int, str]:
    r = await http.post(
        f"/kb/mcp/bb/{fields['thread_id']}",
        headers={"Authorization": f"Bearer {grant['grant']}"},
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "skaz_get_fragment", "arguments": {"material_id": material, "seg": 1}},
        },
    )
    return r.status_code, r.text


async def test_a_new_material_waits_for_the_next_question(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    from skaz.knowledge.markdown.source import FragmentInput
    runtime, fields, folder, lecture, grant = await _open(kb_client, kb_app)
    later = runtime.kb.create_material(folder, "Later", "recording", [
        FragmentInput(text="WORDS ADDED LATER", start_ms=0, end_ms=1000)]).manifest.id
    status, text = await _read(kb_client, fields, grant, later)
    assert status == 200 and "WORDS ADDED LATER" not in text, "новый материал выдан посреди ответа"
    assert (await _read(kb_client, fields, grant, lecture))[0] == 200
    again = await kb_client.post(f"{CONTROL}/activate", json={**fields, "request_id": "r2"})
    status, text = await _read(kb_client, fields, again.json(), later)
    assert status == 200 and "WORDS ADDED LATER" in text


async def test_a_material_taken_out_of_the_folder_ends_the_access(
    kb_client: httpx.AsyncClient, kb_app: Any
) -> None:
    runtime, fields, _, lecture, grant = await _open(kb_client, kb_app)
    elsewhere = runtime.kb.create_folder("Elsewhere")
    runtime.kb.create_material(elsewhere.id, "Stays", "recording", [])
    moved = await kb_client.patch(f"/kb/materials/{lecture}", json={"folder_id": elsewhere.id})
    assert moved.status_code == 200, moved.text
    status, text = await _read(kb_client, fields, grant, lecture)
    assert status == 401 or ENTROPY not in text
    withheld = (
        await kb_client.post(f"{CONTROL}/turn-inputs", json={**fields, "request_ids": ["r1"]})
    ).json()["withheld"]
    assert withheld == ["r1"]
