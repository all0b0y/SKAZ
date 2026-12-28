"""BB questions use the same MCP, decision feed and main-only routes as the desktop."""
from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from .test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401
from .test_bb_product_controls import _activate, _pending


async def _ask(http: httpx.AsyncClient, token: str, thread: str, count: int = 2) -> dict[str, Any]:
    response = await _mcp(http, token, thread, "tools/call", {
        "name": "skaz_ask_user", "arguments": {
            "question": "Which version?", "recommended_index": 1,
            "options": [{"label": label} for label in ("First", "Second", "Third", "Fourth")[:count]],
        },
    })
    return dict(response.json()["result"])


@pytest.mark.parametrize(("count", "choice", "answer"), [
    (2, {"option_index": 0}, "Second"),
    (4, {"text": "My own version"}, "My own version"),
])
async def test_bb_question_is_bound_and_updates_the_feed(
    client: httpx.AsyncClient, count: int, choice: dict[str, Any], answer: str,  # noqa: F811
) -> None:
    fields = {**_tuple(), "provider_id": "codex"}
    await _binding(client, fields, {"kind": "all"})
    activation = (await _control(client, "activate", {**fields, "request_id": "ask"})).json()
    token = activation["grant"]
    listed = await _mcp(client, token, fields["thread_id"], "tools/list")
    assert "skaz_ask_user" in {t["name"] for t in listed.json()["result"]["tools"]}
    assert "skaz_ask_user" in activation["instructions"]
    product = f"{CONTROL}/product/{fields['chat_id']}"
    updates = f"{product}/changes"
    cursor = (await client.get(updates, headers=MAIN)).json()["cursor"]
    task = asyncio.create_task(_ask(client, token, fields["thread_id"], count))
    try:
        changed = await asyncio.wait_for(client.get(updates, params={"after": cursor}, headers=MAIN), 4)
        assert changed.json()["changed"]
        item = await _pending(client, product, "question")
        [question] = item["questions"]
        assert not item["late"] and question["prompt"] == "Which version?"
        assert len(question["options"]) == count and question["options"][0]["label"] == "Second"
        assert question["allowFreeText"] and not question["multiSelect"]
        duplicate = await asyncio.wait_for(_ask(client, token, fields["thread_id"]), 2)
        assert duplicate["isError"]
        _, _, other = await _activate(client, "other")
        path = f"{product}/{item['id']}/answer"
        assert (await client.post(path, json=choice)).status_code == 401
        for prefix in (other, "/kb/questions"):
            denied = await client.post(f"{prefix}/{item['id']}/answer", headers=MAIN, json=choice)
            assert denied.status_code == 404
        assert (await client.post(path, headers=MAIN, json={"option_index": count})).status_code == 422
        assert (await client.post(path, headers=MAIN, json=choice)).json() == {"kind": "ok"}
        result = await asyncio.wait_for(task, 2)
        assert json.loads(result["content"][0]["text"]) == {"status": "answered", "answer": answer}
        assert (await client.post(path, headers=MAIN, json=choice)).status_code == 409
        [done] = (await client.get(product, headers=MAIN)).json()["interactions"]
        assert done["status"] == "answered" and done["answer"] == answer
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_bb_question_timeout_keeps_card_until_next_dispatch(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    monkeypatch.setattr("skaz.knowledge.permissions.ask_tool.BB_WAIT_S", 0.2, raising=False)
    fields, token, product = await _activate(client, "late")
    listed = await _mcp(client, token, fields["thread_id"], "tools/list")
    assert "skaz_ask_user" in {t["name"] for t in listed.json()["result"]["tools"]}
    task = asyncio.create_task(_ask(client, token, fields["thread_id"]))
    await _pending(client, product, "question")
    updates = f"{product}/changes"
    cursor = (await client.get(updates, headers=MAIN)).json()["cursor"]
    result = await asyncio.wait_for(task, 3)
    timed_out = json.loads(result["content"][0]["text"])
    assert timed_out["status"] == "timed_out" and "end this turn" in timed_out["message"].lower()
    assert not kb_app.state.runtime.kb_questions.waiting_in(fields["chat_id"])
    changed = await asyncio.wait_for(client.get(updates, params={"after": cursor}, headers=MAIN), 4)
    assert changed.json()["changed"]
    item = await _pending(client, product, "question")
    assert item["late"]
    path = f"{product}/{item['id']}/answer"
    answer = await client.post(path, headers=MAIN, json={"option_index": 1})
    late = answer.json()
    text = "Answer to the question: First"
    assert late == {"kind": "message", "text": text, "request_id": late["request_id"]}
    assert (await _pending(client, product, "question"))["late"]
    dispatch = await _control(client, "activate", {**fields, "request_id": "request-late",
                                                   "dispatch_message_id": "next-message"})
    assert dispatch.status_code == 200
    assert not any(record["status"] == "pending" for record in
                   (await client.get(product, headers=MAIN)).json()["interactions"])
    assert (await client.post(path, headers=MAIN, json={"text": "Replayed"})).status_code == 409


async def test_bb_scoped_question_cannot_accept_input_after_revocation(client: httpx.AsyncClient,  # noqa: F811
                                                                    kb_app: Any) -> None:
    folder = kb_app.state.runtime.kb.create_folder("Question scope")
    fields = _tuple()
    await _binding(client, fields, {"kind": "group", "folder_id": folder.id})
    activation = (await _control(client, "activate", {**fields, "request_id": "auth"})).json()
    assert "skaz_ask_user" in activation["instructions"]
    product = f"{CONTROL}/product/{fields['chat_id']}"
    task = asyncio.create_task(_ask(client, activation["grant"], fields["thread_id"]))
    try:
        item = await _pending(client, product, "question")
        revoked = await _control(client, "revoke", {**fields, "activation_id": activation["activation_id"]})
        assert revoked.status_code == 204
        path = f"{product}/{item['id']}/answer"
        assert (await client.post(path, headers=MAIN, json={"text": "Stale"})).status_code == 409
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
