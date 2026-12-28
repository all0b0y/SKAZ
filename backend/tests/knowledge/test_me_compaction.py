"""Maintenance publishes at most one encrypted history page and preserves evidence."""
from __future__ import annotations

import errno
from pathlib import Path
from typing import Any

import pytest

from skaz.knowledge.me import MeConflict
from skaz.knowledge.me.graph import GraphControls, GraphState, GraphUnavailable, MeGraphStore
from skaz.knowledge.me.observations import Ledger, reduce_event
from skaz.knowledge.me.vault import MeVault
from tests.knowledge.test_me_archive import _read, _reply, _seed
from tests.knowledge.test_me_graph_observations import observation


@pytest.fixture(scope="module")
def full() -> GraphState:
    controls = GraphControls(study=True, chat=True, study_chosen=True, chat_chosen=True)
    ledger = Ledger()
    revision = 0
    for i in range(1030):
        part = Ledger()
        for number in range(i, i + (5 if i == 1029 else 1)):
            for kind, choice in (("opportunity", None), ("choice", "allow_attempt")):
                event = observation(number, controls.study_epoch, kind=kind, choice=choice)
                event = event.model_copy(update={"scope": f"deck{i}"})
                revision += 1
                outcome, part = reduce_event(part, event, event.occurred_at, revision)
                assert outcome == "accepted"
        for field in ("patterns", "history", "episodes", "receipts"):
            getattr(ledger, field).update(getattr(part, field))
    return GraphState(revision=revision, controls=controls, ledger=ledger)


def _files(path: Path) -> set[Path]:
    return set(path.glob("me-graph-*.part"))


def test_idle_packs_one_page_and_pinned_snapshot_remains_readable(tmp_path: Path, full: GraphState) -> None:
    writer = _seed(tmp_path, full)
    cold = MeGraphStore(tmp_path)
    pinned = cold.open()
    before = _files(tmp_path)
    size = sum(file.stat().st_size for file in before)
    writer.maintain_replies()
    after = _files(tmp_path)
    assert len(after - before) == len(before - after) == 1
    assert size > sum(file.stat().st_size for file in after)
    assert pinned == full == cold.open() == writer.open() == MeGraphStore(tmp_path).open()
    assert "allow_attempt" in _read(cold)
    stable = _files(tmp_path)
    cold.record_reply(_reply(full))
    assert _files(tmp_path) == stable


def test_amending_one_pattern_reuses_index_and_unrelated_archive_pages(
    tmp_path: Path, full: GraphState,
) -> None:
    _seed(tmp_path, full)
    writer = MeGraphStore(tmp_path)
    original = writer.open()
    before = _files(tmp_path)
    target = next(row for row in original.ledger.patterns.values() if row.scope == "deck1029")
    changed = writer.set_pattern_enabled(target.id, target.revision, False)
    assert len(_files(tmp_path) & before) >= len(before) - 2
    current = MeGraphStore(tmp_path).open()
    assert current.ledger.history[target.id][-1] == changed
    assert current.ledger.episodes == full.ledger.episodes
    assert current.ledger.receipts == full.ledger.receipts


def test_compaction_resumes_stops_and_preserves_replay_and_retraction(
    tmp_path: Path, full: GraphState,
) -> None:
    _seed(tmp_path, full)
    steps = 0
    while True:
        store = MeGraphStore(tmp_path)
        before = _files(tmp_path)
        manifest = store.vault.path.read_bytes()
        store.maintain_replies()
        if before == _files(tmp_path):
            assert manifest == store.vault.path.read_bytes()
            break
        steps += 1
        assert steps <= len(before)
    assert steps > 1
    reader = MeGraphStore(tmp_path)
    assert reader.open() == full
    event = observation(1029, full.controls.study_epoch).model_copy(update={"scope": "deck1029"})
    assert reader.observe(event) == "duplicate"
    with pytest.raises(MeConflict):
        reader.observe(event.model_copy(update={"session_id": "other"}))
    assert "allow_attempt" in _read(reader)
    assert store.revoke_sources({"source_1029"})
    assert not _read(reader)
    assert reader.observe(event) == "ignored"
    assert "episode_1029" not in reader.open().ledger.episodes
    assert "episode_1030" in reader.open().ledger.episodes
    reader.erase(reader.open().revision)
    assert not _files(tmp_path)


@pytest.mark.parametrize("boundary", ["disk-full", "before", "after"])
def test_failed_compaction_preserves_one_complete_recoverable_snapshot(
    tmp_path: Path, full: GraphState, boundary: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    writer = _seed(tmp_path, full)
    files = _files(tmp_path)
    original = writer.vault.path.read_bytes()
    write = MeVault.write

    def interrupt(vault: MeVault, payload: dict[str, Any]) -> None:
        if vault.path.suffix == ".part" and boundary == "disk-full":
            raise OSError(errno.ENOSPC, "storage full")
        if vault.path == writer.vault.path:
            if boundary == "after":
                write(vault, payload)
            raise OSError("interrupted publication")
        write(vault, payload)

    with monkeypatch.context() as patch:
        patch.setattr(MeVault, "write", interrupt)
        with pytest.raises(GraphUnavailable):
            writer.maintain_replies()
    assert (original != writer.vault.path.read_bytes()) is (boundary == "after")
    recovered = MeGraphStore(tmp_path)
    assert recovered.open() == full
    assert len(_files(tmp_path)) == len(files)
    recovered.maintain_replies()
    assert MeGraphStore(tmp_path).open() == full


def _legacy_v3(path: Path, state: GraphState, *, incomplete: bool = False) -> MeGraphStore:
    from skaz.knowledge.me.archive import _Part

    store = _seed(path, state)
    raw = store.vault.read(strict=True)
    assert raw
    payload = state.ledger.model_dump(mode="json", include={"episodes", "receipts", "history"})
    if incomplete:
        del payload["episodes"]
    raw["parts"]["past"] = _Part.create(store.vault, payload).model_dump(mode="json")
    raw["parts"].pop("index_tags", None)
    store.vault.write(raw)
    return MeGraphStore(path)


def test_previous_v3_migrates_on_history_edit_without_rewriting_on_open(
    tmp_path: Path, full: GraphState,
) -> None:
    store = _legacy_v3(tmp_path, full)
    original = store.vault.path.read_bytes()
    assert store.open() == full
    store.maintain_replies()
    assert store.vault.path.read_bytes() == original
    target = next(iter(full.ledger.patterns.values()))
    changed = store.set_pattern_enabled(target.id, target.revision, False)
    migrated = MeGraphStore(tmp_path)
    assert migrated.open().ledger.history[target.id][-1] == changed
    migrated.maintain_replies()
    reopened = MeGraphStore(tmp_path).open()
    assert reopened.ledger.receipts == full.ledger.receipts
    assert reopened.ledger.episodes == full.ledger.episodes
    assert reopened.ledger.history[target.id][:-1] == full.ledger.history[target.id]


def test_incomplete_legacy_archive_cannot_be_republished_as_empty(tmp_path: Path, full: GraphState) -> None:
    store = _legacy_v3(tmp_path, full, incomplete=True)
    original = store.vault.path.read_bytes()
    target = next(iter(full.ledger.patterns.values()))
    with pytest.raises(GraphUnavailable):
        store.set_pattern_enabled(target.id, target.revision, False)
    assert store.vault.path.read_bytes() == original


def test_compactor_verifies_unpacked_bytes_before_publication(
    tmp_path: Path, full: GraphState, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import zlib

    writer = _seed(tmp_path, full)
    original = writer.vault.path.read_bytes()
    wrong = zlib.compress(b"{}")
    monkeypatch.setattr(zlib, "compress", lambda data: wrong)
    with pytest.raises(GraphUnavailable):
        writer.maintain_replies()
    assert writer.vault.path.read_bytes() == original
    assert MeGraphStore(tmp_path).open() == full


@pytest.mark.parametrize("damage", ["order", "missing", "duplicate", "tags"])
def test_corrupt_page_manifest_is_not_pruned_as_a_valid_generation(
    tmp_path: Path, full: GraphState, damage: str,
) -> None:
    store = _seed(tmp_path, full)
    manifest = store.vault.read(strict=True)
    assert manifest
    pages = manifest["parts"]["past"]["pages"]
    if damage == "order":
        pages.reverse()
    elif damage == "missing":
        pages.pop()
    elif damage == "duplicate":
        pages[1] = pages[0]
    else:
        del manifest["parts"]["index_tags"]
    store.vault.write(manifest)
    before = _files(tmp_path)
    with pytest.raises(GraphUnavailable):
        MeGraphStore(tmp_path).open()
    assert _files(tmp_path) == before


def test_deferred_snapshot_never_substitutes_history_after_withdrawal(
    tmp_path: Path, full: GraphState,
) -> None:
    writer = _seed(tmp_path, full)
    pinned = MeGraphStore(tmp_path).open()
    writer.maintain_replies()
    writer.revoke_sources({"source_1029"})
    with pytest.raises(GraphUnavailable):
        _ = pinned.ledger.episodes["episode_1029"]
    assert "episode_1029" not in MeGraphStore(tmp_path).open().ledger.episodes
    with pytest.raises(GraphUnavailable):
        _ = pinned.ledger.episodes["episode_1029"]


@pytest.mark.parametrize("damage", ["index", "tags", "both"])
def test_index_position_must_match_the_sealed_manifest(
    tmp_path: Path, full: GraphState, damage: str,
) -> None:
    store = _seed(tmp_path, full)
    manifest = store.vault.read(strict=True)
    assert manifest
    if damage != "tags":
        manifest["parts"]["index"].reverse()
    if damage != "index":
        manifest["parts"]["index_tags"].reverse()
    store.vault.write(manifest)
    before = _files(tmp_path)
    with pytest.raises(GraphUnavailable):
        MeGraphStore(tmp_path).open()
    assert _files(tmp_path) == before


@pytest.mark.parametrize("warm", [True, False])
@pytest.mark.parametrize("stage", ["pending", "committed", "erased"])
def test_cached_archive_must_recheck_withdrawal_before_lookup(
    tmp_path: Path, full: GraphState, stage: str, warm: bool,
) -> None:
    writer = _seed(tmp_path, full)
    pinned = MeGraphStore(tmp_path).open()
    key = next(row.id for row in full.ledger.patterns.values() if row.scope == "deck1029")
    if warm:
        assert pinned.ledger.episodes["episode_1029"] == full.ledger.episodes["episode_1029"]
        assert pinned.ledger.patterns[key] == full.ledger.patterns[key]
    if stage == "erased":
        writer.erase(full.revision)
    else:
        writer.revoke_sources({"source_1029"})
        if stage == "committed":
            assert "episode_1029" not in MeGraphStore(tmp_path).open().ledger.episodes
    with pytest.raises(GraphUnavailable):
        _ = pinned.ledger.episodes["episode_1029"]
    with pytest.raises(GraphUnavailable):
        _ = pinned.ledger.patterns[key]
    if stage != "erased":
        recovered = MeGraphStore(tmp_path).open()
        assert "episode_1029" not in recovered.ledger.episodes
        assert "episode_1030" in recovered.ledger.episodes


async def test_history_and_pages_only_decode_displayed_rows_off_the_event_loop(
    tmp_path: Path, full: GraphState, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from threading import get_ident

    from skaz.knowledge.api.me import graph_entries, graph_history, read_graph_entry
    from skaz.knowledge.me.archive import _Index
    from skaz.knowledge.me.observations import Hypothesis

    _seed(tmp_path, full)
    reader = MeGraphStore(tmp_path)
    loop = get_ident()
    lookup = _Index.__getitem__
    loaded: set[str] = set()
    workers: set[int] = set()

    def record(index: _Index, key: str) -> Hypothesis:
        workers.add(get_ident())
        loaded.add(key)
        return lookup(index, key)

    monkeypatch.setattr(_Index, "__getitem__", record)
    ids = list(full.ledger.patterns)
    for offset in (0, 500, len(ids) - 2, len(ids)):
        loaded.clear()
        page = await graph_entries(reader, offset, 5)
        expected = ids[offset:offset + 5]
        assert [row.id for row in page.entries] == expected
        assert page.next_offset == (offset + 5 if offset + 5 < len(ids) else None)
        assert loaded == set(expected)
    current = await read_graph_entry(ids[-1], reader)
    history = await graph_history(ids[-1], reader)
    assert current == history.versions[0]
    assert workers and loop not in workers


def test_withdrawal_while_loading_a_cold_snapshot_is_checked_on_return(
    tmp_path: Path, full: GraphState, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from skaz.knowledge.me.archive import _Pages

    writer = _seed(tmp_path, full)
    pinned = MeGraphStore(tmp_path).open()
    read = _Pages.read

    def withdraw(pages: _Pages, vault: MeVault) -> dict[str, Any]:
        rows = read(pages, vault)
        writer.revoke_sources({"source_1029"})
        return rows

    with monkeypatch.context() as patch:
        patch.setattr(_Pages, "read", withdraw)
        with pytest.raises(GraphUnavailable):
            _ = pinned.ledger.episodes["episode_1029"]
    assert "episode_1029" not in writer.open().ledger.episodes
