from pathlib import Path

from skaz.knowledge.me.graph import MeGraphStore


def test_explicit_unchanged_choice_and_epochs_are_independent(tmp_path: Path) -> None:
    a = MeGraphStore(tmp_path / "a", new_profile=True)
    b = MeGraphStore(tmp_path / "b")
    for graph in (a, b):
        before = graph.open()
        assert not (before.controls.chat or before.controls.study)
        state = graph.set_controls(before.revision, chat=False)
        assert state.revision > before.revision
        assert state.controls.chat_chosen and not state.controls.study_chosen
        assert state == MeGraphStore(graph.directory).open()
        state = graph.set_controls(state.revision, study=True)
        epoch = state.controls.study_epoch
        state = graph.set_controls(state.revision, chat=True)
        assert state.controls.study_epoch == epoch
        state = graph.set_controls(state.revision, enabled=False)
        assert state.controls.learning_epoch("study") is None
        state = graph.set_controls(state.revision, enabled=True)
        assert state.controls.learning_epoch("study") not in (None, epoch)
        assert graph.set_controls(state.revision, chat=True) == state
    assert a.open().controls.epoch != b.open().controls.epoch


def test_early_v2_learning_waits_for_a_separate_choice_per_source(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path)
    note = graph.create(text="Prefer diagrams", area="chat")
    state = graph.set_controls(graph.open().revision, study=True, chat=True)
    old = state.model_dump(mode="json")
    old.pop("generation")
    old.pop("last_erase")
    for source in ("chat", "study"):
        old["controls"].pop(f"{source}_chosen")
        old["controls"].pop(f"{source}_previous", None)
    graph.vault.write(old)
    before = graph.vault.path.read_bytes()

    paused = MeGraphStore(tmp_path).open()
    assert not paused.controls.study and not paused.controls.chat
    assert paused.controls.chat_previous is True and paused.controls.study_previous is True
    assert paused.controls.study_epoch != state.controls.study_epoch
    assert paused.controls.chat_epoch != state.controls.chat_epoch
    assert paused.controls.epoch != state.controls.epoch
    assert paused.controls.enabled and paused.controls.personal and note.id in paused.entries
    assert MeGraphStore(tmp_path).open() == paused
    assert graph.vault.path.read_bytes() == before

    chosen = graph.set_controls(paused.revision, study=True)
    assert chosen.controls.learning_epoch("study") not in (
        None, state.controls.study_epoch, paused.controls.study_epoch,
    )
    assert not chosen.controls.chat_chosen and chosen.controls.learning_epoch("chat") is None
    assert chosen.controls.study_chosen
    final = graph.set_controls(chosen.revision, chat=False)
    assert final.controls.chat_chosen and not final.controls.chat
    assert final == MeGraphStore(tmp_path).open()


def test_one_documented_choice_is_preserved_when_the_other_is_unknown(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path)
    chosen = graph.set_controls(graph.open().revision, study=True, chat=True)
    old = chosen.model_dump(mode="json")
    old["controls"].pop("study_chosen")
    graph.vault.write(old)
    state = graph.retry()
    assert state.controls.learning_epoch("chat") == chosen.controls.chat_epoch
    assert state.controls.study_previous is True and state.controls.learning_epoch("study") is None
    assert state.controls.study_epoch != chosen.controls.study_epoch
