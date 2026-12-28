# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Аудит блока actions: wiki-инструменты через настоящий BB MCP и маршруты решений. Каждый тест описывает
правильное поведение: падение = дефект."""
from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx

from skaz.knowledge.markdown.page import Block, parse_page
from skaz.knowledge.wiki.pages_io import page_path, reindex, rewrite
from tests.knowledge.test_bb_chat_mcp import MAIN, _mcp, _recording, client  # noqa: F401
from tests.knowledge.test_bb_product_controls import _activate

QUOTE = "мера беспорядка системы"


class Chat:
    def __init__(self, http: httpx.AsyncClient, fields: dict, token: str, product: str) -> None:
        self.http, self.fields, self.token, self.product = http, fields, token, product

    def start(self, name: str, args: dict) -> asyncio.Task:
        return asyncio.create_task(_mcp(self.http, self.token, self.fields["thread_id"], "tools/call",
                                        {"name": name, "arguments": args}))

    async def pending(self, kind: str = "wiki_edit", skip: tuple = ()) -> dict:
        async with asyncio.timeout(5):
            while True:
                rows = (await self.http.get(self.product, headers=MAIN)).json()["interactions"]
                for row in rows:
                    if row["kind"] == kind and row["status"] == "pending" and row["id"] not in skip:
                        return row
                await asyncio.sleep(0.01)

    async def decide(self, record: str, decision: str = "allow", **more: Any) -> int:
        reply = await self.http.post(f"{self.product}/{record}/decide", headers=MAIN,
                                     json={"decision": decision, **more})
        return reply.status_code

    async def row(self, record: str) -> dict:
        rows = (await self.http.get(self.product, headers=MAIN)).json()["interactions"]
        return next(row for row in rows if row["id"] == record)


def result(response: httpx.Response) -> dict:
    body = response.json()["result"]
    text = body["content"][0]["text"]
    return {"error": text} if body.get("isError") else json.loads(text)


async def chat(http: httpx.AsyncClient, label: str = "a") -> Chat:
    fields, token, product = await _activate(http, label)
    return Chat(http, fields, token, product)


async def run(c: Chat, name: str, args: dict, decision: str = "allow") -> tuple[dict, str]:
    task = c.start(name, args)
    row = await c.pending()
    await c.decide(row["id"], decision)
    return result(await asyncio.wait_for(task, 5)), row["id"]


async def make(c: Chat, title: str, *texts: str, kind: str = "concept") -> str:
    out, _ = await run(c, "skaz_wiki_create_page",
                       {"title": title, "kind": kind, "blocks": [{"text": t} for t in texts]})
    return out["page_id"]


def doc(runtime: Any, page_id: str):
    record = runtime.kb.page_repo.get(page_id)
    return parse_page((runtime.kb.require().root / record.rel_path).read_text(encoding="utf-8"))


def outside_write(runtime: Any, page_id: str, change) -> None:
    """Как это делает ingest: переписывает блок, оставляя его блоком агента."""
    library, path = page_path(runtime.kb, page_id)
    rewrite(library, path, change)
    reindex(runtime.kb, library, path)


async def test_w1_edit_does_not_overwrite_a_block_changed_after_the_card(client, kb_app):  # noqa: F811
    runtime, c = kb_app.state.runtime, await chat(client)
    page = await make(c, "Card stale", "Old sentence.")
    block = doc(runtime, page).blocks()[0]
    task = c.start("skaz_wiki_edit_page", {"page_id": page, "changes": [
        {"op": "replace", "block_id": block.id, "text": "Agent rewrite."}]})
    row = await c.pending()
    assert row["wiki"]["changes"][0]["before"] == "Old sentence."

    def ingest(document):
        from dataclasses import replace
        parts = [Block.create(p.id, p.kind, "Old sentence. A fact added from a new lecture.")
                 if isinstance(p, Block) and p.id == block.id else p for p in document.parts]
        return replace(document, parts=parts)

    await asyncio.to_thread(outside_write, runtime, page, ingest)
    await c.decide(row["id"])
    out = result(await task)
    now = doc(runtime, page).blocks()[0].body
    assert "new lecture" in now, f"status={out} page now={now!r}: факт, которого не было на карточке, стёрт"


async def test_w2_two_pending_edits_of_one_block_do_not_silently_replace_each_other(client, kb_app):  # noqa: F811
    runtime, a = kb_app.state.runtime, await chat(client, "a")
    b = await chat(client, "b")
    page = await make(a, "Two chats", "Original.")
    block = doc(runtime, page).blocks()[0]
    ta = a.start("skaz_wiki_edit_page", {"page_id": page, "changes": [
        {"op": "replace", "block_id": block.id, "text": "Original plus fact from chat A."}]})
    ra = await a.pending()
    tb = b.start("skaz_wiki_edit_page", {"page_id": page, "changes": [
        {"op": "replace", "block_id": block.id, "text": "Original plus fact from chat B."}]})
    rb = await b.pending()
    await a.decide(ra["id"])
    result(await ta)
    await b.decide(rb["id"])
    out = result(await tb)
    now = doc(runtime, page).blocks()[0].body
    assert out["status"] != "applied", f"{out}; на странице {now!r} — правка чата A пропала без предупреждения"


async def test_w3_delete_does_not_take_text_added_after_the_card(client, kb_app):  # noqa: F811
    runtime, c = kb_app.state.runtime, await chat(client)
    page = await make(c, "Delete stale", "Only sentence.")
    task = c.start("skaz_wiki_delete_page", {"page_id": page})
    row = await c.pending()

    def ingest(document):
        from dataclasses import replace
        return replace(document, parts=[*document.parts, Block.create("c-new", "explanation", "Added later.")])

    await asyncio.to_thread(outside_write, runtime, page, ingest)
    await c.decide(row["id"])
    out = result(await task)
    assert runtime.kb.page_repo.get(page) is not None, f"{out}: удалена страница с текстом, которого не было на карточке"


async def test_w4_card_shows_every_change(client):  # noqa: F811
    c = await chat(client)
    task = c.start("skaz_wiki_create_page", {"title": "Thirty", "kind": "concept",
                   "blocks": [{"text": f"Sentence number {n}."} for n in range(30)]})
    row = await c.pending()
    await c.decide(row["id"], "deny")
    await task
    shown = len(row["wiki"]["changes"])
    assert shown == 30, f"на карточке {shown} из 30 изменений, more={row['wiki']['more']}; detail: {row['detail'].count('Added')} из 30"


async def test_w5_card_shows_the_whole_paragraph(client):  # noqa: F811
    c = await chat(client)
    long = "word " * 700 + "THE-END."
    task = c.start("skaz_wiki_create_page", {"title": "Long", "kind": "concept", "blocks": [{"text": long}]})
    row = await c.pending()
    await c.decide(row["id"], "deny")
    await task
    after = row["wiki"]["changes"][0]["after"]
    assert after.endswith("THE-END."), f"абзац {len(long)} знаков, на карточке {len(after)} без пометки об обрезке"


async def test_w6_card_shows_that_citations_are_removed(client, kb_app):  # noqa: F811
    runtime, c = kb_app.state.runtime, await chat(client)
    folder = runtime.kb.create_folder("Physics")
    lecture = _recording(runtime.kb, folder.id, "Lecture", "Энтропия — мера беспорядка системы.")
    out, _ = await run(c, "skaz_wiki_create_page", {"title": "Cited", "kind": "concept", "blocks": [
        {"text": "Энтропия измеряет беспорядок.",
         "citations": [{"material_id": lecture, "seg": 1, "quote": QUOTE}]}]})
    block = doc(runtime, out["page_id"]).blocks()[0]
    task = c.start("skaz_wiki_edit_page", {"page_id": out["page_id"], "changes": [
        {"op": "replace", "block_id": block.id, "text": "Энтропия измеряет беспорядок."}]})
    row = await c.pending()
    await c.decide(row["id"])
    await task
    now = doc(runtime, out["page_id"]).blocks()[0]
    change = row["wiki"]["changes"][0]
    assert (change["citations_before"], change["citations_after"]) == (1, 0), change
    assert len(now.cites) == 0


async def test_w6b_card_counts_citations_of_a_new_page(client, kb_app):  # noqa: F811
    runtime, c = kb_app.state.runtime, await chat(client)
    folder = runtime.kb.create_folder("Physics")
    lecture = _recording(runtime.kb, folder.id, "Lecture", "Энтропия — мера беспорядка системы.")
    task = c.start("skaz_wiki_create_page", {"title": "Cited", "kind": "concept", "blocks": [
        {"text": "Энтропия измеряет беспорядок.", "citations": [{"material_id": lecture, "seg": 1, "quote": QUOTE}]},
        {"text": "Пояснение без источника."}]})
    row = await c.pending()
    await c.decide(row["id"], "deny")
    await task
    assert [(one["citations_before"], one["citations_after"]) for one in row["wiki"]["changes"]] == [(0, 1), (0, 0)]


async def test_w8_agent_learns_the_real_reason(client, kb_app):  # noqa: F811
    c = await chat(client)
    args = {"title": "Twice", "kind": "concept", "blocks": [{"text": "Body."}]}
    first = c.start("skaz_wiki_create_page", args)
    ra = await c.pending()
    second = c.start("skaz_wiki_create_page", args)
    rb = await c.pending(skip=(ra["id"],))
    await c.decide(ra["id"])
    result(await first)
    await c.decide(rb["id"])
    out = result(await second)
    assert "exist" in out.get("reason", ""), f"агенту сказано: {out}"


async def test_w9_cancel_notification_withdraws_the_card(client, kb_app):  # noqa: F811
    runtime, c = kb_app.state.runtime, await chat(client)
    task = c.start("skaz_wiki_create_page", {"title": "Stopped", "kind": "concept", "blocks": [{"text": "B."}]})
    row = await c.pending()
    note = await client.post(f"/kb/mcp/bb/{c.fields['thread_id']}",
                             headers={"Authorization": f"Bearer {c.token}"},
                             json={"jsonrpc": "2.0", "method": "notifications/cancelled",
                                   "params": {"requestId": 1}})
    assert note.status_code == 202
    await asyncio.sleep(0.3)
    status = (await c.row(row["id"]))["status"]
    code = await c.decide(row["id"])
    if not task.done():
        await asyncio.wait({task}, timeout=3)
    created = [p.title for p in runtime.kb.pages() if p.title == "Stopped"]
    assert status != "pending", f"после notifications/cancelled карточка {status}; Allow → HTTP {code}, создано {created}"


async def test_w10_a_second_page_with_the_same_title_keeps_hand_links_working(client, kb_app):  # noqa: F811
    from skaz.knowledge.wiki.links import LinkResolver
    runtime, c = kb_app.state.runtime, await chat(client)
    first = await make(c, "Attention", "Concept.")
    assert LinkResolver(runtime.kb.db).resolve("Attention").page_id == first
    out, _ = await run(c, "skaz_wiki_create_page", {"title": "Attention", "kind": "analysis",
                                                    "blocks": [{"text": "Analysis."}]}) if False else (None, None)
    task = c.start("skaz_wiki_create_page", {"title": "Attention", "kind": "analysis",
                                             "blocks": [{"text": "Analysis."}]})
    done, _ = await asyncio.wait({task}, timeout=0.7)
    if not done:
        await c.decide((await c.pending())["id"])
    out = result(await task)
    assert LinkResolver(runtime.kb.db).resolve("Attention").page_id == first, (
        f"{out}: после второй страницы с тем же именем ссылка [[Attention]] никуда не ведёт")


async def test_w11_case_only_rename_is_undone(client, kb_app):  # noqa: F811
    runtime, c = kb_app.state.runtime, await chat(client)
    page = await make(c, "entropy", "Body.")
    out, record = await run(c, "skaz_wiki_rename_page", {"page_id": page, "title": "Entropy"})
    assert out["status"] == "applied", out
    reply = await client.post(f"{c.product}/{record}/undo", headers=MAIN)
    assert reply.status_code == 204, reply.text
    directory = (runtime.kb.require().root / "Wiki" / "Concepts")
    names = [p.name for p in directory.iterdir() if p.name.lower() == "entropy.md"]
    rel = runtime.kb.page_repo.get(page)
    assert names == ["entropy.md"] and rel is not None and rel.rel_path.endswith("/entropy.md"), (
        f"на диске {names}, в базе {rel and rel.rel_path}")


async def test_w13_the_same_add_twice_in_an_allowed_chat_does_not_duplicate(client, kb_app):  # noqa: F811
    runtime, c = kb_app.state.runtime, await chat(client)
    page = await make(c, "Repeat", "Body.")
    args = {"page_id": page, "changes": [{"op": "add", "text": "The same addition."}]}
    await run(c, "skaz_wiki_edit_page", args, "allow_chat")
    again = result(await asyncio.wait_for(c.start("skaz_wiki_edit_page", args), 5))
    count = sum("The same addition." in b.body for b in doc(runtime, page).blocks())
    assert count == 1, f"{again}: абзацев {count}"


async def test_w14_expired_card_says_it_expired(client, kb_app, monkeypatch):  # noqa: F811
    from skaz.knowledge.permissions import wiki_tools
    real = asyncio.timeout
    monkeypatch.setattr(wiki_tools.asyncio, "timeout", lambda s: real(0.3 if s == 240 else s))
    c = await chat(client)
    task = c.start("skaz_wiki_create_page", {"title": "Expired", "kind": "concept", "blocks": [{"text": "B."}]})
    row = await c.pending()
    out = result(await task)
    record = kb_app.state.runtime.kb_permissions.get(row["id"])
    assert "decided" not in (record.reason or ""), f"агенту: {out['reason']!r}; в записи: {record.reason!r}"


async def test_w15_add_after_an_unmarked_paragraph(client, kb_app):  # noqa: F811
    runtime, c = kb_app.state.runtime, await chat(client)
    page = await make(c, "Unmarked", "Body.")
    path = runtime.kb.require().root / runtime.kb.page_repo.get(page).rel_path
    path.write_text(path.read_text("utf-8") + "\nTyped in Obsidian.\n", encoding="utf-8")
    library, _ = page_path(runtime.kb, page)
    reindex(runtime.kb, library, path)
    read = (await c.start("skaz_read_page", {"page_id": page})).json()["result"]["content"][0]["text"]
    assert "u-1" in read, read
    task = c.start("skaz_wiki_edit_page", {"page_id": page, "changes": [
        {"op": "add", "text": "Right after it.", "after_block_id": "u-1"}]})
    done, _ = await asyncio.wait({task}, timeout=1)
    if not done:
        await c.decide((await c.pending())["id"])
    out = result(await task)
    assert "error" not in out, f"skaz_read_page отдаёт id u-1, а add после него: {out['error']}"
