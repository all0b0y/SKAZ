"""Обе дорожки вместе: метка готового ответа и источник вне Focus."""
from __future__ import annotations

from typing import Any

import httpx

from tests.knowledge.chat_audit_b.test_answers_and_export import _shown
from tests.knowledge.test_bb_chat_mcp import MAIN, _binding, _recording, _tuple, client

__all__ = ["client"]
WORDS = "The first observation about entropy."


async def _hidden(
    http: httpx.AsyncClient, kb_app: Any,
) -> tuple[Any, dict[str, Any], str, list[dict[str, Any]], list[dict[str, str]]]:
    kb = kb_app.state.runtime.kb
    inside, outside = (kb.create_folder(name) for name in ("Physics", "Private"))
    _recording(kb, inside.id, "Lecture one", WORDS)
    away = _recording(kb, outside.id, "Hidden lecture", WORDS)
    fields = _tuple()
    await _binding(http, fields, {"kind": "group", "folder_id": inside.id})
    answers = [{"id": "away", "text": f"Observed. ⟦m:{away}:1|{WORDS}⟧"}]
    first = await _shown(http, fields, answers)
    assert "out_of_focus" in str(first["answers"]) and "Hidden lecture" not in str(first)
    return kb, fields, away, answers, [{"id": row["id"], "stamp": row["stamp"]} for row in first["answers"]]


async def test_an_answer_with_a_hidden_source_keeps_its_stamp(client: httpx.AsyncClient, kb_app: Any) -> None:
    _, fields, away, _, known = await _hidden(client, kb_app)
    assert await _shown(client, fields, [], known) == {"answers": [], "stale": []}
    renamed = await client.patch(f"/kb/materials/{away}", headers=MAIN, json={"title": "Another title"})
    assert renamed.status_code == 200, renamed.text
    checked = await _shown(client, fields, [], known)
    assert checked["stale"] == [], "по метке видно, что скрытый источник правили"


async def test_a_deleted_hidden_source_makes_the_answer_stale(client: httpx.AsyncClient, kb_app: Any) -> None:
    _, fields, away, answers, known = await _hidden(client, kb_app)
    gone = await client.delete(f"/kb/materials/{away}", headers=MAIN)
    assert gone.is_success, gone.text
    assert (await _shown(client, fields, [], known))["stale"] == ["away"]
    fresh = await _shown(client, fields, answers)
    assert "out_of_focus" not in str(fresh) and "Hidden lecture" not in str(fresh)
