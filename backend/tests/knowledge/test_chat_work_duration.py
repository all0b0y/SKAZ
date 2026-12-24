"""The chat clock measures work through the terminal outcome, before delivery cleanup."""
from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator, AsyncIterator
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.agents.engine import AgentEvent, AgentTurn, Completed, Failed, SessionSupport
from skaz.knowledge.agents.fake import Gate, ScriptItem
from skaz.knowledge.chats import service as chat_service
from skaz.knowledge.chats.store import ChatRepository
from skaz.knowledge.store.database import KnowledgeDatabase
from skaz.knowledge.store.schema import MODULES, chats
from skaz.secrets import MemorySecretStore
from tests.knowledge.chat_support import finished, text
from tests.knowledge.ingest_support import settle
from tests.knowledge.test_chats_api import Env, env

__all__ = ["env"]


async def test_terminal_event_and_reopened_chat_report_work_before_delivery(
        env: Env, kb_config: AppConfig, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = SimpleNamespace(now=0.0)
    monkeypatch.setattr(chat_service, "time", SimpleNamespace(monotonic=lambda: clock.now))
    engine = env.agents.engines["codex"]
    original_run = engine.run

    async def timed_run(turn: AgentTurn) -> AsyncIterator[AgentEvent]:
        events = original_run(turn)
        assert isinstance(events, AsyncGenerator)
        try:
            async for event in events:
                if isinstance(event, Completed | Failed):
                    clock.now += 1.0
                yield event
        finally:
            # A slow stream teardown delays the first observable terminal state.
            clock.now += 3.0
            await events.aclose()

    monkeypatch.setattr(engine, "run", timed_run)
    chat = await env.chat(engine="codex")
    url = f"/kb/chats/{chat['id']}"
    cursor = (await env.client.get(url)).json()["cursor"]
    sent = await env.ask(chat["id"], "Synthetic timed answer")
    answer_id = sent["assistant"]["id"]
    assert sent["assistant"]["state"] == "streaming"
    await finished(env.chats)
    response = await env.client.get(f"{url}/events", params={"after": cursor})
    assert response.status_code == 200, response.text
    assert clock.now == 4.0
    [event] = [event for event in response.json()["events"] if event["type"] == "state"]
    assert event["message_id"] == answer_id
    assert event["message"]["state"] == "done"
    await env.chats.close()
    env.runtime.close()

    reopened = create_app(kb_config, secret_store=MemorySecretStore())
    try:
        async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=reopened), base_url=str(env.client.base_url),
                headers=env.client.headers) as client:
            response = await client.get(url)
            assert response.status_code == 200, response.text
            [restored] = [message for message in response.json()["messages"]
                          if message["id"] == answer_id]
            assert restored["state"] == "done"
    finally:
        reopened.state.runtime.close()

    assert (event["message"].get("work_duration_ms"), restored.get("work_duration_ms")) == (1000, 1000)
    assert sent["assistant"]["work_duration_ms"] is None


async def test_session_reseed_keeps_the_clock_and_regenerate_starts_at_zero(
        env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = SimpleNamespace(now=10.0)
    monkeypatch.setattr(chat_service, "time", SimpleNamespace(monotonic=lambda: clock.now))
    engine = env.agents.engines["codex"]
    engine.session_support = SessionSupport(live=True, revert=True)
    chat = await env.chat(engine="codex")
    await env.answered(chat["id"], "Seed the live session")
    lost = Failed("", "other", "Session lost", unsent=True, session_lost=True)

    def continuation(turn: AgentTurn) -> list[ScriptItem]:
        assert turn.session is not None
        if turn.session.mode == "continue":
            clock.now += 0.25
            return [lost]
        assert turn.session.mode == "start"
        clock.now += 0.75
        return text("Reseeded answer")

    env.agents.scripts["codex"] = continuation
    answer = await env.answered(chat["id"], "Continue on the same attempt")
    assert answer["state"] == "done" and answer["work_duration_ms"] == 1000
    before_reseed, after_reseed = engine.turns[-2:]
    assert before_reseed.run_id == after_reseed.run_id == answer["id"]

    clock.now += 100.0  # idle gap before a distinct attempt
    env.agents.scripts["codex"] = lambda _turn: text("New answer")
    response = await env.client.post(f"/kb/chats/{chat['id']}/messages/{answer['id']}/regenerate")
    assert response.status_code == 202, response.text
    await finished(env.chats)
    regenerated = await env.message(chat["id"], response.json()["assistant"]["id"])
    assert regenerated["id"] != answer["id"]
    assert regenerated["state"] == "done" and regenerated["work_duration_ms"] == 0
    assert (await env.message(chat["id"], answer["id"]))["work_duration_ms"] == 1000


async def test_failed_attempt_reports_time_before_failure(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = SimpleNamespace(now=10.0)
    monkeypatch.setattr(chat_service, "time", SimpleNamespace(monotonic=lambda: clock.now))

    def fail(_turn: AgentTurn) -> list[ScriptItem]:
        clock.now += 0.5
        return [Failed("", "other", "Synthetic failure")]

    env.agents.scripts["codex"] = fail
    chat = await env.chat(engine="codex")
    answer = await env.answered(chat["id"], "Fail this synthetic turn")
    assert answer["state"] == "failed" and answer["failure"]["message"] == "Synthetic failure"
    assert answer["work_duration_ms"] == 500


async def test_user_stop_reports_time_at_actual_cancellation(
        env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = SimpleNamespace(now=10.0)
    monkeypatch.setattr(chat_service, "time", SimpleNamespace(monotonic=lambda: clock.now))
    engine = env.agents.engines["codex"]
    original_interrupt = engine.interrupt

    async def interrupt(run_id: str) -> None:
        clock.now += 0.25  # The engine is still running for 250 ms after Stop.
        await original_interrupt(run_id)

    monkeypatch.setattr(engine, "interrupt", interrupt)
    env.agents.scripts["codex"] = lambda _turn: [*text("Partial answer"), Gate(asyncio.Event())]
    chat = await env.chat(engine="codex")
    answer = await env.ask(chat["id"], "Stop this synthetic turn")
    await settle(lambda: bool(engine.active_runs()))
    clock.now += 0.75
    response = await env.client.post(f"/kb/chats/{chat['id']}/messages/{answer['assistant']['id']}/stop")
    assert response.status_code == 200, response.text
    stopped = response.json()
    assert stopped["state"] == "cancelled" and stopped["work_duration_ms"] == 1000
    assert (await env.message(chat["id"], stopped["id"]))["work_duration_ms"] == 1000


def test_v4_upgrade_keeps_legacy_and_crash_recovered_duration_unknown(tmp_path: Path) -> None:
    path = tmp_path / "old.sqlite3"
    previous = SimpleNamespace(NAME="chats", VERSION=4, SQL=chats._CHATS_V1 + chats.PERMISSIONS_SQL)
    db = KnowledgeDatabase(path, modules=tuple(previous if module is chats else module for module in MODULES))
    try:
        with db.write() as connection:
            connection.execute(
                "INSERT INTO chat_threads(id, title, engine, created_at, updated_at) "
                "VALUES ('chat', 'Synthetic legacy chat', 'codex', '2026-01-01', '2026-01-01')")
            connection.execute(
                "INSERT INTO chat_messages(id, chat_id, seq, role, state, created_at) VALUES "
                "('legacy', 'chat', 1, 'assistant', 'done', '2026-01-01'), "
                "('crash', 'chat', 2, 'assistant', 'streaming', '2026-01-01')")
    finally:
        db.close()

    reopened = KnowledgeDatabase(path)
    try:
        assert reopened.schema_versions()["chats"] == chats.VERSION
        repo = ChatRepository(reopened)
        assert repo.interrupt_streaming() == 1
        legacy, recovered = repo.messages("chat")
        assert (legacy.id, legacy.state, legacy.work_duration_ms) == ("legacy", "done", None)
        assert (recovered.id, recovered.state, recovered.work_duration_ms) == ("crash", "interrupted", None)
    finally:
        reopened.close()
