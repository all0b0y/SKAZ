# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Проверки блока study через настоящий BB MCP (агент подставной). Каждый тест описывает верное поведение."""
from __future__ import annotations

import asyncio
import json

import pytest

from skaz.knowledge.study import plan as plan_module
from skaz.knowledge.study.checks import short_matches
from skaz.knowledge.study.plan import asks_at_once
from skaz.knowledge.study.wording import points_to_source
from tests.knowledge.chat_support import connect
from tests.knowledge.test_bb_product_controls import _pending
from tests.knowledge.test_bb_study import (
    AT_ONCE,
    CONTROL,
    OWN_WORDS,
    PLAN,
    _bound,
    _call,
    _mcp,
    _own_question,
    _planned,
    _send,
    _source_question,
    _tuple,
)


async def _scoped(client, fields, request_id, scope):
    r = await client.post(f"{CONTROL}/bind", json={**fields, "scope": scope})
    assert r.status_code == 200, r.text
    r = await client.post(f"{CONTROL}/activate", json={**fields, "request_id": request_id})
    assert r.status_code == 200, r.text
    return dict(r.json())


def _card(library, n=1):
    return {"question": f"Что такое энтропия, вариант {n}?", "answer": "Мера беспорядка",
            "citations": [{"material_id": library.lecture, "seg": 1, "quote": "мера беспорядка системы"}]}


async def test_01_deck_made_in_a_material_chat_can_be_read_and_shown(kb_client, kb_app):
    """Чат об одной лекции: сделали колоду, потом «покажи/прочитай колоду»."""
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _scoped(kb_client, fields, "g", {"kind": "material", "material_id": library.lecture})
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck",
                       {"title": "Энтропия", "cards": [_card(library)]})
    history = await _mcp(kb_client, grant, fields["thread_id"], "tools/call",
                         {"name": "skaz_study_past_questions", "arguments": {}})
    out = {}
    for name, args in (("skaz_study_read", {"page_id": made["page_id"]}),
                       ("skaz_study_show", {"page_ids": [made["page_id"]], "mode": "all"})):
        r = await _mcp(kb_client, grant, fields["thread_id"], "tools/call", {"name": name, "arguments": args})
        out[name] = (r["isError"], r["content"][0]["text"][:250])
    assert not any(err for err, _ in out.values()), out


async def test_02_deck_made_in_a_folder_chat_can_be_read(kb_client, kb_app):
    library = await connect(kb_client, kb_app.state.runtime)
    folder = kb_app.state.runtime.kb.material_repo.get(library.lecture).folder_id
    fields = _tuple()
    grant = await _scoped(kb_client, fields, "g", {"kind": "group", "folder_id": folder})
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck",
                       {"title": "Энтропия", "cards": [_card(library)]})
    r = await _mcp(kb_client, grant, fields["thread_id"], "tools/call",
                   {"name": "skaz_study_show", "arguments": {"page_ids": [made["page_id"]], "mode": "all"}})
    assert not r["isError"]


@pytest.mark.parametrize("reply", [
    {"text": "Только по лекции, без своих знаний."},
    {"text": "Make the test like this. Энтропия.\nTopics: A.\nQuestions: 2.\nTypes: one answer.\nAlso: only my materials, nothing from your own knowledge"},
])
async def test_03_changing_the_plan_to_materials_only_is_not_consent_for_own_knowledge(kb_client, kb_app, reply):
    await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай тест по энтропии, можно и из своих знаний")
    card, outcome = await _planned(kb_client, grant, fields, reply, knowledge=True)
    r = await _mcp(kb_client, grant, fields["thread_id"], "tools/call", {
        "name": "skaz_study_make_test", "arguments": {"title": "Энтропия", "questions": [_own_question()]}})
    assert r["isError"], "тест из общих знаний создан без карточки согласия после отказа словами"


async def test_04_an_ignored_plan_does_not_switch_the_plan_off_for_other_tests(kb_client, kb_app, monkeypatch):
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай тест по энтропии")
    monkeypatch.setattr(plan_module, "BB_WAIT_S", 0.05)
    waited = await _call(kb_client, grant, fields["thread_id"], "skaz_study_plan_test", PLAN)
    assert waited["status"] == "timed_out"
    await _send(kb_client, grant, fields, "r2", "Не надо тест. Что такое энергия Гиббса?")
    await _send(kb_client, grant, fields, "r3", "Теперь сделай тест по фазовым переходам")
    r = await _mcp(kb_client, grant, fields["thread_id"], "tools/call", {
        "name": "skaz_study_make_test",
        "arguments": {"title": "Фазовые переходы", "questions": [_source_question(library)]}})
    assert r["isError"], "другой тест создан без плана из-за старого отвергнутого плана"


async def test_05_a_format_slip_does_not_burn_the_knowledge_consent(kb_client, kb_app):
    await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", OWN_WORDS + " Сразу.")
    bad = _own_question() | {"wrong": []}
    product = f"{CONTROL}/product/{fields['chat_id']}"
    task = asyncio.create_task(_mcp(kb_client, grant, fields["thread_id"], "tools/call", {
        "name": "skaz_study_make_test", "arguments": {"title": "Аномалии", "questions": [bad]}}))
    card = await _pending(kb_client, product, "question")
    await kb_client.post(f"{product}/{card['id']}/answer", json={"option_index": 0})
    first = await asyncio.wait_for(task, 5)
    second = asyncio.create_task(_mcp(kb_client, grant, fields["thread_id"], "tools/call", {
        "name": "skaz_study_make_test", "arguments": {"title": "Аномалии", "questions": [_own_question()]}}))
    done, _ = await asyncio.wait({second}, timeout=2)
    if not done:
        card = await _pending(kb_client, product, "question")
        await kb_client.post(f"{product}/{card['id']}/answer", json={"option_index": 0})
    result = await asyncio.wait_for(second, 5)
    assert not result["isError"], "согласие сгорело на неудачном вызове, исправить в этом ходе нельзя"


async def test_06_one_malformed_question_does_not_reject_the_other_nine(kb_client, kb_app):
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", AT_ONCE)
    slips = {
        "seg как 'seg-1'": lambda q: q["citations"][0].update(seg="seg-1"),
        "answer вместо answers": lambda q: q.update(answer=q.pop("answers")[0]),
        "лишнее поле options": lambda q: q.update(options=["а", "б"]),
        "type multiple_choice": lambda q: q.update(type="multiple_choice"),
        "7 неверных вариантов": lambda q: q.update(wrong=[f"w{i}" for i in range(7)]),
    }
    report = {}
    for name, slip in slips.items():
        questions = [json.loads(json.dumps(_source_question(library))) for _ in range(10)]
        for n, q in enumerate(questions):
            q["question"] = f"Что такое энтропия, вариант {n}?"
        slip(questions[3])
        args = {"title": f"T {name}", "questions": questions}
        r = await _mcp(kb_client, grant, fields["thread_id"], "tools/call",
                       {"name": "skaz_study_make_test", "arguments": args})
        report[name] = (r["isError"], len(json.dumps(args, ensure_ascii=False)), r["content"][0]["text"][:400])
    for k, v in report.items():
        pass
    assert not any(v[0] for v in report.values()), "весь тест отвергнут из-за одного вопроса"


async def test_07_the_same_call_twice_makes_one_deck(kb_client, kb_app):
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    args = {"title": "Энтропия", "cards": [_card(library)]}
    a = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck", args)
    b = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck", args)
    pages = [p.title for p in kb_app.state.runtime.kb.page_repo.list_all(kind="deck")]
    assert len(pages) == 1, pages


async def test_08_the_approved_number_of_questions_is_kept(kb_client, kb_app):
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай тест по энтропии из 10 вопросов")
    await _planned(kb_client, grant, fields, {"option_index": 0}, count=10)
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test",
                       {"title": "Энтропия", "questions": [_source_question(library)]})
    assert made["questions"] == 1 and made["planned"] == 10, made


async def test_09_the_same_question_twice_is_dropped(kb_client, kb_app):
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", AT_ONCE)
    q = _source_question(library)
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_test",
                       {"title": "Дубли", "questions": [q, q, q]})
    deck = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck",
                       {"title": "Дубли карт", "cards": [_card(library), _card(library)]})
    assert made["questions"] == 1 and deck["cards"] == 1


@pytest.mark.parametrize("words", [
    "Сделай тест по энтропии, не показывай ответы до конца",
    "Make a test on what happens immediately after fertilization",
    "Make a test on entropy and don't ask trick questions",
    "Сделай тест по энтропии и не спрашивай про даты",
    "Сделай тест по теме «Сразу за порогом»",
    "Сделай тест, где ответ нужно дать сразу",
])
def test_11_words_about_the_content_do_not_skip_the_plan(words):
    assert asks_at_once(words) is False


@pytest.mark.parametrize("question", [
    "Which exons are retained in the transcript after splicing?",
    "Какие экзоны остаются в транскрипте после сплайсинга?",
    "What converts the electrical signal in a speaker into sound?",
    "What happens to a red blood cell on a slide in pure water?",
    "What does the source say about voltage when the current rises?",
    "Что лектин связывает на поверхности клетки?",
])
def test_12_ordinary_subject_questions_are_not_refused(question):
    assert points_to_source(question) is False


@pytest.mark.parametrize(("given", "answer", "right"), [
    ("1", "1,000 км", False), ("100 000", "100000", True),
    ("1 000", "1,000 км", True), ("1,5", "1.5", True), ("1500", "1,500", True), ("1,5", "1,500", False), ("0,5", "0,500", True), ("12,345.5", "12345.5", True),
])
def test_13_short_answers(given, answer, right):
    assert short_matches(given, [answer]) is right


async def test_14_unclear_tool_does_not_promise_a_button_the_chat_has_not(kb_app):
    tools = {t.name: t for t in kb_app.state.runtime.kb_bb_study_tools.tools()}
    assert "under your answer" not in tools["skaz_study_unclear"].description


async def test_15_a_self_check_card_with_cpp_text_can_be_added_to_a_deck(kb_client, kb_app):
    library = await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck",
                       {"title": "Энтропия", "cards": [_card(library)]})
    r = await kb_client.post(f"/kb/paper/study/decks/{made['page_id']}/cards", json={
        "question": "Что передаёт std::move?", "answer": "Право на ресурс — std::move приводит к rvalue."})
    ok = await kb_client.post(f"/kb/paper/study/decks/{made['page_id']}/cards", json={
        "question": "Что такое энтропия?", "answer": "Мера беспорядка — из лекции."})
    view = kb_app.state.runtime.kb_study.deck(made["page_id"])
    assert r.status_code == 204 and ok.status_code == 204
    [cpp] = [card for card in view["cards"] if "std" in card["question"]]
    assert "::" not in cpp["question"] + cpp["answer"] and "move" in cpp["question"] and "rvalue" in cpp["answer"]
    assert len(view["cards"]) == 3


async def test_16_late_plan_approval_is_not_asked_again(kb_client, kb_app, monkeypatch):
    await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _send(kb_client, grant, fields, "r1", "Сделай тест по аномалиям из своих знаний")
    monkeypatch.setattr(plan_module, "BB_WAIT_S", 0.05)
    waited = await _call(kb_client, grant, fields["thread_id"], "skaz_study_plan_test", PLAN | {"knowledge": True})
    assert waited["status"] == "timed_out"
    product = f"{CONTROL}/product/{fields['chat_id']}"
    cards = [c for c in (await kb_client.get(product, headers={"X-SKAZ-Main": "x"})).json().get("interactions", [])]
    from tests.knowledge.test_bb_product_controls import MAIN
    cards = (await kb_client.get(product, headers=MAIN)).json()["interactions"]
    card = next(c for c in cards if c["kind"] == "question")
    answered = await kb_client.post(f"{product}/{card['id']}/answer", json={"option_index": 0})
    await _send(kb_client, grant, fields, "r2", "Answer to the question: Make the test")
    task = asyncio.create_task(_mcp(kb_client, grant, fields["thread_id"], "tools/call", {
        "name": "skaz_study_make_test", "arguments": {"title": "Энтропия", "questions": [_own_question()]}}))
    done, _ = await asyncio.wait({task}, timeout=2)
    if not done:
        card = await _pending(kb_client, product, "question")
        task.cancel()
    else:
        pass
    assert done, "согласие спрошено второй раз"
