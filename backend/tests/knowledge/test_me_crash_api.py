"""Memory operations across permission, data and storage changes in one profile."""
from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from typing import Any

import pytest

from skaz.knowledge.me.access import bind_graph
from skaz.knowledge.me.graph import MeGraphStore
from skaz.knowledge.service import KnowledgeService

from .test_chat_memory import World
from .test_chats_api import Env
from .test_me_graph_api import graph_env  # noqa: F401

OLD = "The project uses linen covers."
NEW = "The project uses cotton covers."


@pytest.mark.parametrize("change", ["edit", "reuse", "erase", "off_on", "unchanged"])
async def test_paused_reader_checks_exact_input_before_commit(
    ready: KnowledgeService, change: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    graph = MeGraphStore(ready.data_dir / "secrets", database=ready.db)
    bind_graph(ready, graph)
    world = World(ready)
    world.chat("design", "2026-06-11", (OLD, "OK"))
    world.model.replies.append({"episodes": [], "facts": [
        {"message": "M1", "quote": OLD, "text": OLD, "kind": "fact"},
    ]})
    waiting, resume = asyncio.Event(), asyncio.Event()
    run = world.model.run

    async def paused(turn: Any) -> AsyncIterator[Any]:
        waiting.set()
        await resume.wait()
        async for event in run(turn):
            yield event

    monkeypatch.setattr(world.model, "run", paused)
    async with asyncio.timeout(5):
        task = asyncio.create_task(world.memory.read_next(world.library, world.now))
        await waiting.wait()
        try:
            if change == "edit":
                with ready.db.write() as db:
                    db.execute("UPDATE chat_exchanges SET question = ?", (NEW,))
            elif change == "reuse":
                with ready.db.write() as db:
                    db.execute("DELETE FROM chat_exchanges")
                world.chat("design", "2026-06-11", (NEW, "OK"))
            elif change == "erase":
                await asyncio.to_thread(graph.erase, graph.open().revision)
            elif change == "off_on":
                for value in (False, True):
                    await asyncio.to_thread(graph.set_controls, graph.open().revision, enabled=value)
        finally:
            resume.set()
        assert await task == 1
    assert world.facts() == ([OLD] if change == "unchanged" else [])
    if change in {"edit", "reuse", "off_on"}:
        assert world.memory.waiting() == 1
        await world.read({"text": OLD if change == "off_on" else NEW,
                          "quote": OLD if change == "off_on" else NEW})
        assert world.facts() == [OLD if change == "off_on" else NEW]


@pytest.mark.parametrize("job", ["read", "dream"])
async def test_revocation_while_selecting_model_prevents_sending_old_prompts(
    ready: KnowledgeService, job: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    graph = MeGraphStore(ready.data_dir / "secrets", database=ready.db)
    bind_graph(ready, graph)
    world = World(ready)
    world.chat("design", "2026-06-11", (OLD, "OK"))
    if job == "dream":
        await world.read({"text": OLD, "quote": OLD})
        assert world.facts() == [OLD]
    world.model.asked.clear()
    world.model.replies.append({"episodes": [], "facts": []} if job == "read" else {
        "same": [], "replaced": [], "erase": [], "habits": [],
    })

    async def select(_: str) -> Any:
        graph.erase(graph.open().revision)
        return world.model

    monkeypatch.setattr(world.model, "require_known", select)
    if job == "dream":
        assert await world.memory.dream(world.library, world.now) is None
    else:
        assert await world.memory.read_next(world.library, world.now) == 1
    assert not world.model.asked
    assert not world.facts()


async def test_pending_erase_blocks_settings_but_disabled_master_allows_management(
    graph_env: Env,  # noqa: F811
) -> None:
    runtime = graph_env.runtime
    graph = runtime.kb_me_graph
    world = World(runtime.kb)
    world.chat("planning", "2026-07-11", (OLD, "OK"))
    await world.read({"quote": OLD, "text": OLD})
    off = graph.set_controls(graph.open().revision, enabled=False)
    view = await graph_env.client.get("/kb/memory")
    assert view.is_success and OLD in view.text
    with runtime.kb.db.write() as db:
        db.execute("CREATE TRIGGER hold_erase BEFORE DELETE ON memory_facts "
                   "BEGIN SELECT RAISE(ABORT, 'testing'); END")
    failed = await graph_env.client.delete("/kb/me/data", params={"expected_revision": off.revision})
    assert failed.status_code == 503
    while_pending = await graph_env.client.get("/kb/memory")
    assert while_pending.status_code == 503 and OLD not in while_pending.text
    with runtime.kb.db.write() as db:
        db.execute("DROP TRIGGER hold_erase")
    assert (await graph_env.client.post("/kb/me/retry")).is_success
    after = await graph_env.client.get("/kb/memory")
    assert after.is_success and not after.json()["facts"] and not after.json()["enabled"]


@pytest.mark.parametrize("action", ["forget", "undo", "clear"])
def test_sqlite_mutation_cannot_outrun_an_unfinished_erase(
    ready: KnowledgeService, action: str,
) -> None:
    from skaz.knowledge.me.graph import ErasePending

    graph = MeGraphStore(ready.data_dir / "secrets", database=ready.db)
    bind_graph(ready, graph)
    world = World(ready)
    world.chat("a", "2026-04-15", (OLD, "OK"))
    with ready.db.write() as conn:
        conn.execute("CREATE TRIGGER defer BEFORE INSERT ON memory_read "
                     "BEGIN SELECT RAISE(ABORT, 'pause'); END")
    with pytest.raises(ErasePending):
        graph.erase(graph.open().revision)
    with pytest.raises(ErasePending):
        if action == "forget":
            world.memory.forget(1)
        elif action == "undo":
            world.memory.undo(1)
        else:
            world.memory.forget_all()
    with ready.db.write() as conn:
        conn.execute("DROP TRIGGER defer")
    assert graph.retry().last_erase
    assert world.memory.waiting() == 0


async def test_chat_memory_block_rechecks_rights_after_ranking(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from threading import Event

    from skaz.knowledge.memory import service
    from skaz.knowledge.memory.recall import memory_block

    graph = MeGraphStore(ready.data_dir / "secrets", database=ready.db)
    bind_graph(ready, graph)
    world = World(ready)
    world.chat("planning", "2026-07-11", (OLD, "OK"))
    await world.read({"quote": OLD, "text": OLD})
    assert OLD in world.memory.block("other", "design")
    ranked, release = Event(), Event()

    def pause(*args: Any, **kwargs: Any) -> str:
        result = memory_block(*args, **kwargs)
        ranked.set()
        assert release.wait(5)
        return result

    monkeypatch.setattr(service, "memory_block", pause)
    task = asyncio.create_task(asyncio.to_thread(world.memory.block, "other", "design"))
    try:
        assert await asyncio.to_thread(ranked.wait, 5)
        await asyncio.wait_for(
            asyncio.to_thread(graph.set_controls, graph.open().revision, enabled=False), 5,
        )
    finally:
        release.set()
    assert await asyncio.wait_for(task, 5) == ""
    assert world.facts() == [OLD]


@pytest.mark.parametrize("hide", ["master_personal", "entry"])
async def test_direct_automatic_recall_does_not_reveal_hidden_exact_copies(
    ready: KnowledgeService, hide: str,
) -> None:
    graph = MeGraphStore(ready.data_dir / "secrets", database=ready.db)
    bind_graph(ready, graph)
    item = graph.create(text=OLD, area="personal")
    world = World(ready)
    world.chat("a", "2026-06-11", (OLD, "OK"))
    world.chat("b", "2026-06-12", (NEW, "OK"))
    await world.read({"message": 1, "text": OLD, "quote": OLD},
                     {"message": 2, "text": NEW, "quote": NEW})
    assert OLD in world.memory.block("other", "design")
    if hide == "entry":
        graph.update(item.id, item.revision, enabled=False)
    else:
        graph.set_controls(graph.open().revision, personal=False)
    block = world.memory.block("other", "design")
    assert OLD not in block and NEW in block
    assert set(world.facts()) == {OLD, NEW}
