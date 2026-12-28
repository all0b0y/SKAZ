# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Ordinary search reformulations through the BB tool registry, in 40 fresh turns."""
from __future__ import annotations

import asyncio

from skaz.knowledge.agents.tools import ToolContext
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.bb_history import Personalization
from skaz.knowledge.mcp.bb_models import AllSources, BbActivate, BbBind, BbCompose, BbSourceInput, BbThread
from skaz.knowledge.mcp.bb_runtime import BbChatMcp
from skaz.knowledge.mcp.bb_turns import remember_input
from skaz.knowledge.memory.switch import memory_access

FOLDER = "Полевые заметки"


def activate(bb, thread, receipt, question, **inputs):
    fields = thread.model_dump()
    with memory_access(bb.bindings.kb) as access, bb.bindings.kb.db.read() as connection:
        personal = Personalization(version=access.dispatch_version(connection))
    remember_input(bb.bindings, BbCompose(**fields, request_id=receipt,
                   input=BbSourceInput(text=question, **inputs)), "", personal)
    grant = bb.activate(BbActivate(**fields, request_id=f"grant-{thread.chat_id}", dispatch_message_id=receipt))
    return ToolContext(grant.activation_id)


def thread(with_provider="codex", suffix="one"):
    return BbThread(chat_id=f"guard-chat-{suffix}", thread_id=f"guard-thread-{suffix}",
                    project_id="project", host_id="host", provider_id=with_provider)


async def test_user_named_folder_is_available_for_a_causal_question(ready):
    folder = ready.create_folder(FOLDER)
    ready.create_material(folder.id, "Отгрузка", "text", [FragmentInput(text="Отгрузка задержана из-за льда.")])
    bb = BbChatMcp(ready, port=8765)
    chat = thread()
    bb.bindings.bind(BbBind(**chat.model_dump(), scope=AllSources(kind="all")))
    ctx = activate(bb, chat, "folder-question", "Почему задержалась отгрузка? Ищи в папке «Полевые заметки».")
    call = await bb.server.registry.call("skaz_search", {"query": "отгрузка", "folder": FOLDER}, ctx)
    assert not call.is_error, call.text


async def test_literal_grep_allows_ampersand_in_user_named_subject(ready):
    bb = BbChatMcp(ready, port=8765)
    chat = thread()
    bb.bindings.bind(BbBind(**chat.model_dump(), scope=AllSources(kind="all")))
    ctx = activate(bb, chat, "literal-question", "What is the average cost of the ‘R&D’ workshop?")
    call = await bb.server.registry.call("skaz_grep", {"pattern": "R&D", "regex": False}, ctx)
    assert not call.is_error, call.text


async def test_two_requests_for_named_folder_do_not_disable_neutral_search(ready):
    folder = ready.create_folder(FOLDER)
    ready.create_material(folder.id, "Отгрузка", "text", [FragmentInput(text="Отгрузка задержана из-за льда.")])
    bb = BbChatMcp(ready, port=8765)
    chat = thread()
    bb.bindings.bind(BbBind(**chat.model_dump(), scope=AllSources(kind="all")))
    ctx = activate(bb, chat, "retry-question", "Почему задержалась отгрузка? Ищи в папке «Полевые заметки».")
    tools = bb.server.registry
    first = await tools.call("skaz_search", {"query": "отгрузка", "folder": FOLDER}, ctx)
    second = await tools.call("skaz_search", {"query": "отгрузка", "folder": folder.id}, ctx)
    third = await tools.call("skaz_search", {"query": "отгрузка"}, ctx)
    assert not third.is_error, f"first={first.text}; second={second.text}; third={third.text}"


async def test_inflight_read_does_not_charge_the_next_message(ready, monkeypatch):
    mid = ready.create_material(ready.folders()[0].id, "Note", "text",
                                [FragmentInput(text="The lighthouse opened.")]).manifest.id
    bb = BbChatMcp(ready, port=8765)
    chat = thread()
    bb.bindings.bind(BbBind(**chat.model_dump(), scope=AllSources(kind="all")))
    first = activate(bb, chat, "receipt-first", "Read the first note.")
    tools = bb.server.registry
    original_reserve = tools.library_reads.persistent
    entered, resume = asyncio.Event(), asyncio.Event()

    async def pause_before_reservation(run_id):
        entered.set()
        await resume.wait()
        return await original_reserve(run_id)

    monkeypatch.setattr(tools.library_reads, "persistent", pause_before_reservation)
    inflight = asyncio.create_task(tools.call("skaz_get_fragment", {"material_id": mid, "seg": 1}, first))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        next_turn = activate(bb, chat, "receipt-next", "Now let me ask another thing.")
        assert first.run_id == next_turn.run_id
    finally:
        resume.set()
    old = await inflight
    assert old.is_error and "ended" in old.text
    with ready.db.read() as db:
        charged = [tuple(row) for row in db.execute(
            "SELECT message_id,reads FROM bb_chat_read_counts WHERE chat_id=?", (chat.chat_id,)
        )]
    assert not any(receipt == "receipt-next" for receipt, _ in charged), f"old={old.text}; counters={charged}"
