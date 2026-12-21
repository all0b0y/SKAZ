from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from skaz.knowledge.agents.background import BackgroundEngine, _terminal
from skaz.knowledge.agents.background_queue import (
    BackgroundQueue,
    BackgroundRequest,
    BackgroundResult,
    LeaseLost,
)
from skaz.knowledge.agents.engine import (
    AgentTurn,
    Completed,
    EngineId,
    EngineStatus,
    Failed,
    ModelOption,
    TurnMessage,
)
from skaz.knowledge.store.database import KnowledgeDatabase


def request(run_id: str = "wiki-job-1", prompt: str = "synthetic input") -> BackgroundRequest:
    return BackgroundRequest(provider="codex", run_id=run_id, prompt=prompt, model="model-a")


def test_reopen_attaches_to_bound_thread_and_fences_old_claim(tmp_path: Path) -> None:
    time = [1000]
    path = tmp_path / "knowledge.sqlite3"
    first_db = KnowledgeDatabase(path)
    queue = BackgroundQueue(first_db, now_ms=lambda: time[0], lease_ms=100)
    job = queue.enqueue(request(), timeout_ms=1000)
    lease = queue.claim()
    assert lease is not None
    assert queue.claim() is None
    queue.begin_reservation(job, lease.lease)
    queue.bind(job, lease.lease, "proj_test", "thr_test", "queued_test")
    queue.begin_dispatch(job, lease.lease)
    queue.progress(job, lease.lease, cursor=2, chunks=[(2, "first ")])
    assert first_db.close()

    time[0] += 101
    db = KnowledgeDatabase(path)
    queue = BackgroundQueue(db, now_ms=lambda: time[0], lease_ms=100)
    assert queue.enqueue(request(), timeout_ms=1000) == job
    recovered = queue.claim()
    assert recovered is not None
    assert recovered.lease != lease.lease
    assert recovered.phase == "dispatching"
    assert (recovered.project_id, recovered.thread_id, recovered.message_id) == (
        "proj_test", "thr_test", "queued_test",
    )
    assert recovered.cursor == 2
    with pytest.raises(LeaseLost):
        queue.progress(job, lease.lease, cursor=3, chunks=[(3, "old")])
    queue.progress(job, recovered.lease, cursor=4, chunks=[(4, "second")])
    queue.progress(job, recovered.lease, cursor=4, chunks=[(4, "second")])
    queue.finish(job, recovered.lease, BackgroundResult(status="completed", output="first second\n"))
    page = queue.read(job, after=0)
    assert [text for _, text in page.chunks] == ["first ", "second", "\n"]
    assert page.result is not None and page.result.status == "completed"
    assert queue.claim() is None
    assert db.close()


def test_expired_or_cancelled_work_cannot_succeed_and_is_cleanup_pending(tmp_path: Path) -> None:
    time = [1_000]
    db = KnowledgeDatabase(tmp_path / "knowledge.sqlite3")
    q = BackgroundQueue(db, now_ms=lambda: time[0], lease_ms=50)
    cancelled = q.enqueue(request("first"), timeout_ms=100)
    lease = q.claim()
    assert lease is not None
    q.begin_reservation(cancelled, lease.lease)
    q.bind(cancelled, lease.lease, "proj_test", "thr_cancel", "queued_first")
    q.cancel(cancelled)
    assert q.heartbeat(cancelled, lease.lease).stop_reason == "cancelled"
    q.finish(cancelled, lease.lease, BackgroundResult(status="completed", output="late"))
    cancelled_page = q.read(cancelled, 0)
    assert cancelled_page.result is not None and cancelled_page.result.kind == "cancelled"
    q.cleanup(cancelled, lease.lease)

    overdue = q.enqueue(request("second"), timeout_ms=100)
    claim = q.claim()
    assert claim is not None
    time[0] += 101
    overdue_page = q.read(overdue, 0)
    assert overdue_page.result is not None and overdue_page.result.kind == "timeout"
    assert q.claim() is None
    assert db.close()


def test_new_input_with_same_run_id_does_not_reuse_old_output() -> None:
    db = KnowledgeDatabase(":memory:")
    queue = BackgroundQueue(db)
    assert queue.enqueue(request(prompt="one"), timeout_ms=2000) != queue.enqueue(
        request(prompt="two"), timeout_ms=2000,
    )
    assert db.close()


@pytest.mark.asyncio
async def test_engine_streams_deltas_and_rejects_unadmitted_tool_surface() -> None:
    db = KnowledgeDatabase(":memory:")
    queue = BackgroundQueue(db)

    async def status() -> EngineStatus:
        return EngineStatus("codex", installed=True, signed_in=True)

    async def models() -> tuple[ModelOption, ...]:
        return (ModelOption("model-a", "Model A"),)

    engine = BackgroundEngine(
        "codex", queue, status=status, models=models, admit=lambda turn: not turn.tools,
        timeout_ms=5000, poll_s=0.001,
    )
    turn = AgentTurn("wiki-run", (TurnMessage("user", "synthetic input"),), "Summarize", None)
    seen = []

    async def drain() -> None:
        async for event in engine.run(turn):
            seen.append(event)

    task = asyncio.create_task(drain())
    for _ in range(100):
        claim = queue.claim()
        if claim is not None:
            break
        await asyncio.sleep(0.001)
    assert claim is not None
    queue.begin_reservation(claim.id, claim.lease)
    queue.bind(claim.id, claim.lease, "proj", "thr", "msg")
    queue.begin_dispatch(claim.id, claim.lease)
    queue.progress(claim.id, claim.lease, cursor=2, chunks=[(2, "partial")])
    await asyncio.sleep(0.02)
    assert getattr(seen[0], "text", None) == "partial"
    assert not task.done()
    queue.finish(claim.id, claim.lease, BackgroundResult(status="completed", output="partial answer"))
    await task
    assert getattr(seen[1], "text", None) == " answer"
    assert isinstance(seen[-1], Completed)

    rejected = BackgroundEngine(
        "codex", queue, status=status, models=models, admit=lambda turn: False,
    )
    failure, = [event async for event in rejected.run(turn)]
    assert isinstance(failure, Failed)
    assert failure.kind == "incompatible" and failure.unsent
    assert queue.claim() is None
    assert db.close()


def test_internal_control_fences_dispatch_request() -> None:
    from types import SimpleNamespace

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from skaz.knowledge.agents.background_api import router

    db = KnowledgeDatabase(":memory:")
    q = BackgroundQueue(db)
    job = q.enqueue(request(), timeout_ms=30_000)
    app = FastAPI()
    app.include_router(router)
    app.state.runtime = SimpleNamespace(kb=SimpleNamespace(db=db))
    with TestClient(app) as client:
        path = f"/kb/internal/bb/background/jobs/{job}"
        claim = client.post("/kb/internal/bb/background/claim", json={"library_id": ""}).json()
        assert claim["id"] == job
        bad = client.post(path, json={"action": "reserve", "lease": "0" * 32, "project_id": "proj"})
        assert bad.status_code == 409
        payload = {"lease": claim["lease"]}
        assert client.post(path, json={**payload, "action": "dispatch"}).status_code == 409
        reserved = client.post(path, json={**payload, "action": "reserve", "project_id": "proj"})
        assert reserved.status_code == 200
    assert db.close()


def test_claim_never_follows_a_library_switch() -> None:
    db = KnowledgeDatabase(":memory:")
    queue = BackgroundQueue(db)
    job = queue.enqueue(request().model_copy(update={"library_id": "one"}), timeout_ms=2000)
    assert queue.claim("two") is None
    found = queue.claim("one")
    assert found is not None and found.id == job
    assert db.close()


def test_workspace_failure_gives_a_specific_recovery_step() -> None:
    result = BackgroundResult(status="failed", kind="workspace", unsent=True, retry_blocked=True)
    failure = _terminal("background-test", result)
    assert isinstance(failure, Failed) and failure.kind == "incompatible" and failure.unsent
    assert "Background folder" in failure.message and "writable" in failure.message


@pytest.mark.asyncio
async def test_release_routes_keep_existing_allowed_engine_and_exclude_claude(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from skaz.knowledge.agents.background_registry import BackgroundAgentRegistry
    from skaz.knowledge.agents.registry import EngineRegistry, EngineUnavailable

    db = KnowledgeDatabase(":memory:")
    from skaz.knowledge.store.repositories import SettingsRepository

    engines = {
        engine: SimpleNamespace(id=engine) for engine in ("codex", "claude_code", "hermes", "opencode")
    }
    legacy = EngineRegistry(engines, SettingsRepository(db))  # type: ignore[arg-type]
    release = BackgroundAgentRegistry(lambda: legacy)
    assert release.engine("codex") is engines["codex"]
    assert release.engine("hermes") is engines["hermes"]
    assert release.engine("opencode") is engines["opencode"]
    assert release.engine("claude_code") is not engines["claude_code"]
    with pytest.raises(EngineUnavailable, match="not included"):
        await release.require_known("claude_code")
    assert release.default() == legacy.default()

    async def unavailable(engine: EngineId) -> None:
        raise EngineUnavailable(engine, "The selected agent is signed out.", "login")

    monkeypatch.setattr(legacy, "require_known", unavailable)
    with pytest.raises(EngineUnavailable, match="Settings → Defaults"):
        await release.require_known("codex")
    with pytest.raises(EngineUnavailable, match=r"^The selected agent is signed out\.$"):
        await BackgroundAgentRegistry(lambda: legacy, release=False).require_known("codex")
    assert db.close()
