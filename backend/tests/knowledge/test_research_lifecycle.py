"""An agent's working notes belong to a single live answer, even when BB reuses the grant."""
from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from skaz.knowledge.agents.codex import CodexEngine, _Run
from skaz.knowledge.agents.tools import ToolContext, ToolRegistry
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.bb_models import AllSources, BbActivate, BbBind, BbRevoke, BbThread
from skaz.knowledge.mcp.bb_runtime import BbChatMcp, BbGrant
from skaz.knowledge.mcp.server import McpServer
from skaz.knowledge.permissions.search_rules import ChatRules
from skaz.knowledge.service import KnowledgeService

from .test_codex_engine import FakeConnection
from .test_tools import payload

STATUS = "skaz_research_status"
THREAD = BbThread(chat_id="research-chat", thread_id="research-thread", project_id="project",
                  host_id="local", provider_id="codex")
REQUEST = BbActivate(**THREAD.model_dump(), request_id="grant", dispatch_message_id="one")


@pytest.fixture
def material(ready: KnowledgeService) -> str:
    return ready.create_material(ready.folders()[0].id, "First", "text", [
        FragmentInput(text="Unique astronomy evidence."),
    ]).manifest.id


def bound(ready: KnowledgeService) -> tuple[BbChatMcp, BbGrant]:
    bb = BbChatMcp(ready, port=8765)
    bb.bindings.bind(BbBind(**THREAD.model_dump(), scope=AllSources(kind="all")))
    return bb, bb.activate(REQUEST)


def dispatch(bb: BbChatMcp, grant: BbGrant, receipt: str) -> bool:
    headers = {"authorization": f"Bearer {grant.grant}", "x-skaz-dispatch-key": grant.dispatch_key}
    return bb.dispatch_message(REQUEST.thread_id, headers, receipt)


def test_every_new_dispatch_refreshes_the_same_grant_but_retry_keeps_its_deadline(
    ready: KnowledgeService,
) -> None:
    clock = [10_000]
    bb = BbChatMcp(ready, port=8765, ttl_s=10, clock_ms=lambda: clock[0])
    bb.bindings.bind(BbBind(**THREAD.model_dump(), scope=AllSources(kind="all")))
    grant = bb.activate(REQUEST)
    clock[0] += 26
    assert dispatch(bb, grant, "two")
    idle = REQUEST.model_copy(update={"dispatch_message_id": None})
    assert bb.activate(idle) == replace(grant, expires_at_ms=clock[0] + 10_000)
    clock[0] += 26
    renewed = bb.activate(REQUEST)
    assert renewed == replace(grant, expires_at_ms=clock[0] + 10_000)
    assert bb.activate(idle) == renewed
    clock[0] += 5_000
    assert dispatch(bb, grant, "three")
    after = bb.activate(idle)
    assert after.grant == grant.grant and after.activation_id == grant.activation_id
    assert after.expires_at_ms == clock[0] + 10_000
    clock[0] += 50
    assert dispatch(bb, grant, "three") and bb.activate(idle) == after


async def reads(registry: ToolRegistry, ctx: ToolContext) -> int:
    state = payload(await registry.call(STATUS, {}, ctx))
    if state["read"] == 0:
        assert state["topics"] == [] and state["quote_matches"] == 0
    return int(state["read"])


async def remember(registry: ToolRegistry, ctx: ToolContext, material: str) -> None:
    result = payload(await registry.call("skaz_read_material", {
        "material_id": material, "topic": "astronomy", "check_quote": "Unique astronomy evidence.",
    }, ctx))
    assert result["quote_match"] == f"{material}:seg-1"
    assert await reads(registry, ctx) == 1


async def test_bb_queue_retry_and_actual_dispatch(ready: KnowledgeService, material: str) -> None:
    bb, grant = bound(ready)
    tools = bb.server.registry
    ctx = ToolContext(grant.activation_id)
    await remember(tools, ctx, material)
    # Queueing another message may check the grant, but must not activate that message yet.
    assert bb.activate(REQUEST.model_copy(update={"dispatch_message_id": None})) == grant
    assert dispatch(bb, grant, "one") and bb.activate(REQUEST) == grant
    assert not bb.dispatch_message(REQUEST.thread_id, {"authorization": f"Bearer {grant.grant}"}, "two")
    assert await reads(tools, ctx) == 1
    assert dispatch(bb, grant, "two")
    assert await reads(tools, ctx) == 0
    await remember(tools, ctx, material)
    # Explicit Send now uses the other dispatch path. Never revive an old receipt's notes.
    sent = bb.activate(REQUEST)
    assert sent == replace(grant, expires_at_ms=sent.expires_at_ms)
    assert sent.expires_at_ms >= grant.expires_at_ms and bb.activate(REQUEST) == sent
    assert await reads(tools, ctx) == 0


@pytest.mark.parametrize("paused_step", ["scope", "_execute", "_status"])
async def test_bb_parallel_old_call_cannot_publish_after_dispatch(
    ready: KnowledgeService, material: str, monkeypatch: pytest.MonkeyPatch, paused_step: str,
) -> None:
    bb, grant = bound(ready)
    tools = bb.server.registry
    ctx = ToolContext(grant.activation_id)
    await remember(tools, ctx, material)
    # Delay authorization, an already-completed read, or the notes themselves.
    step = getattr(tools, paused_step)
    entered, resume = asyncio.Event(), asyncio.Event()

    async def pause(*args: Any, **kwargs: Any) -> Any:
        result = await step(*args, **kwargs)
        entered.set()
        await resume.wait()
        return result

    monkeypatch.setattr(tools, paused_step, pause)
    call = (tools.call(STATUS, {}, ctx) if paused_step == "_status" else
            tools.call("skaz_read_material", {"material_id": material}, ctx))
    old = asyncio.create_task(call)
    try:
        await asyncio.wait_for(entered.wait(), 3)
        assert dispatch(bb, grant, "two")
    finally:
        resume.set()
    result = await old
    assert result.is_error and "astronomy" not in result.text
    assert await reads(tools, ctx) == 0


async def test_changed_bb_permissions_deny_notes_and_fresh_grant_starts_empty(
    ready: KnowledgeService, material: str,
) -> None:
    bb, grant = bound(ready)
    tools = bb.server.registry
    ctx = ToolContext(grant.activation_id)
    await remember(tools, ctx, material)
    bb.bindings.rules.set_chat(REQUEST.chat_id, ChatRules(excluded=(material,)))
    result = await tools.call(STATUS, {}, ctx)
    assert result.is_error and material not in result.text
    fresh = bb.activate(REQUEST.model_copy(update={"request_id": "next-grant"}))
    new = ToolContext(fresh.activation_id)
    assert await reads(tools, new) == 0
    bb.revoke(BbRevoke(**THREAD.model_dump(), activation_id=fresh.activation_id))
    assert (await tools.call(STATUS, {}, new)).is_error


async def test_mcp_revoke_and_codex_cancellation_forget_only_the_ended_run(
    ready: KnowledgeService, material: str, tmp_path: Path,
) -> None:
    tools = ToolRegistry(ready)
    first, second = ToolContext("first"), ToolContext("second", "codex")
    await asyncio.gather(remember(tools, first, material), remember(tools, second, material))
    McpServer(tools).revoke_run(first.run_id)
    assert await reads(tools, first) == 0 and await reads(tools, second) == 1
    await CodexEngine(FakeConnection(tmp_path), tools)._release(_Run(second.run_id, cancelled=True))
    assert await reads(tools, second) == 0
