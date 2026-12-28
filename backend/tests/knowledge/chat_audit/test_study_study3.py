# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Проверки блока study через настоящий BB MCP (агент подставной). Каждый тест описывает верное поведение."""
from __future__ import annotations

import pytest

from tests.knowledge.chat_support import connect
from tests.knowledge.test_bb_study import (
    CONTROL,
    _send,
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


async def _rules_chat(client, rules):
    fields = _tuple()
    r = await client.post(f"{CONTROL}/bind", json={**fields, "scope": {"kind": "all"}, "search_rules": rules})
    assert r.status_code == 200, r.text
    r = await client.post(f"{CONTROL}/activate", json={**fields, "request_id": "g"})
    assert r.status_code == 200, r.text
    return fields, dict(r.json())


async def _raw(client, grant, fields, name, args):
    r = await client.post(f"/kb/mcp/bb/{fields['thread_id']}", headers={"Authorization": f"Bearer {grant['grant']}"},
        json={"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": name, "arguments": args}})
    return r.status_code, r.text[:300]


@pytest.mark.parametrize("label", ["materials", "folder"])
async def test_a_deck_of_this_chat_can_be_shown_under_a_narrowed_focus(kb_client, kb_app, label):
    library = await connect(kb_client, kb_app.state.runtime)
    folder = kb_app.state.runtime.kb.material_repo.get(library.lecture).folder_id
    rules = {"materials": {"mode": "materials"},
             "folder": {"mode": "materials", "sources_only": True, "sources": [folder]}}[label]
    fields, grant = await _rules_chat(kb_client, rules)
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    status, made = await _raw(kb_client, grant, fields, "skaz_study_make_deck", {"title": "Энтропия", "cards": [_card(library)]})
    page = kb_app.state.runtime.kb.page_repo.list_all(kind="deck")[0].id
    status, shown = await _raw(kb_client, grant, fields, "skaz_study_show", {"page_ids": [page], "mode": "all"})
    assert status == 200 and '"isError":false' in shown.replace(" ", ""), shown


async def test_a_wiki_focus_chat_keeps_its_tools_after_a_deck(kb_client, kb_app):
    await connect(kb_client, kb_app.state.runtime)
    fields, grant = await _rules_chat(kb_client, {"mode": "wiki"})
    await _send(kb_client, grant, fields, "r1", "Сделай карточки из своих знаний")
    status, made = await _raw(kb_client, grant, fields, "skaz_study_make_deck",
        {"title": "TCP", "cards": [{"question": "Что такое TCP?", "answer": "Транспортный протокол", "basis": "agent"}]})
    assert status == 200, made


async def test_group_chat_keeps_its_tools_after_making_a_deck(kb_client, kb_app):
    library = await connect(kb_client, kb_app.state.runtime)
    folder = kb_app.state.runtime.kb.material_repo.get(library.lecture).folder_id
    fields = _tuple()
    grant = await _scoped(kb_client, fields, "g", {"kind": "group", "folder_id": folder})
    await _send(kb_client, grant, fields, "r1", "Сделай карточки по лекции")
    status, made = await _raw(kb_client, grant, fields, "skaz_study_make_deck", {"title": "Энтропия", "cards": [_card(library)]})
    assert status == 200, made
