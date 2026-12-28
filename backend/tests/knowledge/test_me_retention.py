"""Retention in the installed runtime, independent of the extractor and of Study."""
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from skaz.knowledge.me.experience import Attempt, Situation
from skaz.knowledge.me.graph import MeGraphStore


def _record(graph: MeGraphStore) -> None:
    epoch = graph.set_controls(graph.open().revision, chat=True).controls.chat_epoch
    for i in range(3):
        graph.record_reply(Attempt(answer=f"a-{i}", question=f"q-{i}", chat="chat", epoch=epoch,
                                   shapes=("table",), situation=Situation(words=frozenset({"sample"}))))
    graph.react("a-1", epoch, "rating", 3, {"table": "confirmed"})


async def test_runtime_cleans_unrated_replies_even_when_memory_off(
    kb_app: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = kb_app.state.runtime
    graph = runtime.kb_me_graph
    memory = runtime.kb_memory
    memory.switch(False)
    now = datetime(2026, 3, 1, tzinfo=UTC)
    monkeypatch.setattr(graph, "_clock", lambda: now.isoformat())
    _record(graph)
    before = graph.current_epoch()
    now += timedelta(days=30) - timedelta(seconds=1)
    await memory.tick()
    assert len(graph.open().replies.attempts) == 3
    now += timedelta(seconds=1)
    await memory.tick()
    # Reopen without a retention policy: the background tick itself must have done the work.
    state = MeGraphStore(graph.directory).open()
    assert list(state.replies.attempts) == ["a-1"]
    assert state.controls.epoch != before
    assert not state.controls.study


def test_unknown_storage_time_acquired_once_at_upgrade(tmp_path: Path) -> None:
    now = datetime(2026, 3, 1, tzinfo=UTC)

    def reopen() -> MeGraphStore:
        return MeGraphStore(tmp_path, clock=lambda: now.isoformat(),
                            unknown_reply_lifetime=timedelta(days=30))

    graph = reopen()
    _record(graph)
    old = graph.open().model_dump(mode="json")
    for item in old["replies"]["attempts"].values():
        item.pop("recorded_at")
    graph.vault.write(old)
    assert reopen().open().replies.attempts["a-2"].recorded_at == now
    now += timedelta(days=29)
    assert len(reopen().open().replies.attempts) == 3
    now += timedelta(days=1)
    assert list(reopen().open().replies.attempts) == ["a-1"]


async def test_observed_format_revision_does_not_follow_other_edits(kb_app: Any, kb_client: Any) -> None:
    graph = kb_app.state.runtime.kb_me_graph
    _record(graph)
    base = "/kb/me/entries"
    [observed] = (await kb_client.get(base)).json()["entries"]
    path = base + "/" + observed["id"]
    graph.create(text="Use SI units.", area="chat")
    assert (await kb_client.get(path)).json()["revision"] == observed["revision"]
    change = {"expected_revision": observed["revision"], "enabled": False}
    off = await kb_client.patch(path, json=change)
    assert off.status_code == 200 and not off.json()["enabled"]
    assert (await kb_client.patch(path, json=change)).status_code == 409
    graph.react("a-2", graph.source_epoch("chat"), "new-rating", 5, {"table": "corrected"})
    stale = await kb_client.delete(path, params={"expected_revision": off.json()["revision"]})
    assert stale.status_code == 409


def test_idle_expiry_is_bounded_and_survives_restart_and_clock_rollback(tmp_path: Path) -> None:
    now = datetime(2026, 3, 1, tzinfo=UTC)

    def reopen() -> MeGraphStore:
        return MeGraphStore(tmp_path, clock=lambda: now.isoformat(),
                            unknown_reply_lifetime=timedelta(days=30))

    graph = reopen()
    _record(graph)
    raw = graph.open().model_dump(mode="json")
    attempts = raw["replies"]["attempts"]
    for i in range(512):
        attempts[f"answer-{i}"] = dict(attempts["a-0"], answer=f"answer-{i}", question=f"q-{i}")
    graph.vault.write(raw)
    now += timedelta(days=30)
    reopen().maintain_replies()
    # Inspect the file through the storage API, without triggering a normal read.
    snapshot = graph.vault.read(strict=True)
    assert snapshot is not None
    remaining = len(snapshot["replies"]["attempts"])
    assert 1 < remaining < len(attempts)
    now -= timedelta(days=20)
    reopen().maintain_replies()
    snapshot = graph.vault.read(strict=True)
    assert snapshot is not None and len(snapshot["replies"]["attempts"]) < remaining
    cold = reopen()
    assert list(cold.open().replies.attempts) == ["a-1"]
    cold.react("answer-500", cold.open().controls.chat_epoch, "late", 3, {"table": "confirmed"})
    assert list(reopen().open().replies.attempts) == ["a-1"]


def test_forgetting_one_component_does_not_invalidate_an_independent_vote(tmp_path: Path) -> None:
    store = MeGraphStore(tmp_path)
    epoch = store.set_controls(store.open().revision, chat=True).controls.chat_epoch
    store.record_reply(Attempt(answer="answer", question="query", chat="one", epoch=epoch,
                               shapes=("table", "code"), situation=Situation(words=frozenset())))
    store.react("answer", epoch, "rating", 1, {"table": "confirmed", "code": "corrected"})
    state = store.open()
    next_state = store.manage_reply("table", state.reply_revision("table"))
    assert next_state.reply_revision("code") == state.reply_revision("code")
    after = store.manage_reply("code", state.reply_revision("code"), enabled=False)
    assert after.replies.disabled == {"code"}
