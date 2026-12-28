from pathlib import Path

import pytest

from skaz.knowledge.me import MeConflict
from skaz.knowledge.me.graph import GraphUnavailable, MeGraphStore
from skaz.knowledge.me.store import MeStore
from skaz.knowledge.me.vault import MeVault


@pytest.mark.parametrize("phase", ["preparing", "verified", "graph"])
def test_late_v1_change_blocks_publication(
    tmp_path: Path, phase: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    old = MeStore(MeVault(tmp_path))
    old.update("profile", text="First")
    graph = MeGraphStore(tmp_path)
    write = graph.vault.write

    def interrupt(data: dict[str, object]) -> None:
        write(data)
        if data["phase"] == phase:
            raise RuntimeError

    monkeypatch.setattr(graph.vault, "write", interrupt)
    with pytest.raises(RuntimeError):
        graph.open()
    old.update("profile", text="Last")
    before = old.vault.path.read_bytes(), graph.vault.path.read_bytes()
    with pytest.raises(GraphUnavailable):
        MeGraphStore(tmp_path).open()
    assert before == (old.vault.path.read_bytes(), graph.vault.path.read_bytes())


def test_published_graph_fences_legacy_writer(tmp_path: Path) -> None:
    old = MeStore(MeVault(tmp_path))
    old.update("profile", text="First")
    graph = MeGraphStore(tmp_path)
    graph.open()
    with pytest.raises(MeConflict):
        old.update("profile", text="Too late")


def test_recovery_authorization_is_single_use_and_bound_to_failure(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path)
    graph.create(text="Private", area="personal")
    blob = graph.vault.path.read_bytes()
    graph.vault.path.write_bytes(b"unreadable")
    with pytest.raises(GraphUnavailable):
        graph.retry()
    token = graph.recovery_token()
    assert token
    assert graph.vault.path.read_bytes() == b"unreadable"
    graph.vault.path.write_bytes(blob)
    assert graph.retry().entries
    with pytest.raises(MeConflict):
        graph.reset_recovery(token)
    graph.vault.path.write_bytes(b"corrupt")
    token = graph.recovery_token()
    assert token
    state = graph.reset_recovery(token)
    assert not state.entries and not state.controls.enabled
    with pytest.raises(MeConflict):
        graph.reset_recovery(token)
    assert graph.open() == state


@pytest.mark.parametrize("phase", ["preparing", "verified", "graph"])
def test_unpublished_original_v2_resumes_migration_without_losing_legacy_versions(
    tmp_path: Path, phase: str,
) -> None:
    legacy = MeStore(MeVault(tmp_path))
    legacy.update("profile", text="First", enabled=False)
    legacy.update("profile", text="Last")
    legacy.set_enabled(False)
    graph = MeGraphStore(tmp_path)
    initial = graph.open()
    graph._ready.unlink()
    data = initial.model_dump(mode="json")
    data["phase"] = phase
    for key in ("generation", "last_erase"):
        data.pop(key)
    for key in ("chat_chosen", "study_chosen"):
        data["controls"].pop(key)
    for versions in data["entries"].values():
        for row in versions:
            for key in ("source_chats", "source_messages", "legacy_kind"):
                row.pop(key)
    graph.vault.write(data)
    after = MeGraphStore(tmp_path).open()
    assert after.phase == "graph" and not after.controls.enabled and not after.controls.personal
    assert [e.text for e in after.entries["profile"]] == ["First", "Last"]
    assert after == MeGraphStore(tmp_path).open()


@pytest.mark.parametrize("damage", ["missing_controls", "null_controls", "missing_permission",
                                    "empty_history", "mixed_id", "unknown_schema"])
def test_broken_v2_does_not_acquire_default_rights_or_replace_original(tmp_path: Path, damage: str) -> None:
    graph = MeGraphStore(tmp_path)
    entry = graph.create(text="Prefer small numbers", area="chat")
    graph.set_controls(graph.open().revision, enabled=False)
    data = graph.open().model_dump(mode="json")
    if damage == "missing_controls":
        data.pop("controls")
    elif damage == "null_controls":
        data["controls"] = None
        data.pop("generation")
    elif damage == "missing_permission":
        data["controls"].pop("enabled")
    elif damage == "empty_history":
        data["entries"][entry.id] = []
    elif damage == "mixed_id":
        data["entries"][entry.id][0]["id"] = "other"
    else:
        data["schema_version"] = 100
    graph.vault.write(data)
    before = graph.vault.path.read_bytes()
    with pytest.raises(GraphUnavailable):
        graph.retry()
    assert graph.vault.path.read_bytes() == before
    assert graph.recovery_token() is not None


def test_recovery_challenge_expires_on_publication_change(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path)
    graph.open()
    graph.vault.path.write_bytes(b"damaged")
    token = graph.recovery_token()
    assert token
    graph._ready.unlink()
    with pytest.raises(MeConflict):
        graph.reset_recovery(token)
    assert graph.vault.path.read_bytes() == b"damaged"
