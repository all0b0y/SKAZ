"""Properties of large Me profiles, including interrupted publication and revocation."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from skaz.knowledge.me import MeConflict
from skaz.knowledge.me.experience import Attempt, Situation
from skaz.knowledge.me.graph import GraphControls, GraphState, GraphUnavailable, MeGraphStore
from skaz.knowledge.me.observations import Ledger, reduce_event
from skaz.knowledge.me.policy import ProjectionReader, TurnContext
from tests.knowledge.test_me_graph_observations import observation


@pytest.fixture(scope="module")
def history() -> GraphState:
    controls = GraphControls(study=True, chat=True, study_chosen=True, chat_chosen=True)
    ledger = Ledger()
    revision = 0
    for i in range(1030):
        part = Ledger()
        for j in range(5 if i == 1029 else 1):
            for kind, choice in (("opportunity", None), ("choice", "allow_attempt")):
                event = observation(i + j, controls.study_epoch, kind=kind, choice=choice)
                event = event.model_copy(update={"scope": f"deck{i}"})
                revision += 1
                result, part = reduce_event(part, event, event.occurred_at, revision)
                assert result == "accepted"
        for attr in ("episodes", "history", "patterns", "receipts"):
            getattr(ledger, attr).update(getattr(part, attr))
    return GraphState(revision=revision, controls=controls, ledger=ledger)


def _reply(state: GraphState, key: str = "answer") -> Attempt:
    return Attempt(chat="chat", answer=key, question="question", epoch=state.controls.chat_epoch,
                   situation=Situation(words=frozenset()), shapes=("table",))


def _read(graph: MeGraphStore) -> str:
    context = TurnContext("chat", "Review", "revision", True, "deck1029")
    return ProjectionReader().read(graph.open(), context, frozenset({"study_revision"})).block


def _seed(path: Path, state: GraphState) -> MeGraphStore:
    graph = MeGraphStore(path)
    with graph._locked():
        graph._write(state)
    return graph


def test_cold_projection_and_reply_do_not_touch_episode_bodies(
    tmp_path: Path, history: GraphState, monkeypatch: pytest.MonkeyPatch,
) -> None:
    writer = _seed(tmp_path, history)
    reader = MeGraphStore(tmp_path)
    largest = max(tmp_path.iterdir(), key=lambda p: p.stat().st_size)
    original = largest.read_bytes()
    read = Path.read_bytes
    opened: set[Path] = set()

    def track(path: Path) -> bytes:
        opened.add(path)
        return read(path)

    monkeypatch.setattr(Path, "read_bytes", track)
    assert "allow_attempt" in _read(reader) == _read(writer)
    reader.record_reply(_reply(history))
    assert largest not in opened
    assert read(largest) == original
    current = writer.open()
    assert "answer" in current.replies.attempts
    assert current.ledger == history.ledger
    assert current.ledger.model_dump(mode="json") == history.ledger.model_dump(mode="json")
    assert largest in opened
    assert not any(b"episode_12" in p.read_bytes() for p in tmp_path.iterdir())


def test_large_v2_is_read_only_until_commit_and_cannot_resurrect_a_source(
    tmp_path: Path, history: GraphState,
) -> None:
    graph = MeGraphStore(tmp_path)
    graph.vault.write(history.model_dump(mode="json"))
    before = graph.vault.path.read_bytes()
    assert graph.open() == history
    assert graph.vault.path.read_bytes() == before
    graph.record_reply(_reply(history))
    assert graph.vault.path.stat().st_size < len(before) // 2
    other = MeGraphStore(tmp_path)
    assert "allow_attempt" in _read(other)
    graph.revoke_sources({"source_1032"})
    assert not _read(other)
    current = MeGraphStore(tmp_path).open()
    assert "episode_1032" not in current.ledger.episodes
    assert "episode_1033" in current.ledger.episodes
    assert not _read(graph)
    graph.erase(current.revision)
    assert not other.open().ledger.episodes
    assert not list(tmp_path.glob("me-graph-*.part"))


@pytest.mark.parametrize("published", [False, True])
def test_interrupted_manifest_preserves_one_complete_ledger(
    tmp_path: Path, history: GraphState, monkeypatch: pytest.MonkeyPatch, published: bool,
) -> None:
    graph = _seed(tmp_path, history)
    before = {p.name for p in tmp_path.glob("me-graph-*.part")}
    assert before
    write = graph.vault.write

    def interrupt(value: dict[str, Any]) -> None:
        if published:
            write(value)
        raise OSError("interrupted")

    monkeypatch.setattr(graph.vault, "write", interrupt)
    with pytest.raises(GraphUnavailable):
        graph.observe(observation(2000, history.controls.study_epoch))
    after = MeGraphStore(tmp_path).open()
    assert ("episode_2000" in after.ledger.episodes) == published
    assert after.revision == history.revision + int(published)
    assert after.ledger.episodes["episode_2"] == history.ledger.episodes["episode_2"]
    assert len(list(tmp_path.glob("me-graph-*.part"))) == len(before)


def test_modified_archive_blocks_cached_reader_and_erases_only_on_confirmation(
    tmp_path: Path, history: GraphState,
) -> None:
    graph = _seed(tmp_path, history)
    reader = MeGraphStore(tmp_path)
    assert "allow_attempt" in _read(reader)
    part = max(tmp_path.glob("me-graph-*.part"), key=lambda p: p.stat().st_size)
    original = part.read_bytes()
    part.write_bytes(original[::-1])
    for store in (graph, reader, MeGraphStore(tmp_path)):
        with pytest.raises(GraphUnavailable):
            store.open()
    token = graph.recovery_token()
    assert token and part.read_bytes() == original[::-1]
    graph.reset_recovery(token)
    assert not part.exists()
    assert not reader.open().ledger.patterns


def test_single_deck_lookup_only_reads_a_bounded_portion_of_the_index(
    tmp_path: Path, history: GraphState, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _seed(tmp_path, history)
    total = sum(path.stat().st_size for path in tmp_path.iterdir())
    read = Path.read_bytes
    loaded = 0

    def track(path: Path) -> bytes:
        nonlocal loaded
        raw = read(path)
        if path.parent == tmp_path:
            loaded += len(raw)
        return raw

    monkeypatch.setattr(Path, "read_bytes", track)
    assert "allow_attempt" in _read(MeGraphStore(tmp_path))
    assert 0 < loaded < total // 10


def test_missing_manifest_does_not_replace_ambiguous_archives(tmp_path: Path, history: GraphState) -> None:
    graph = _seed(tmp_path, history)
    graph.vault.path.unlink()
    before = {p: p.read_bytes() for p in tmp_path.glob("me-graph-*.part")}
    assert before
    with pytest.raises(GraphUnavailable):
        MeGraphStore(tmp_path).open()
    assert not graph.vault.path.exists()
    assert all(path.read_bytes() == content for path, content in before.items())


def test_cold_revise_reopen_and_retract_preserves_unrelated_history(
    tmp_path: Path, history: GraphState,
) -> None:
    writer = _seed(tmp_path, history)
    restarted = MeGraphStore(tmp_path)
    initial = restarted.open()
    assert list(initial.ledger.patterns) == list(history.ledger.patterns)
    target = next(v for v in initial.ledger.patterns.values() if v.scope == "deck1029")
    changed = restarted.set_pattern_enabled(target.id, target.revision, False)
    current = restarted.open()
    assert current.ledger.history[target.id][-1] == changed
    assert current.ledger.episodes == history.ledger.episodes
    assert current.ledger.receipts == history.ledger.receipts
    assert not _read(writer)
    writer.record_reply(_reply(current))
    assert "answer" in restarted.open().replies.attempts
    restarted.set_pattern_enabled(changed.id, changed.revision, True)
    assert "allow_attempt" in _read(writer)
    writer.revoke_sources({"source_1029"})
    assert not _read(restarted)
    assert "episode_1029" not in restarted.open().ledger.episodes
    assert "episode_1030" in restarted.open().ledger.episodes
    assert initial.revision < current.revision


def test_disk_full_while_building_index_keeps_previous_manifest(
    tmp_path: Path, history: GraphState, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import errno

    from skaz.knowledge.me.vault import MeVault

    writer = _seed(tmp_path, history)
    original = writer.vault.path.read_bytes()
    write = MeVault.write
    parts_written = 0

    def cut_off(part: MeVault, value: dict[str, Any]) -> None:
        nonlocal parts_written
        if part.path.suffix == ".part":
            if parts_written == 2:
                raise OSError(errno.ENOSPC, "synthetic full disk")
            parts_written += 1
        write(part, value)

    monkeypatch.setattr(MeVault, "write", cut_off)
    with pytest.raises(GraphUnavailable):
        writer.observe(observation(2000, history.controls.study_epoch))
    assert parts_written == 2
    assert writer.vault.path.read_bytes() == original
    assert MeGraphStore(tmp_path).open() == history


@pytest.mark.parametrize("damage", ["suppression", "forgotten", "sources", "inlined", "generation"])
def test_manifest_damage_does_not_silently_change_permissions_or_history(
    tmp_path: Path, history: GraphState, damage: str,
) -> None:
    store = _seed(tmp_path, history)
    manifest = store.vault.read(strict=True)
    assert manifest is not None
    if damage == "suppression":
        del manifest["ledger"]["suppressed"]
    elif damage == "forgotten":
        del manifest["ledger"]["forgotten"]
    elif damage == "sources":
        del manifest["removed_sources"]
    elif damage == "inlined":
        manifest["ledger"]["receipts"] = {"extra": "unexpected"}
    else:
        manifest["parts"]["generation"] = "different"
    store.vault.write(manifest)
    before = {p: p.read_bytes() for p in tmp_path.iterdir()}
    with pytest.raises(GraphUnavailable):
        store.retry()
    assert all(p.read_bytes() == content for p, content in before.items())


def test_concurrent_writers_share_one_history_without_lost_replies(
    tmp_path: Path, history: GraphState,
) -> None:
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    a = _seed(tmp_path, history)
    b = MeGraphStore(tmp_path)
    assert _read(a) == _read(b)
    before = {p: p.read_bytes() for p in tmp_path.glob("me-graph-*.part")}
    start = Barrier(2, timeout=5)

    def publish(store: MeGraphStore, key: str) -> None:
        start.wait()
        store.record_reply(_reply(history, key))

    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = [executor.submit(publish, a, "first"), executor.submit(publish, b, "second")]
        for future in futures:
            future.result(timeout=5)
    for writer in (a, b, MeGraphStore(tmp_path)):
        assert set(writer.open().replies.attempts) == {"first", "second"}
        assert writer.open().revision == history.revision + 2
        assert writer.open().ledger == history.ledger
    assert all(p.read_bytes() == content for p, content in before.items())


@pytest.mark.parametrize("largest", [True, False])
def test_missing_part_then_restored_ciphertext_invalidates_late_reset(
    tmp_path: Path, history: GraphState, largest: bool,
) -> None:
    original = _seed(tmp_path, history)
    other = MeGraphStore(tmp_path)
    assert "allow_attempt" in _read(other)
    parts = sorted(tmp_path.glob("me-graph-*.part"), key=lambda p: p.stat().st_size)
    removed = parts[-1 if largest else 0]
    contents = removed.read_bytes()
    removed.unlink()
    for store in (original, other, MeGraphStore(tmp_path)):
        with pytest.raises(GraphUnavailable):
            store.open()
    token = other.recovery_token()
    assert token
    removed.touch(mode=0o600)
    removed.write_bytes(contents)
    assert other.retry() == history
    with pytest.raises(MeConflict):
        other.reset_recovery(token)
    assert original.open() == history
    original.revoke_sources({"source_1031"})
    assert not _read(other)
    assert "episode_1031" not in other.open().ledger.episodes


def test_restarted_undo_keeps_study_archive_intact(tmp_path: Path, history: GraphState) -> None:
    writer = _seed(tmp_path, history)
    before = {p: p.read_bytes() for p in tmp_path.glob("me-graph-*.part")}
    assert before
    edit = writer.remember(text="Prefer metric units.", area="chat", chat_id="dialogue",
                           source_id="request", answer_id="saved", epoch=history.controls.epoch)
    cold = MeGraphStore(tmp_path)
    created = cold.open().edits[edit]
    assert cold.undo(edit).deleted
    assert writer.open().entries[created.entry_id][-1].deleted
    with pytest.raises(MeConflict):
        MeGraphStore(tmp_path).undo(edit)
    assert "allow_attempt" in _read(writer)
    assert MeGraphStore(tmp_path).open().ledger == history.ledger
    assert before == {p: p.read_bytes() for p in tmp_path.glob("me-graph-*.part")}


def test_late_feedback_does_not_reactivate_expired_or_paused_reply_with_archive(
    tmp_path: Path, history: GraphState,
) -> None:
    _seed(tmp_path, history)
    before = {p: p.read_bytes() for p in tmp_path.glob("me-graph-*.part")}
    assert before
    now = datetime(2026, 1, 1, tzinfo=UTC)

    def restart() -> MeGraphStore:
        return MeGraphStore(tmp_path, clock=lambda: now.isoformat(),
                            unknown_reply_lifetime=timedelta(days=30))

    writer = restart()
    epoch = history.controls.chat_epoch
    writer.record_reply(_reply(history, "known"))
    writer.record_reply(_reply(history, "unknown"))
    now += timedelta(days=29)
    restart().react("known", epoch, "feedback", 3, {"table": "confirmed"})
    now += timedelta(days=1)
    restart().react("unknown", epoch, "late", 4, {"table": "confirmed"})
    active = writer.open()
    assert set(active.replies.attempts) == {"known"}
    paused = writer.set_controls(active.revision, chat=False)
    resumed = writer.set_controls(paused.revision, chat=True)
    assert resumed.controls.chat_epoch != epoch
    restart().react("known", epoch, "stale", 5, {"table": "corrected"})
    final = restart().open()
    assert final.revision == resumed.revision
    assert final.replies.attempts["known"].reactions["table"].outcome == "confirmed"
    assert final.ledger == history.ledger
    assert before == {p: p.read_bytes() for p in tmp_path.glob("me-graph-*.part")}
