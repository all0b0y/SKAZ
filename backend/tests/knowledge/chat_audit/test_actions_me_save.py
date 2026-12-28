# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Аудит actions: Me через BB и сохранение ответа. Тест описывает правильное поведение."""
from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
from fastapi import FastAPI

from tests.knowledge.test_bb_chat_mcp import (  # noqa: F401
    CONTROL,
    MAIN,
    _binding,
    _control,
    _mcp,
    _recording,
    _tuple,
    client,
)
from tests.knowledge.test_bb_product_controls import _activate


def result(response: httpx.Response) -> dict[str, Any]:
    body = response.json()["result"]
    text = body["content"][0]["text"]
    data = {"error": text} if body.get("isError") else json.loads(text)
    assert isinstance(data, dict)
    return data


async def say(http: httpx.AsyncClient, fields: dict[str, str], label: str, request: str, text: str) -> None:
    prepared = await _control(http, "compose", {**fields, "request_id": request, "input": {"text": text}})
    assert prepared.status_code == 200, prepared.text
    activation = await _control(http, "activate", {**fields, "request_id": "request-" + label,
                                                   "dispatch_message_id": request})
    assert activation.status_code == 200, activation.text


async def save(http: httpx.AsyncClient, fields: dict[str, str], token: str, product: str,
               words: str, scope: str = "all_chats") -> tuple[bool, dict[str, Any], str | None]:
    """(карточка была?, ответ агенту, id записи)"""
    before = {r["id"] for r in (await http.get(product, headers=MAIN)).json()["interactions"]}
    task = asyncio.create_task(_mcp(http, token, fields["thread_id"], "tools/call", {
        "name": "skaz_me_edit", "arguments": {"text": words, "kind": "instruction"}}))
    for _ in range(150):
        await asyncio.sleep(0.02)
        rows = [r for r in (await http.get(product, headers=MAIN)).json()["interactions"]
                if r["id"] not in before and r["status"] == "pending"]
        if rows:
            code = (await http.post(f"{product}/{rows[0]['id']}/decide", headers=MAIN,
                                    json={"decision": "allow", "memoryScope": scope})).status_code
            assert code == 204, code
            return True, result(await task), rows[0]["id"]
        if task.done():
            break
    return False, result(await task), None


async def test_m1_a_duplicate_is_refused_before_asking(client: httpx.AsyncClient) -> None:
    fields, token, product = await _activate(client, "dup")
    await say(client, fields, "dup", "dup-one", "Always use short answers.")
    asked, out, _ = await save(client, fields, token, product, "Always use short answers.")
    assert out["status"] == "saved"
    await say(client, fields, "dup", "dup-two", "Always use short answers.")
    asked, out, _ = await save(client, fields, token, product, "Always use short answers.")
    assert not asked, f"человека спросили «Save in Me?», он нажал Allow, а агенту пришло {out} без причины"


async def test_m3_forgotten_entry_is_not_shown_as_pending(client: httpx.AsyncClient, kb_app: FastAPI) -> None:
    graph = kb_app.state.runtime.kb_me_graph
    fields, token, product = await _activate(client, "forget")
    await say(client, fields, "forget", "forget-one", "Always use short answers.")
    _, out, record = await save(client, fields, token, product, "Always use short answers.")
    assert out["status"] == "saved"
    state = graph.open()
    entry = next(rows[-1] for rows in state.entries.values() if not rows[-1].deleted)
    graph.forget(entry.id, entry.revision)
    row = next(r for r in (await client.get(product, headers=MAIN)).json()["interactions"] if r["id"] == record)
    assert row["effect"] != "pending", f"запись стёрта в Me, а чат показывает status={row['status']} effect={row['effect']}"


async def _bound(client: httpx.AsyncClient, kb_app: FastAPI, label: str = "save") -> tuple[
    Any, dict[str, str], tuple[Any, Any], tuple[str, str]
]:
    runtime = kb_app.state.runtime
    a = runtime.kb.create_folder("Folder A " + label)
    b = runtime.kb.create_folder("Folder B " + label)
    one = _recording(runtime.kb, a.id, "One " + label, "The first observation about entropy.")
    two = _recording(runtime.kb, b.id, "Two " + label, "The second observation about energy.")
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    return runtime, fields, (a, b), (one, two)


def body(fields: dict[str, str], question: str, answer_id: str, answer: str, **more: str) -> dict[str, Any]:
    return {**fields, "message_id": answer_id, **more, "messages": [
        {"message_id": "user:" + answer_id, "role": "user", "text": question},
        {"message_id": answer_id, "role": "assistant", "reply_to": "user:" + answer_id, "text": answer}]}


async def test_s1_appending_to_a_page_updates_its_folders(client: httpx.AsyncClient, kb_app: FastAPI) -> None:
    runtime, fields, (a, b), (one, two) = await _bound(client, kb_app)
    first = await _control(client, "save-answer", body(
        fields, "What is entropy?", "answer:1",
        f"Observed. ⟦m:{one}:1|The first observation about entropy.⟧"))
    assert first.status_code == 200, first.text
    page = first.json()["id"]
    added = await _control(client, "save-answer", body(
        fields, "What is energy?", "answer:2",
        f"Also. ⟦m:{two}:1|The second observation about energy.⟧", page_id=page))
    assert added.status_code == 200, added.text
    record = runtime.kb.page_repo.get(page)
    path = runtime.kb.require().root / record.rel_path
    from skaz.knowledge.markdown.page import parse_page
    meta = parse_page(path.read_text("utf-8")).meta
    assert b.id in meta.folders, f"источники {meta.sources}, папки {meta.folders} (нет папки второго источника)"


async def test_qualifier_after_selected_words_blocks_the_proposal(
    client: httpx.AsyncClient, kb_app: FastAPI,
) -> None:
    fields, token, product = await _activate(client, "duration")
    await say(client, fields, "duration", "duration-once", "Write in English, but only for this reply.")
    asked, out, _ = await save(client, fields, token, product, "Write in English")
    assert not asked and "error" in out
    assert not (await client.get(product, headers=MAIN)).json()["interactions"]
    assert not kb_app.state.runtime.kb_me_graph.open().entries
