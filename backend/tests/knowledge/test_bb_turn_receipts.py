"""Turn ownership, stale queues and structured input restoration through private BB routes."""
from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any

import httpx
import pytest

from .test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _packets, _tuple, client  # noqa: F401
from .test_bb_product_controls import _pending

FIRST = "Always use short answers."
SECOND = "Always use long answers."


@pytest.mark.parametrize(("words", "scope"), [
    ("Сохрани это только в этом чате", "this_chat"),
    ("Запомни мой формат во всех чатах", "all_chats"),
    ("Сохрани, но не во всех чатах", "choose"),
    ("Remember this, but not in all conversations", "choose"),
    ("Не в этом чате, а во всех чатах", "choose"),
    ("Во всех чатах? Не уверен", "choose"),
])
def test_scope_is_explicit_or_decided_by_user(words: str, scope: str) -> None:
    from skaz.knowledge.me.policy import destination

    assert destination(words, 0, len(words)) == scope


def test_study_uses_only_unequivocal_own_knowledge_questions() -> None:
    from skaz.knowledge.api.schemas_chats import KbMessageInput
    from skaz.knowledge.study.bb_choice import pending_choice

    request = KbMessageInput(text="Make flashcards for my exam", mentions=[], quotes=[], attachments=[])
    assert pending_choice(request, "May I use my own knowledge?") == "deck"
    assert pending_choice(request, "Can I use my knowledge?") == "deck"
    assert pending_choice(request, "May I use my own knowledge or search the web?") is None
    assert pending_choice(request, "May I use my own knowledge for a test?") is None
    assert pending_choice(request, "May I use my own knowledge and install a skill?") is None


async def _start(http: httpx.AsyncClient) -> tuple[dict[str, str], dict[str, Any], str]:
    fields = _tuple()
    await _binding(http, fields, {"kind": "all"})
    active = await _control(http, "activate", {**fields, "request_id": "grant"})
    return fields, active.json(), f"{CONTROL}/product/{fields['chat_id']}"


def _packet_hash(receipt: str, question: str, release: str, prefix: str = "") -> str:
    visible = hashlib.sha256(question.encode()).hexdigest()
    prepared = hashlib.sha256(prefix.encode()).hexdigest()
    data = json.dumps([receipt.lower(), visible, prepared, release],
                      ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


async def _dispatch(http: httpx.AsyncClient, fields: dict[str, str], grant: dict[str, Any],
                    receipt: str) -> httpx.Response:
    packet = _packets.get(http, {}).get((fields["chat_id"], receipt.lower()))
    return await http.post(f"/kb/mcp/bb/{fields['thread_id']}/dispatch/{receipt}", headers={
        "Authorization": "Bearer " + grant["grant"], "X-SKAZ-Dispatch-Key": grant["dispatch_key"],
        **({"X-SKAZ-Profile-Hash": _packet_hash(receipt, *packet)} if packet else {}),
    })


async def _compose(http: httpx.AsyncClient, fields: dict[str, str], receipt: str, text: str,
                   **more: Any) -> httpx.Response:
    return await _control(http, "compose", {**fields, "request_id": receipt, "input": {"text": text, **more}})


@pytest.mark.parametrize("personalization_off", [False, True])
@pytest.mark.parametrize(("request_text", "destination"), [
    ("Включи обратно Humanizer для моих ответов в чате", "Skills > Humanizer"),
    ("Отключи навык Редактор", "Tools > Skills"),
    ("Disable MCP for this workspace", "Tools > Connections"),
])
async def test_settings_have_a_manual_destination_without_a_memory_write(
    client: httpx.AsyncClient, request_text: str, destination: str, personalization_off: bool,  # noqa: F811
) -> None:
    fields, grant, product = await _start(client)
    if personalization_off:
        view = (await client.get("/kb/me", headers=MAIN)).json()
        assert (await client.put("/kb/me", headers=MAIN, json={
            "enabled": False, "expected_revision": view["revision"],
        })).is_success
    assert (await _compose(client, fields, "settings", request_text)).is_success
    assert (await _dispatch(client, fields, grant, "settings")).status_code == 204
    response = await asyncio.wait_for(_mcp(client, grant["grant"], fields["thread_id"], "tools/call", {
        "name": "skaz_me_edit", "arguments": {"text": request_text, "kind": "instruction"},
    }), 4)
    result = response.json()["result"]
    assert result["isError"]
    assert destination in result["content"][0]["text"]
    assert request_text not in str(result)
    assert not (await client.get(product, headers=MAIN)).json()["interactions"]


async def test_study_card_choice_is_bound_to_one_active_receipt(client: httpx.AsyncClient) -> None:  # noqa: F811
    from .test_bb_study import _own_question

    fields, grant, product = await _start(client)
    topic = ("Подготовь для меня короткий тест из трёх вопросов о моменте силы. "
             "Хочу ответить и увидеть свой результат. Теорию знаю, начнём сразу.")
    question = "Можно составить тест по моим общим знаниям, без материалов вашей библиотеки?"
    options = ["Да, составь по своим знаниям", "Нет, используй материалы библиотеки"]

    async def send(key: str) -> None:
        assert (await _compose(client, fields, key, topic)).is_success
        assert (await _dispatch(client, fields, grant, key)).status_code == 204

    async def call(name: str, args: dict[str, Any]) -> dict[str, Any]:
        result = await _mcp(client, grant["grant"], fields["thread_id"], "tools/call", {
            "name": name, "arguments": args,
        })
        return dict(result.json()["result"])

    async def answer(index: int) -> None:
        task = asyncio.create_task(call("skaz_ask_user", {
            "question": question, "recommended_index": 0,
            "options": [{"label": label} for label in options],
        }))
        try:
            item = await _pending(client, product, "question")
            assert item["purpose"] == "study_consent"
            assert item["id"].startswith("q-study-") and not item["late"]
            assert not item["questions"][0]["allowFreeText"]
            labels = [entry["label"] for entry in item["questions"][0]["options"]]
            assert labels == ["Я согласен", "Отмена"]
            replied = await client.post(f"{product}/{item['id']}/answer", headers=MAIN,
                                        json={"option_index": index})
            assert replied.json() == {"kind": "ok"}
            assert json.loads((await task)["content"][0]["text"])["answer"] == labels[index]
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    exercise = {"title": "Момент силы", "questions": [_own_question()]}
    await send("source-1")
    await answer(1)
    for _ in range(2):
        rejected = await call("skaz_study_make_test", exercise)
        assert not rejected["isError"]
        outcome = json.loads(rejected["content"][0]["text"])
        assert outcome["status"] == "cancelled" and outcome["reason"] == "user_declined"
        assert "Отмена" in outcome["message"] and "study_id" not in outcome
    await send("source-2")
    await answer(0)
    made = await call("skaz_study_make_test", exercise)
    assert not made["isError"], made
    assert json.loads(made["content"][0]["text"])["questions"] == 1
    # The same call again returns what was made. It creates nothing and asks nothing.
    again = await call("skaz_study_make_test", exercise)
    assert not again["isError"], again
    ids = [json.loads(reply["content"][0]["text"])["study_id"] for reply in (again, made)]
    assert ids[0] == ids[1]


@pytest.mark.parametrize("action", ["timeout", "cancel", "replace"])
async def test_study_consent_cannot_be_answered_late_or_from_a_new_turn(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch, action: str,  # noqa: F811
) -> None:
    from .test_bb_study import _own_question

    fields, grant, product = await _start(client)
    if action == "timeout":
        monkeypatch.setattr("skaz.knowledge.study.bb_consent.BB_WAIT_S", 0.35)
    assert (await _compose(client, fields, "original", "Сделай тест по своим знаниям, сразу.")).is_success
    assert (await _dispatch(client, fields, grant, "original")).status_code == 204
    task = asyncio.create_task(_mcp(client, grant["grant"], fields["thread_id"], "tools/call", {
        "name": "skaz_study_make_test",
        "arguments": {"title": "Quiz", "questions": [_own_question()]},
    }))
    try:
        item = await _pending(client, product, "question")
        path = f"{product}/{item['id']}/answer"
        assert item["purpose"] == "study_consent" and not task.done()
        if action == "replace":
            assert (await _compose(client, fields, "other", "Я согласен")).is_success
            assert (await _dispatch(client, fields, grant, "other")).status_code == 204
            assert (await client.post(path, headers=MAIN, json={"option_index": 0})).status_code == 409
        if action != "timeout":
            await kb_app.state.runtime.kb_questions.cancel_run(grant["activation_id"])
        result = await asyncio.wait_for(task, 5)
        assert result.json()["result"]["isError"]
        assert (await client.post(path, headers=MAIN, json={"option_index": 0})).status_code == 409
        [finished] = (await client.get(product, headers=MAIN)).json()["interactions"]
        assert finished["status"] == "cancelled" and not finished["late"]
        restored = await _control(client, "turn-inputs", {**fields, "request_ids": ["original", "other"]})
        assert not restored.json()["study_ids"]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize("choice", ["all_chats", "this_chat"])
async def test_me_pending_turn_is_bound_to_dispatch(
    client: httpx.AsyncClient, choice: str, kb_app: Any,  # noqa: F811
) -> None:
    fields, grant, product = await _start(client)
    assert (await _compose(client, fields, "turn-A", FIRST)).is_success
    assert (await _dispatch(client, fields, grant, "turn-a")).status_code == 204
    assert (await _compose(client, fields, "turn-b", SECOND)).is_success

    async def edit(text: str) -> dict[str, Any]:
        result = await _mcp(client, grant["grant"], fields["thread_id"], "tools/call", {
            "name": "skaz_me_edit", "arguments": {"text": text, "kind": "instruction"},
        })
        return dict(result.json()["result"])

    assert (await asyncio.wait_for(edit(SECOND), 2))["isError"]
    task = asyncio.create_task(edit(FIRST))
    try:
        row = await _pending(client, product, "me_edit")
        assert row["detail"] == FIRST and row["memory"] == {
            "scope": "choose", "kind": "instruction", "retention": "until_deleted",
        }
        path = f"{product}/{row['id']}/decide"
        assert (await client.post(path, headers=MAIN, json={"decision": "allow"})).status_code == 409
        assert (await client.post(path, headers=MAIN, json={
            "decision": "allow", "memoryScope": choice,
        })).status_code == 204
        assert json.loads((await task)["content"][0]["text"])["status"] == "saved"
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    other = _tuple("other-chat", "other-thread")
    await _binding(client, other, {"kind": "all"})
    own = await _compose(client, fields, "turn-c", "Describe ice")
    deferred = {**fields, "request_id": "deferred-before-undo"}
    held = await _control(client, "compose", {
        **deferred, "input": {"text": "Describe ice"}, "defer_profile": True,
    })
    assert held.is_success and FIRST not in held.text
    another = await _compose(client, other, "other", "Describe ice")
    assert FIRST in own.json()["text"]
    assert (FIRST in another.json()["text"]) == (choice == "all_chats")
    reader = kb_app.state.runtime.kb_bb_me.reader
    assert reader._prepared is not None
    assert (await client.post(f"{product}/{row['id']}/undo", headers=MAIN)).status_code == 204
    assert reader._prepared is None
    release = await _control(client, "check-dispatch", {**deferred, "release_profile": True})
    assert release.is_success and FIRST not in release.text
    assert (await _dispatch(client, fields, grant, "turn-c")).status_code == 409
    assert (await _control(client, "activate", {
        **fields, "request_id": "grant", "dispatch_message_id": "turn-c",
    })).status_code == 409
    assert FIRST not in (await _compose(client, fields, "turn-c", "Describe ice")).json()["text"]
    assert (await _dispatch(client, fields, grant, "turn-c")).status_code == 204


async def test_cancelled_queue_cannot_own_a_quote_or_replace_the_active_dispatch(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    fields, grant, product = await _start(client)
    assert (await _compose(client, fields, "turn-a", FIRST)).is_success
    assert (await _dispatch(client, fields, grant, "turn-a")).status_code == 204
    queued = {**fields, "request_id": "turn-b"}
    held = await _control(client, "compose", {**queued, "input": {"text": SECOND}, "defer_profile": True})
    assert held.is_success

    async def propose(text: str) -> dict[str, Any]:
        response = await _mcp(client, grant["grant"], fields["thread_id"], "tools/call", {
            "name": "skaz_me_edit", "arguments": {"text": text, "kind": "instruction"},
        })
        return dict(response.json()["result"])

    async def saved() -> dict[str, Any]:
        result = await _control(client, "turn-inputs", {**fields, "request_ids": ["turn-a", "turn-b"]})
        return dict(result.json()["inputs"])

    assert (await saved())["turn-b"]["text"] == SECOND
    assert (await asyncio.wait_for(propose(SECOND), 3))["isError"]
    wrong = await _control(client, "cancel-turn", {**queued, "thread_id": "not-this-thread"})
    assert wrong.status_code == 409
    assert (await saved())["turn-b"]["text"] == SECOND
    for key in ("TURN-B", "turn-b", "turn-a"):
        # A duplicate cancel is safe. A dispatch that already won the race is immutable.
        assert (await _control(client, "cancel-turn", {**fields, "request_id": key})).status_code == 204
    restored = await saved()
    assert list(restored) == ["turn-a"] and restored["turn-a"]["text"] == FIRST
    with kb_app.state.runtime.kb.db.read() as connection:
        rows = connection.execute("SELECT * FROM bb_chat_turn_inputs WHERE request_id='turn-b'").fetchall()
        assert SECOND not in repr([tuple(row) for row in rows])
    assert (await _control(client, "check-dispatch", {**queued, "release_profile": True})).status_code == 409
    assert (await _dispatch(client, fields, grant, "turn-b")).status_code == 409
    assert (await _compose(client, fields, "turn-b", SECOND)).status_code == 409
    assert (await asyncio.wait_for(propose(SECOND), 3))["isError"]
    other = _tuple("other-chat", "other-thread")
    await _binding(client, other, {"kind": "all"})
    active = await _control(client, "activate", {**other, "request_id": "grant-other"})
    assert (await _compose(client, other, "turn-b", SECOND)).is_success
    assert (await _dispatch(client, other, active.json(), "turn-b")).status_code == 204
    assert (await asyncio.wait_for(propose(SECOND), 3))["isError"]
    task = asyncio.create_task(propose(FIRST))
    try:
        item = await _pending(client, product, "me_edit")
        assert item["detail"] == FIRST
        result = await client.post(f"{product}/{item['id']}/decide", headers=MAIN, json={
            "decision": "allow", "memoryScope": "this_chat",
        })
        assert result.status_code == 204
        assert json.loads((await task)["content"][0]["text"])["status"] == "saved"
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    own = (await _compose(client, fields, "turn-c", "Describe ice")).json()["text"]
    assert FIRST in own and SECOND not in own
    assert FIRST not in (await _compose(client, other, "turn-c", "Describe ice")).json()["text"]


async def test_migrated_template_and_fact_in_reused_and_fresh_bb_chats(kb_config: Any) -> None:
    from skaz.app import create_app
    from skaz.knowledge.me.access import SECRETS_DIR
    from skaz.knowledge.me.store import MeStore
    from skaz.knowledge.me.vault import MeVault
    from skaz.secrets import MemorySecretStore

    marker = "My blue boat is named MERIDIAN-7429."
    procedure = "Check the document twice\nThen prepare a summary REEF-3964"
    legacy = MeStore(MeVault(kb_config.data_dir / SECRETS_DIR))
    legacy.update("profile", text=marker)
    legacy.create("Work routine", "After a review", procedure)
    application = create_app(kb_config, secret_store=MemorySecretStore(),
                             http_client=httpx.AsyncClient(transport=httpx.MockTransport(
                                 lambda _: httpx.Response(599))))
    runtime = application.state.runtime
    try:
        assert runtime.kb.connect(None).state == "ready"
        state = runtime.kb_me_graph.open()
        assert any(rows[-1].kind == "procedure" and rows[-1].text == procedure
                   for rows in state.entries.values())
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application),
                                     base_url="http://127.0.0.1") as http:
            original, active, _ = await _start(http)

            async def release(fields: dict[str, str], request_id: str, text: str) -> str:
                check = {**fields, "request_id": request_id}
                prepared = await _control(http, "compose", {
                    **check, "input": {"text": text}, "defer_profile": True,
                })
                assert prepared.is_success and "MERIDIAN-7429" not in prepared.text
                profile = await _control(http, "check-dispatch", {**check, "release_profile": True})
                assert profile.is_success
                return str(profile.json()["text"])

            named = "Use my work routine."
            first = await release(original, "earlier", named)
            assert marker in first and "REEF-3964" in first
            assert (await _dispatch(http, original, active, "earlier")).status_code == 204
            ordinary = await release(original, "ordinary", "Describe a queue.")
            assert marker in ordinary and "REEF-3964" not in ordinary
            view = (await http.get("/kb/me", headers=MAIN)).json()
            assert (await http.put("/kb/me", headers=MAIN, json={
                "enabled": False, "expected_revision": view["revision"],
            })).is_success
            assert (await _dispatch(http, original, active, "ordinary")).status_code == 409
            fresh = _tuple("fresh-chat", "fresh-thread")
            await _binding(http, fresh, {"kind": "all"})
            for fields in (original, fresh):
                current = await release(fields, "after-off", named)
                assert "MERIDIAN-7429" not in current and "REEF-3964" not in current
            # The earlier payload was already dispatched. This checks SKAZ's new input only.
            assert marker in first
    finally:
        await runtime.http.aclose()
        runtime.close()


async def test_turn_input_restores_only_user_input(client: httpx.AsyncClient) -> None:  # noqa: F811
    fields, grant, _ = await _start(client)
    assert (await _compose(client, fields, "turn-A", FIRST)).is_success
    assert (await _dispatch(client, fields, grant, "turn-a")).status_code == 204
    assert (await _compose(client, fields, "turn-A", SECOND)).status_code == 409
    request = {**fields, "request_ids": ["turn-A", "missing"]}
    assert (await _control(client, "turn-inputs", request)).json()["inputs"] == {
        "turn-A": {"text": FIRST, "text_only": False, "attachments": [], "quotes": [],
                   "mentions": [], "selection": None},
    }
    assert (await _control(client, "turn-inputs", {**request, "thread_id": "another"})).status_code == 409


async def test_turn_inputs_use_available_filenames_without_paths(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    from skaz.knowledge.permissions.search_rules import ChatRules

    from .test_bb_chat_mcp import _recording

    fields, _, _ = await _start(client)
    runtime = kb_app.state.runtime
    kb = runtime.kb
    folder = kb.create_folder("Receipts")
    source = _recording(kb, folder.id, "Source A", "First")
    other = _recording(kb, folder.id, "Lecture B", "Second")
    with kb.db.write() as connection:
        connection.execute("UPDATE materials SET origin = ? WHERE id = ?", (
            json.dumps({"type": "file", "file_name": "/private/test/Книга.pdf"}), source,
        ))
    assert (await _compose(client, fields, "docs", "Summarize", attachments=[source, other])).is_success
    request = {**fields, "request_ids": ["DOCS"]}
    restored = await _control(client, "turn-inputs", request)
    assert restored.json()["files"] == {"DOCS": [
        {"id": source, "name": "Книга.pdf"}, {"id": other, "name": "Lecture B"},
    ]}
    runtime.kb_search_rules.set_chat(fields["chat_id"], ChatRules(excluded=(source,)))
    restored = await _control(client, "turn-inputs", request)
    assert restored.json()["files"] == {"DOCS": [{"id": other, "name": "Lecture B"}]}


async def test_only_done_turns_teach_me_once(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    fields, grant, _ = await _start(client)
    graph = kb_app.state.runtime.kb_me_graph
    assert (await client.put("/kb/me/learning", headers=MAIN, json={
        "chat": True, "expected_revision": graph.open().revision,
    })).is_success

    async def deliver(key: str, text: str, answer: str) -> dict[str, str]:
        assert (await _compose(client, fields, key, text)).is_success
        assert (await _dispatch(client, fields, grant, key)).status_code == 204
        body = {**fields, "request_id": key, "answer_id": "ans-" + key, "text": answer}
        assert (await _control(client, "complete-turn", body)).status_code == 204
        return body

    body = await deliver("first", "Compare apples and oranges.", "| A | B |\n| --- | --- |\n| 1 | 2 |")
    assert (await _control(client, "complete-turn", body)).status_code == 204
    await deliver("next", "The table helped.", "OK")
    assert graph.open().replies.attempts["ans-first"].outcomes() == {"table": "confirmed"}
    assert (await _control(client, "complete-turn", {**body, "answer_id": "other"})).status_code == 409
    assert (await _compose(client, fields, "queued", "Compare these now.")).is_success
    assert (await _control(client, "complete-turn", {**body, "request_id": "queued"})).status_code == 409
    assert (await client.put("/kb/me/learning", headers=MAIN, json={
        "chat": False, "expected_revision": graph.open().revision,
    })).is_success
    await deliver("disabled", "Summarize.", "A long reply delivered while Chat Learning is disabled.")
    assert "ans-disabled" not in graph.open().replies.attempts


async def test_continuation_and_archive_are_atomic(client: httpx.AsyncClient) -> None:  # noqa: F811
    source = _tuple()
    origin = await _control(client, "bind", {**source, "scope": {"kind": "all"},
                                              "model": "first", "effort": "high"})
    old_grant = await _control(client, "activate", {**source, "request_id": "old-grant"})
    assert old_grant.is_success
    target = {**_tuple("next", "second-thread"), "provider_id": "codex"}
    request = {
        **target, "scope": {"kind": "all"}, "parent_chat_id": source["chat_id"],
        "expected_parent_scope_revision": origin.json()["scope_revision"], "continuation_version": "v1",
        "include_history": True, "model": "second", "effort": "low", "continuation": True,
    }
    child = await _control(client, "bind", request)
    assert child.is_success and child.json()["effort"] == "low"
    assert not (await _dispatch(client, source, old_grant.json(), "old-receipt")).is_success
    assert (await _control(client, "activate", {**source, "request_id": "new-grant"})).status_code == 409
    duplicate = await _control(client, "bind", {**request, "thread_id": "third", "chat_id": "more"})
    assert duplicate.status_code == 409
    parent = f"{CONTROL}/bindings/{source['chat_id']}"
    assert (await client.get(parent, headers=MAIN)).json()["continuation_leaf_id"] == "next"
    assert (await _control(client, "archive", target)).is_success
    assert (await client.get(parent, headers=MAIN)).json()["archived_at_ms"]
    assert (await _control(client, "restore", target)).is_success
    assert (await client.get(parent, headers=MAIN)).json()["archived_at_ms"] is None


async def test_preview_and_compose_share_exact_budget(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    from .test_bb_chat_mcp import _recording

    fields, _, _ = await _start(client)
    kb = kb_app.state.runtime.kb
    group = kb.create_folder("Context")
    refs = [
        {"type": "material", "title": str(index),
         "id": _recording(kb, group.id, str(index), f"MARKER-{index} " + "x" * 3400)}
        for index in range(20)
    ]
    attachment = _recording(kb, group.id, "Separate budget", "Attachment survives.")
    data = {"text": "Compare", "mentions": refs, "attachments": [attachment]}
    preview = await _control(client, "preview", {"chat_id": fields["chat_id"], "input": data})
    assert preview.is_success
    sources = preview.json()["sources"]
    assert all(s["state"] == "partial" and s["useful_chars"] > 0 for s in sources[:-1])
    assert sum(s["packet_chars"] + 2 for s in sources[:-1]) <= 48_000
    assert sources[-1]["state"] == "included"
    result = await _control(client, "compose", {**fields, "input": data})
    assert result.is_success
    text = result.json()["text"]
    assert "Attachment survives." in text
    for source in sources[:-1]:
        assert (refs[source["index"]]["id"] in text) == (source["state"] != "omitted")
    assert (await _control(client, "preview", {"input": data})).json() == preview.json()


async def test_bb_chat_mentions_need_authorized_visible_transcript(client: httpx.AsyncClient) -> None:  # noqa: F811
    fields, _, _ = await _start(client)
    other = _tuple("source-chat", "source-thread")
    await _binding(client, other, {"kind": "all"})
    data = {"text": "Summarize", "mentions": [{"id": "source-chat", "type": "chat", "title": "Source"}]}
    assert (await _control(client, "compose", {**fields, "input": data})).status_code == 409
    context = [{"chat_id": "source-chat", "messages": [
        {"role": "user", "message_id": "bb|receipt", "text": "SYNTHETIC-CODE"},
        {"role": "assistant", "message_id": "answer", "text": "It was recorded."},
    ], "truncated": True}]
    request = {**fields, "input": data, "chat_context": context}
    assert "SYNTHETIC-CODE" in (await _control(client, "compose", request)).json()["text"]
    assert (await _control(client, "archive", other)).is_success
    assert (await _control(client, "compose", request)).status_code == 409


async def test_preview_measures_clipping_independently_of_user_text(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    from .test_bb_chat_mcp import _recording

    fields, _, _ = await _start(client)
    kb = kb_app.state.runtime.kb
    group = kb.create_folder("Literal markers")
    material = _recording(kb, group.id, "Short", "…[continue reading: …[more fragments: …")
    data = {"text": "Open", "mentions": [{"type": "material", "id": material, "title": "Short"}],
            "attachments": [material]}
    preview = await _control(client, "preview", {"chat_id": fields["chat_id"], "input": data})
    assert [item["state"] for item in preview.json()["sources"]] == ["included", "included"]


async def test_deleted_source_keeps_position_without_recovering_text(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    from .test_bb_chat_mcp import _recording

    fields, _, _ = await _start(client)
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Reading group")
    quote = "This verified sentence must disappear with the reference."
    item = _recording(kb, folder.id, "Deleted title", quote)
    answer = f"Before ⟦m:{item}:1|{quote}⟧ after ⟦w:wp-111111111111⟧ and citeturn0search0."

    async def display() -> list[dict[str, Any]]:
        response = await _control(client, "project-answer-parts", {
            **fields, "answers": [{"id": "answer-cite", "text": answer}],
        })
        return list(response.json()["answers"][0]["parts"])

    assert (await display())[1]["citation"]["available"]
    assert (await client.delete(f"/kb/materials/{item}", headers=MAIN)).is_success
    for archived in (False, True):
        if archived:
            assert (await _control(client, "archive", fields)).is_success
        parts = await display()
        assert [item["type"] for item in parts] == ["text", "cite", "text"]
        citation = parts[1]["citation"]
        assert not citation["available"] and citation["deleted_at"]
        assert not citation["quote"] and not citation["material_title"]
        assert parts[2]["text"].count("[Web source unavailable]") == 2
        assert quote not in str(parts) and "turn0search" not in str(parts)
        exported = await _control(client, "export", {**fields, "messages": [
            {"role": "user", "message_id": "user", "text": "What?"},
            {"role": "assistant", "message_id": "answer-cite", "text": answer, "reply_to": "user"},
        ]})
        assert exported.is_success
        content = exported.json()["content"]
        assert citation["deleted_at"][:10] in content and "Deleted title" not in content
        assert quote not in content and "turn0search" not in content


def test_early_receipts_upgrade_without_inferring_study_consent() -> None:
    import sqlite3
    from contextlib import closing

    from skaz.knowledge.store.schema.bb_chat_bindings import _add_study_choice, _add_test_consent

    with closing(sqlite3.connect(":memory:")) as connection:
        connection.executescript(
            "CREATE TABLE bb_chat_turn_inputs(request_id TEXT);"
            "INSERT INTO bb_chat_turn_inputs VALUES ('queued');"
            "CREATE TABLE bb_chat_continuations(parent_chat_id TEXT);"
        )
        _add_study_choice(connection)
        _add_study_choice(connection)
        _add_test_consent(connection)
        _add_test_consent(connection)
        assert connection.execute("SELECT * FROM bb_chat_turn_inputs").fetchall() == [
            ("queued", "", None, None, None),
        ]


def test_compact_canvas_catalog_preserves_every_component_and_reference() -> None:
    from skaz.knowledge.answer_blocks import canvas

    compact = canvas.catalog()
    assert set(compact["components"]) == set(canvas.COMPONENTS)
    original: dict[str, Any] = {}
    for name, model in canvas.COMPONENTS.items():
        schema = canvas._untitled(model.model_json_schema(by_alias=True))
        original[name] = schema
        assert compact["components"][name] == {key: val for key, val in schema.items() if key != "$defs"}
        assert all(compact["$defs"][key] == val for key, val in schema.get("$defs", {}).items())
    encoded = json.dumps(compact, separators=(",", ":"), ensure_ascii=False)
    assert encoded.count('"KbCanvasDataPath":') == 1
    assert encoded.count('"KbCanvasCall":') == 1
    assert len(encoded) < len(json.dumps(original, separators=(",", ":"), ensure_ascii=False)) - 5000


@pytest.mark.parametrize("count", [32, 33, 49, 50, 51])
async def test_source_lists_use_the_same_bound(
    client: httpx.AsyncClient, kb_app: Any, count: int,  # noqa: F811
) -> None:
    from .test_bb_chat_mcp import _recording

    fields, _, _ = await _start(client)
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Counts")
    source = _recording(kb, folder.id, "Fixture", "Repeated excerpt for the list limit.")
    data = {
        "text": "Compare",
        "mentions": [{"type": "material", "title": "Fixture", "id": source}] * count,
        "attachments": [source] * count,
        "quotes": [{"source": "material", "id": source, "seg": 1, "text": "Repeated excerpt"}] * count,
    }
    preview = await _control(client, "preview", {"chat_id": fields["chat_id"], "input": data})
    result = await _control(client, "compose", {**fields, "input": data})
    assert preview.status_code == result.status_code == (200 if count <= 50 else 422)
    if count <= 50:
        assert len(preview.json()["sources"]) == count * 3


@pytest.mark.parametrize("action", ["forget", "off"])
async def test_queued_memory_is_revoked_before_manual_or_automatic_delivery(
    client: httpx.AsyncClient, action: str,  # noqa: F811
) -> None:
    fields, grant, _ = await _start(client)
    me = (await client.get("/kb/me", headers=MAIN)).json()
    profile = await client.post("/kb/me/entries", headers=MAIN, json={
        "text": FIRST, "area": "chat", "expected_revision": me["revision"],
    })
    queued = await _compose(client, fields, "queued", "How does a motor work?")
    assert FIRST in queued.json()["text"]
    check = {**fields, "request_id": "queued"}
    assert (await _control(client, "check-dispatch", check)).status_code == 204
    entry = profile.json()
    if action == "forget":
        assert (await client.delete(f"/kb/me/entries/{entry['id']}", headers=MAIN,
                                   params={"expected_revision": entry["revision"]})).is_success
    else:
        assert (await client.put("/kb/me", headers=MAIN, json={
            "enabled": False, "expected_revision": entry["revision"],
        })).is_success
    assert (await _control(client, "check-dispatch", check)).status_code == 409
    assert (await _dispatch(client, fields, grant, "queued")).status_code == 409
    assert FIRST not in (await _compose(client, fields, "queued", "How does a motor work?")).json()["text"]
    assert (await _control(client, "check-dispatch", check)).status_code == 204


@pytest.mark.parametrize("action", ["off", "forget", "keep"])
async def test_profile_is_loaded_at_release_after_grant_replacement(
    client: httpx.AsyncClient, action: str,  # noqa: F811
) -> None:
    fields, grant, _ = await _start(client)
    me = (await client.get("/kb/me", headers=MAIN)).json()
    entry = (await client.post("/kb/me/entries", headers=MAIN, json={
        "text": FIRST, "area": "chat", "expected_revision": me["revision"],
    })).json()
    check = {**fields, "request_id": "queued"}
    held = await _control(client, "compose", {
        **check, "input": {"text": "How does a motor work?"}, "defer_profile": True,
    })
    assert held.is_success and FIRST not in held.text and "skaz_me_turn" not in held.text
    assert (await _dispatch(client, fields, grant, "queued")).status_code == 409
    assert (await _control(client, "revoke", {**fields, "activation_id": grant["activation_id"]})).is_success
    if action == "forget":
        assert (await client.delete(f"/kb/me/entries/{entry['id']}", headers=MAIN,
                                   params={"expected_revision": entry["revision"]})).is_success
    if action == "off":
        assert (await client.put("/kb/me", headers=MAIN, json={
            "enabled": False, "expected_revision": entry["revision"],
        })).is_success
    active = (await _control(client, "activate", {**fields, "request_id": "replacement"})).json()
    path = f"/kb/mcp/bb/{fields['thread_id']}/profile/queued"
    headers = {"Authorization": "Bearer " + active["grant"]}
    assert (await client.post(path, headers=headers)).status_code == 401
    headers["X-SKAZ-Dispatch-Key"] = grant["dispatch_key"]
    assert (await client.post(path, headers=headers)).status_code == 401
    headers["X-SKAZ-Dispatch-Key"] = active["dispatch_key"]
    released = await client.post(path, headers=headers)
    assert released.is_success and released.headers["cache-control"] == "no-store"
    prepared = released.json()["text"]
    assert (FIRST in prepared) == (action == "keep")
    assert (await _control(client, "check-dispatch", {**check, "release_profile": True})).json() == {
        "text": prepared,
    }
    dispatch = path.replace("/profile/", "/dispatch/")
    headers["X-SKAZ-Profile-Hash"] = "a" * 64
    assert (await client.post(dispatch, headers=headers)).status_code == 409
    headers["X-SKAZ-Profile-Hash"] = _packet_hash("queued", "How does a motor work?", prepared,
                                                 held.json()["text"])
    assert (await client.post(dispatch, headers=headers)).status_code == 204


async def test_pre_upgrade_queue_rechecks_after_two_changes_and_recovery(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    from skaz.knowledge.mcp.bb_models import BbActivate
    from skaz.knowledge.mcp.bb_runtime import BbChatMcp

    def digest(text: str) -> str:
        return _packet_hash("legacy", "Describe nature", text)

    fields, grant, _ = await _start(client)
    me = (await client.get("/kb/me", headers=MAIN)).json()
    first = (await client.post("/kb/me/entries", headers=MAIN, json={
        "text": FIRST, "area": "chat", "expected_revision": me["revision"],
    })).json()
    old = (await _compose(client, fields, "legacy", "Describe nature")).json()["text"]
    assert FIRST in old
    assert (await client.delete(f"/kb/me/entries/{first['id']}", headers=MAIN,
                               params={"expected_revision": first["revision"]})).is_success
    me = (await client.get("/kb/me", headers=MAIN)).json()
    second = (await client.post("/kb/me/entries", headers=MAIN, json={
        "text": SECOND, "area": "chat", "expected_revision": me["revision"],
    })).json()
    runtime = kb_app.state.runtime
    # Recreate the BB service with no grant cache or prompt sizes, retaining the exact database.
    resumed = BbChatMcp(runtime.kb, port=8765)
    runtime.kb_bb_mcp = resumed
    active = resumed.activate(BbActivate.model_validate({**fields, "request_id": "grant"}))
    path = f"/kb/mcp/bb/{fields['thread_id']}"
    assert not (await _dispatch(client, fields, grant, "legacy")).is_success
    headers = {"Authorization": "Bearer " + active.grant, "X-SKAZ-Dispatch-Key": active.dispatch_key}
    check = {**fields, "request_id": "legacy"}
    dispatch = f"{path}/dispatch/legacy"
    headers["X-SKAZ-Profile-Hash"] = digest(old)
    assert (await client.post(dispatch, headers=headers)).status_code == 409
    refresh = (await client.post(f"{path}/profile/legacy", headers=headers)).json()["text"]
    assert FIRST not in refresh and SECOND in refresh
    headers["X-SKAZ-Profile-Hash"] = digest(refresh)
    assert (await client.put("/kb/me", headers=MAIN, json={
        "enabled": False, "expected_revision": second["revision"],
    })).is_success
    assert (await client.post(dispatch, headers=headers)).status_code == 409
    latest = (await client.post(f"{path}/profile/legacy", headers=headers)).json()["text"]
    assert FIRST not in latest and SECOND not in latest
    assert (await client.post(dispatch, headers=headers)).status_code == 409
    stale = await _control(client, "check-dispatch", {**check, "profile_hash": digest(refresh)})
    assert stale.status_code == 409
    headers["X-SKAZ-Profile-Hash"] = digest(latest)
    assert (await client.post(dispatch, headers=headers)).status_code == 204


async def test_account_change_requires_review_before_automatic_or_manual_dispatch(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    fields, grant, _ = await _start(client)
    service = kb_app.state.runtime.accounts
    assert (await _compose(client, fields, "held", "Review before sending.")).is_success
    service._advance_revision()
    refused = await _dispatch(client, fields, grant, "held")
    assert refused.status_code == 409 and refused.json()["detail"] == "BB_ACCOUNT_CHANGED"
    check = await _control(client, "check-dispatch", {**fields, "request_id": "held"})
    assert check.status_code == 409 and check.json()["detail"] == "BB_ACCOUNT_CHANGED"
    assert (await _compose(client, fields, "fresh", "Use the new account.")).is_success
    assert (await _dispatch(client, fields, grant, "fresh")).status_code == 204


async def test_plan_edit_cannot_leave_the_queue_with_a_new_account(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    from .test_bb_product_controls import _change_plan

    fields, grant, _ = await _start(client)
    await _change_plan(client, fields)
    check = {**fields, "request_id": "edit-plan"}
    assert (await _control(client, "check-dispatch", check)).status_code == 204
    kb_app.state.runtime.accounts._advance_revision()
    for response in (await _dispatch(client, fields, grant, "edit-plan"),
                     await _control(client, "check-dispatch", check)):
        assert response.status_code == 409 and response.json()["detail"] == "BB_ACCOUNT_CHANGED"
    # Reopening the same queued edit must not reauthorize it under the new account.
    await _change_plan(client, fields)
    assert (await _dispatch(client, fields, grant, "edit-plan")).status_code == 409
    assert (await _control(client, "cancel-turn", check)).status_code == 204
    cancelled = await _dispatch(client, fields, grant, "edit-plan")
    assert cancelled.status_code == 409 and cancelled.json()["detail"] == "BB_RECEIPT_CANCELLED"


def test_plan_receipt_upgrade_leaves_existing_chats_intact() -> None:
    import sqlite3
    from contextlib import closing

    from skaz.knowledge.store.schema import bb_chat_bindings

    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript("PRAGMA foreign_keys = ON; CREATE TABLE bb_chat_bindings(chat_id TEXT PRIMARY KEY);"
                         "INSERT INTO bb_chat_bindings VALUES ('existing');")
        migration = bb_chat_bindings.UPGRADES[11]
        assert isinstance(migration, str)
        db.executescript(migration)
        db.execute("INSERT INTO bb_plan_receipts (chat_id, request_id) VALUES ('existing', 'queued')")
        db.executescript(migration)
        assert db.execute("SELECT request_id FROM bb_plan_receipts").fetchone() == ("queued",)
        db.execute("DELETE FROM bb_chat_bindings")
        assert db.execute("SELECT COUNT(*) FROM bb_plan_receipts").fetchone() == (0,)
