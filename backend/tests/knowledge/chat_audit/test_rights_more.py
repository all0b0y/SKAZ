"""A4.0: права на ход не мешают обычной работе. Чат со всей библиотекой ничем не ограничен."""
from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from skaz.knowledge.markdown.source import FragmentInput
from tests.knowledge.chat_audit.test_study_rules import _read
from tests.knowledge.chat_support import connect
from tests.knowledge.test_bb_product_controls import _pending
from tests.knowledge.test_bb_study import CONTROL, _send, _tuple


async def _chat(
    http: httpx.AsyncClient, kb_app: Any, kind: str
) -> tuple[Any, dict[str, str], str, str, dict[str, Any]]:
    runtime = kb_app.state.runtime
    library = await connect(http, runtime)
    folder = runtime.kb.material_repo.get(library.lecture).folder_id
    fields = _tuple()
    scope = {"kind": "all"} if kind == "all" else {"kind": "group", "folder_id": folder}
    assert (await http.post(f"{CONTROL}/bind", json={**fields, "scope": scope})).status_code == 200
    return runtime, fields, folder, library.lecture, {}


async def _ask(http: httpx.AsyncClient, fields: dict[str, str], request: str) -> dict[str, Any]:
    grant = dict(
        (
            await http.post(
                f"{CONTROL}/activate", json={**fields, "request_id": request, "replace_active": True}
            )
        ).json()
    )
    await _send(http, grant, fields, request, "Вопрос " + request)
    return grant


def _new(runtime: Any, folder: str, text: str) -> str:
    return str(runtime.kb.create_material(folder, text, "recording", [
        FragmentInput(text=text, start_ms=0, end_ms=1000)]).manifest.id)


async def _tool(
    http: httpx.AsyncClient, fields: dict[str, str], grant: dict[str, Any], name: str, args: dict[str, Any]
) -> dict[str, Any]:
    reply = await http.post(
        f"/kb/mcp/bb/{fields['thread_id']}",
        headers={"Authorization": f"Bearer {grant['grant']}"},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}},
    )
    assert reply.status_code == 200, reply.text
    return dict(reply.json()["result"])


async def _allowed(
    http: httpx.AsyncClient, fields: dict[str, str], grant: dict[str, Any], name: str, args: dict[str, Any]
) -> dict[str, Any]:
    task = asyncio.create_task(_tool(http, fields, grant, name, args))
    product = f"{CONTROL}/product/{fields['chat_id']}"
    card = await _pending(http, product, "wiki_edit")
    assert (await http.post(f"{product}/{card['id']}/decide", json={"decision": "allow"})).status_code < 300
    done = await asyncio.wait_for(task, 5)
    assert not done.get("isError"), done
    return dict(json.loads(done["content"][0]["text"]))


async def test_the_whole_library_means_new_materials_too(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    runtime, fields, folder, _, _ = await _chat(kb_client, kb_app, "all")
    grant = await _ask(kb_client, fields, "r1")
    fresh = _new(runtime, folder, "ADDED WHILE ANSWERING")
    status, text = await _read(kb_client, fields, grant, fresh)
    assert status == 200 and "ADDED WHILE ANSWERING" in text


async def test_the_agent_goes_on_with_the_page_it_just_made(
    kb_client: httpx.AsyncClient, kb_app: Any
) -> None:
    _, fields, _, _, _ = await _chat(kb_client, kb_app, "all")
    grant = await _ask(kb_client, fields, "r1")
    made = await _allowed(
        kb_client,
        fields,
        grant,
        "skaz_wiki_create_page",
        {"title": "Новая страница", "kind": "concept", "blocks": [{"text": "Первый абзац."}]},
    )
    read = await _tool(kb_client, fields, grant, "skaz_read_page", {"page_id": made["page_id"]})
    assert not read.get("isError") and "Первый абзац." in json.dumps(read, ensure_ascii=False), read
    await _allowed(kb_client, fields, grant, "skaz_wiki_edit_page",
                   {"page_id": made["page_id"], "changes": [{"op": "add", "text": "Второй абзац."}]})


@pytest.mark.parametrize("kind", ["all", "group"])
async def test_a_deleted_material_ends_no_answer_and_hides_no_history(
    kb_client: httpx.AsyncClient, kb_app: Any, kind: str
) -> None:
    runtime, fields, folder, lecture, _ = await _chat(kb_client, kb_app, kind)
    other = _new(runtime, folder, "UNRELATED RECORDING")
    grant = await _ask(kb_client, fields, "r1")
    assert (await _read(kb_client, fields, grant, lecture))[0] == 200
    assert (await kb_client.delete(f"/kb/materials/{other}")).status_code == 200
    assert (await _read(kb_client, fields, grant, lecture))[0] == 200, "удаление другой записи оборвало ответ"
    gone = await _read(kb_client, fields, grant, other)
    assert "UNRELATED RECORDING" not in gone[1]
    shown = (await kb_client.post(f"{CONTROL}/turn-inputs", json={**fields, "request_ids": ["r1"]})).json()
    assert (
        not shown.get("changed")
        and not shown.get("withheld")
        and shown["inputs"]["r1"]["text"] == "Вопрос r1"
    )


async def test_what_is_only_moved_out_of_the_folder_still_closes_the_answer(
    kb_client: httpx.AsyncClient, kb_app: Any
) -> None:
    runtime, fields, folder, lecture, _ = await _chat(kb_client, kb_app, "group")
    other = _new(runtime, folder, "MOVED RECORDING")
    grant = await _ask(kb_client, fields, "r1")
    away = runtime.kb.create_folder("Другая папка")
    assert (await kb_client.patch(f"/kb/materials/{other}", json={"folder_id": away.id})).status_code == 200
    assert (await _read(kb_client, fields, grant, lecture))[0] == 401


@pytest.mark.parametrize("kind", ["all", "group"])
async def test_rights_do_not_copy_the_library_into_every_question(
    kb_client: httpx.AsyncClient, kb_app: Any, kind: str
) -> None:
    runtime, fields, _, lecture, _ = await _chat(kb_client, kb_app, kind)
    with runtime.kb.db.write() as conn:
        row = dict(conn.execute("SELECT * FROM materials WHERE id=?", (lecture,)).fetchone())
        names = list(row)
        for n in range(3000):
            copy = {**row, "id": f"mat-{n:012d}", "rel_dir": f"copies/{n}"}
            conn.execute(
                f"INSERT INTO materials ({','.join(names)}) VALUES ({','.join('?' * len(names))})",
                [copy[k] for k in names],
            )
        assert conn.execute("SELECT count(*) FROM material_access").fetchone()[0] >= 3000

    def used() -> int:
        with runtime.kb.db.read() as conn:
            pages, free, size = (
                conn.execute(f"PRAGMA {name}").fetchone()[0]
                for name in ("page_count", "freelist_count", "page_size")
            )
            return int((pages - free) * size)

    await _ask(kb_client, fields, "warm")
    before = used()
    for n in range(20):
        await _ask(kb_client, fields, f"q{n}")
    assert used() - before < 400_000, f"20 вопросов заняли {(used() - before) / 1e6:.1f} МБ"
