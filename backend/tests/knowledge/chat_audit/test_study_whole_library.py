"""A5.0: инструменты учёбы работают в чате со всей библиотекой, а закрытый ход их не получает."""
from __future__ import annotations

from typing import Any

import pytest

from skaz.knowledge.markdown.source import FragmentInput
from tests.knowledge.chat_support import connect
from tests.knowledge.test_bb_study import CONTROL, _bound, _call, _mcp, _send, _tuple

from .test_study_study2 import _cards

READERS = ["skaz_study_unclear", "skaz_study_past_questions", "skaz_study_mistakes"]


async def _say(client: Any, grant: dict[str, Any], fields: dict[str, str], request: str) -> None:
    await _send(client, grant, fields, request, "Сделай карточки по лекции. Что я не понял?")


@pytest.mark.parametrize("name", READERS)
async def test_the_whole_library_is_not_an_ended_turn(kb_client: Any, kb_app: Any, name: str) -> None:
    await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _say(kb_client, grant, fields, "r1")
    got = await _call(kb_client, grant, fields["thread_id"], name, {})
    assert got["status"] == "ok" and got["total"] == 0 and "left_out" not in got


@pytest.mark.parametrize("name", READERS)
async def test_a_closed_turn_reads_nothing(kb_client: Any, kb_app: Any, name: str) -> None:
    await connect(kb_client, kb_app.state.runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _say(kb_client, grant, fields, "r1")
    closed = await kb_client.post(
        f"{CONTROL}/revoke", json={**fields, "activation_id": grant["activation_id"]}
    )
    assert closed.status_code == 204, closed.text
    reply = await kb_client.post(
        f"/kb/mcp/bb/{fields['thread_id']}", headers={"Authorization": f"Bearer {grant['grant']}"},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": {}}})
    assert reply.status_code == 401 or reply.json()["result"]["isError"]


async def test_a_narrow_chat_still_sees_only_its_own(kb_client: Any, kb_app: Any) -> None:
    runtime = kb_app.state.runtime
    library = await connect(kb_client, runtime)
    fields = _tuple()
    grant = await _bound(kb_client, fields, "g")
    await _say(kb_client, grant, fields, "r1")
    made = await _call(kb_client, grant, fields["thread_id"], "skaz_study_make_deck",
                       {"title": "Много", "cards": _cards(library, 0, 3)})
    for card in runtime.kb_study.deck(made["page_id"])["cards"]:
        runtime.kb_study.mark(None, [card["id"]], "unclear", page_id=made["page_id"])
    whole = await _call(kb_client, grant, fields["thread_id"], "skaz_study_unclear", {})
    assert whole["total"] == 3 and "left_out" not in whole

    other = runtime.kb.create_material("fld-inbox", "Чужой", "text", [FragmentInput("Другое.")]).manifest.id
    narrow = _tuple("chat-narrow", "thread-narrow")
    bound = await kb_client.post(f"{CONTROL}/bind", json={
        **narrow, "scope": {"kind": "material", "material_id": other}})
    assert bound.status_code == 200, bound.text
    active = await kb_client.post(f"{CONTROL}/activate", json={**narrow, "request_id": "g2"})
    await _say(kb_client, active.json(), narrow, "r2")
    seen = await _mcp(kb_client, active.json(), narrow["thread_id"], "tools/call",
                      {"name": "skaz_study_unclear", "arguments": {}})
    assert seen["isError"] is False
    assert "Энтропия" not in seen["content"][0]["text"]
