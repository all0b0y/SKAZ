"""Готовые ответы проверяются по метке, без текста; выгрузка чата хранит то, что видит человек."""
from __future__ import annotations

import sqlite3
from typing import Any

import httpx

from skaz.knowledge.chats.history import chats_without_answers
from skaz.knowledge.mcp import bb_capabilities
from tests.knowledge.test_bb_chat_mcp import (
    CONTROL,
    MAIN,
    _binding,
    _control,
    _recording,
    _tuple,
    client,
)

__all__ = ["client"]
WORDS = "The first observation about entropy."


async def _shown(http: httpx.AsyncClient, fields: dict[str, Any], answers: list[dict[str, Any]],
                 known: list[dict[str, str]] | None = None) -> dict[str, Any]:
    response = await _control(
        http,
        "project-answer-parts",
        {**fields, "answers": answers, **({"known": known} if known is not None else {})},
    )
    assert response.status_code == 200, response.text
    return dict(response.json())


async def _two_answers(
    http: httpx.AsyncClient, kb_app: Any
) -> tuple[Any, dict[str, Any], str, list[dict[str, Any]], list[dict[str, str]]]:
    runtime = kb_app.state.runtime
    folder = runtime.kb.create_folder("Physics")
    lecture = _recording(runtime.kb, folder.id, "Lecture one", WORDS)
    fields = _tuple()
    await _binding(http, fields, {"kind": "all"})
    answers = [
        {"id": "cited", "text": f"Observed. ⟦m:{lecture}:1|{WORDS}⟧"},
        {"id": "plain", "text": "No sources here."},
    ]
    first = await _shown(http, fields, answers)
    known = [{"id": row["id"], "stamp": row["stamp"]} for row in first["answers"]]
    assert all(isinstance(row["stamp"], str) and row["stamp"] for row in known)
    return runtime, fields, lecture, answers, known


async def test_a_finished_answer_is_checked_by_its_stamp(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: Any
) -> None:
    _, fields, _, _, known = await _two_answers(client, kb_app)

    def again(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("the answer was projected again")

    monkeypatch.setattr(bb_capabilities, "project_answer", again)
    checked = await _shown(client, fields, [], known)
    assert checked == {"answers": [], "stale": []}


async def test_a_changed_source_makes_only_its_answer_stale(client: httpx.AsyncClient, kb_app: Any) -> None:
    _, fields, lecture, answers, known = await _two_answers(client, kb_app)
    renamed = await client.patch(f"/kb/materials/{lecture}", headers=MAIN, json={"title": "Lecture two"})
    assert renamed.status_code == 200, renamed.text
    checked = await _shown(client, fields, [], known)
    assert checked["stale"] == ["cited"]
    fresh = await _shown(client, fields, answers[:1], known[1:])
    assert "Lecture two" in str(fresh["answers"]) and fresh["stale"] == []


async def test_a_saved_answer_and_an_unknown_stamp_are_stale(client: httpx.AsyncClient, kb_app: Any) -> None:
    _, fields, _, answers, known = await _two_answers(client, kb_app)
    saved = await _control(client, "save-answer", {**fields, "message_id": "plain", "messages": [
        {"message_id": "question", "role": "user", "text": "Anything?"},
        {"message_id": "plain", "role": "assistant", "reply_to": "question", "text": answers[1]["text"]}]})
    assert saved.status_code == 200, saved.text
    checked = await _shown(client, fields, [], [*known, {"id": "other", "stamp": "made-up"}])
    assert checked["stale"] == ["plain", "other"]


async def test_a_stamp_of_another_chat_or_scope_does_not_count(
    client: httpx.AsyncClient, kb_app: Any
) -> None:
    runtime, fields, _, _, known = await _two_answers(client, kb_app)
    other = _tuple("chat-other", "thread-other")
    await _binding(client, other, {"kind": "all"})
    assert (await _shown(client, other, [], known))["stale"] == ["cited", "plain"]
    empty = runtime.kb.create_folder("Empty")
    bound = (await client.get(f"{CONTROL}/bindings/{fields['chat_id']}", headers=MAIN)).json()
    narrowed = await _control(client, "scope", {**fields, "scope": {"kind": "group", "folder_id": empty.id},
                                                "expected_scope_revision": bound["scope_revision"]})
    assert narrowed.status_code == 200, narrowed.text
    assert (await _shown(client, fields, [], known))["stale"] == ["cited", "plain"]


async def test_the_check_needs_something_to_check(client: httpx.AsyncClient, kb_app: Any) -> None:
    _, fields, _, _, _ = await _two_answers(client, kb_app)
    assert (
        await _control(client, "project-answer-parts", {**fields, "answers": [], "known": []})
    ).status_code == 422


def _talk(**answer: Any) -> list[dict[str, Any]]:
    return [
        {"message_id": "q", "role": "user", "text": "What does it mean?", "files": ["Contract.pdf"],
         "quotes": [{"source": "material", "id": "mat-1", "text": "a penalty of ten percent"}]},
        {"message_id": "a", "role": "assistant", "reply_to": "q", "text": "Half of the answer", **answer},
    ]


async def test_export_keeps_quotes_files_and_stopped_answers(client: httpx.AsyncClient, kb_app: Any) -> None:
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    done = (await _control(client, "export", {**fields, "messages": _talk()})).json()["content"]
    assert "Contract.pdf" in done and "a penalty of ten percent" in done
    assert "Answer stopped" not in done
    stopped = (await _control(client, "export", {**fields, "messages": _talk(state="cancelled")})).json()[
        "content"
    ]
    assert "Half of the answer" in stopped and "*Answer stopped.*" in stopped
    failed = (await _control(client, "export", {**fields, "messages": _talk(state="failed")})).json()[
        "content"
    ]
    assert "Half of the answer" in failed and "Answer interrupted" in failed


async def test_a_stopped_answer_is_not_saved_as_an_analysis(client: httpx.AsyncClient, kb_app: Any) -> None:
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    saved = await _control(client, "save-chat", {**fields, "messages": _talk(state="cancelled")})
    assert not saved.is_success


async def test_the_list_of_old_chats_can_be_continued(client: httpx.AsyncClient, kb_app: Any) -> None:
    runtime = kb_app.state.runtime
    for number in range(3):
        fields = _tuple(f"chat-{number}", f"thread-{number}")
        await _binding(client, fields, {"kind": "all"})
        with runtime.kb.db.write() as connection:
            _unread(connection, fields["chat_id"])
    async def listed(query: str = "") -> list[str]:
        response = await client.get(f"{CONTROL}/history{query}", headers=MAIN)
        assert response.status_code == 200, response.text
        return [row["chat_id"] for row in response.json()["chats"]]

    everything = await listed()
    assert len(everything) == 3
    assert await listed("?skip=2") == everything[2:]
    assert await listed("?skip=3") == []


def _unread(connection: sqlite3.Connection, chat_id: str) -> None:
    connection.execute("INSERT OR IGNORE INTO chat_history_unread (chat_id) VALUES (?)", (chat_id,))
    assert chats_without_answers(connection, _library(connection, chat_id), 10)


def _library(connection: sqlite3.Connection, chat_id: str) -> str:
    return str(
        connection.execute(
            "SELECT library_id FROM bb_chat_bindings WHERE chat_id = ?", (chat_id,)
        ).fetchone()[0]
    )
