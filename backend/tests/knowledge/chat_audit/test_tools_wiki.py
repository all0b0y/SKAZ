# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
import asyncio
import json
from threading import Event

from tests.knowledge.chat_support import seed_library
from tests.knowledge.test_bb_chat_mcp import MAIN, _mcp, client  # noqa: F401
from tests.knowledge.test_bb_product_controls import _activate, _pending


def result(response):
    return json.loads(response.json()["result"]["content"][0]["text"])


async def edit(client, fields, token, page_id, operation, words):
    change = {"op": operation, "text": words}
    if operation == "replace":
        change["block_id"] = "c-e1"
    return await _mcp(client, token, fields["thread_id"], "tools/call", {
        "name": "skaz_wiki_edit_page", "arguments": {"page_id": page_id, "changes": [change]},
    })


async def test_two_chats_cannot_apply_outdated_preview(client, kb_app):
    library = seed_library(kb_app.state.runtime.kb)
    left, left_token, left_product = await _activate(client, "wiki-a")
    right, right_token, right_product = await _activate(client, "wiki-b")
    first = asyncio.create_task(edit(client, left, left_token, library.concept, "replace", "Первое изменение."))
    second = asyncio.create_task(edit(client, right, right_token, library.concept, "replace", "Second change."))
    try:
        a, b = await asyncio.gather(
            _pending(client, left_product, "wiki_edit"),
            _pending(client, right_product, "wiki_edit"),
        )
        assert a["wiki"]["changes"][0]["before"] == b["wiki"]["changes"][0]["before"]
        approved = await client.post(f"{left_product}/{a['id']}/decide", headers=MAIN, json={"decision": "allow"})
        assert approved.status_code == 204
        assert result(await asyncio.wait_for(first, 5))["status"] == "applied"
        approved = await client.post(f"{right_product}/{b['id']}/decide", headers=MAIN, json={"decision": "allow"})
        assert approved.status_code == 204
        after = result(await asyncio.wait_for(second, 5))
        page = await _mcp(client, right_token, right["thread_id"], "tools/call", {
            "name": "skaz_read_page", "arguments": {"page_id": library.concept},
        })
        current = page.json()["result"]["content"][0]["text"]
        assert after["status"] != "applied" and "Первое изменение." in current
    finally:
        for task in (first, second):
            task.cancel()
        await asyncio.gather(first, second, return_exceptions=True)


async def test_cancel_after_wiki_commit_preserves_undo(client, kb_app, monkeypatch):
    fields, token, product = await _activate(client, "wiki-cancel-write")
    runtime = kb_app.state.runtime
    committed, release = Event(), Event()
    real_apply = runtime.kb_wiki_edits._apply
    made = []

    def delayed_settlement(*args):
        value = real_apply(*args)
        made.append(value[0])
        committed.set()
        assert release.wait(3)
        return value

    monkeypatch.setattr(runtime.kb_wiki_edits, "_apply", delayed_settlement)
    task = asyncio.create_task(_mcp(client, token, fields["thread_id"], "tools/call", {
        "name": "skaz_wiki_create_page", "arguments": {
            "title": "Interrupted synthetic save", "kind": "concept", "blocks": [{"text": "A sample."}],
        },
    }))
    try:
        item = await _pending(client, product, "wiki_edit")
        response = await client.post(f"{product}/{item['id']}/decide", headers=MAIN, json={"decision": "allow"})
        assert response.status_code == 204
        assert await asyncio.to_thread(committed.wait, 2)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        assert runtime.kb.page_repo.get(made[0]) is not None
        stored = runtime.kb_permissions.get(item["id"])
        assert stored.applied and stored.undo
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_wiki_approval_can_show_all_submitted_changes(client):
    fields, token, product = await _activate(client, "wiki-preview")
    first = "Обычное подробное описание. " * 90 + "Конец первого абзаца."
    blocks = [{"text": first}] + [{"text": f"Полностью видимое изменение {i}."} for i in range(2, 22)]
    task = asyncio.create_task(_mcp(client, token, fields["thread_id"], "tools/call", {
        "name": "skaz_wiki_create_page", "arguments": {"title": "Пример показа", "kind": "concept", "blocks": blocks},
    }))
    try:
        item = await _pending(client, product, "wiki_edit")
        changes = item["wiki"]["changes"]
        assert len(changes) == len(blocks) and changes[0]["after"] == first.strip()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
