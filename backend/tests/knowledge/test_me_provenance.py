from pathlib import Path

import pytest

from skaz.knowledge.me import MeConflict, MeError
from skaz.knowledge.me.graph import MeGraphStore
from skaz.knowledge.me.policy import TurnContext, entry_status, profile_block, resolve
from skaz.knowledge.me.store import MeStore
from skaz.knowledge.me.vault import MeVault


@pytest.mark.parametrize("keep", [False, True])
def test_discard_only_derived_versions(tmp_path: Path, keep: bool) -> None:
    v1 = MeStore(MeVault(tmp_path))
    v1.update("profile", text="Initial")
    v1.agent_edit("append", skill_id="profile", text="Private source", chat_id="a", message_id="m")
    v1.update("profile", text="Independent replacement")
    graph = MeGraphStore(tmp_path)
    graph.open()
    graph.revoke_sources({"m"}, scope="a", keep_experience=keep)
    current = MeGraphStore(tmp_path).open()
    assert [v.text for v in current.entries["profile"]] == ["Initial", "Independent replacement"]
    assert not current.edits and "Private source" not in current.model_dump_json()


@pytest.mark.parametrize("independent", [True, False])
def test_new_versions_keep_dependencies_until_confirmed(tmp_path: Path, independent: bool) -> None:
    store = MeGraphStore(tmp_path)
    store.remember(text="Declared content", chat_id="a", source_id="s", answer_id="r",
                   area="chat", epoch=store.current_epoch(), scoped=False)
    key = next(iter(store.open().entries))
    text = "Entire replacement" if independent else "Declared content and more"
    store.update(key, 1, text=text, independent=independent)
    store.revoke_sources({"s"})
    after = store.open()
    assert not after.edits
    assert (key in after.entries) is independent
    assert "Declared content" not in after.model_dump_json()


def test_restore_does_not_expand_privacy(tmp_path: Path) -> None:
    store = MeGraphStore(tmp_path)
    personal = store.create(text="Private fact", area="personal")
    changed = store.update(personal.id, personal.revision, area="chat", text="Answer in English.")
    state = store.set_controls(changed.revision, personal=False)
    with pytest.raises(MeConflict) as conflict:
        store.restore(personal.id, changed.revision, personal.revision)
    assert conflict.value.code == "restore_scope_conflict"
    assert MeGraphStore(tmp_path).open() == state


def test_answer_retry_reuses_original_edit_without_extending_undo(tmp_path: Path) -> None:
    store = MeGraphStore(tmp_path)

    def submit(answer: str, text: str = "Remember this language preference") -> str:
        return store.remember(text=text, area="chat", chat_id="one", source_id="question-edition",
                              answer_id=answer, epoch=store.current_epoch())

    edit = submit("initial")
    state = store.open()
    assert submit("initial") == submit("regenerated") == edit
    with pytest.raises(MeConflict):
        submit("regenerated", "A different preference")
    assert store.open() == state
    store.undo(edit)
    with pytest.raises(MeConflict):
        submit("late")


def test_old_v2_relinks_global_edits_before_revocation(tmp_path: Path) -> None:
    store = MeGraphStore(tmp_path)
    store.remember(text="Sensitive source text", area="personal", chat_id="origin",
                   source_id="edition", answer_id="answer", epoch=store.current_epoch(), scoped=False)
    key = next(iter(store.open().entries))
    store.update(key, 1, text="Sensitive source text plus a correction")
    unrelated = store.create(text="Keep independently", area="chat")
    # The original v2 linked the chat only via its receipt, even for a global entry.
    raw = store.open().model_dump(mode="json")
    raw.pop("generation")
    for versions in raw["entries"].values():
        for entry in versions:
            for field in ("source_chats", "source_messages", "legacy_kind"):
                entry.pop(field)
    store.vault.write(raw)
    fresh = MeGraphStore(tmp_path)
    fresh.revoke_sources(set(), scope="origin")
    after = MeGraphStore(tmp_path).open()
    assert "Sensitive source text" not in after.model_dump_json()
    assert after.entries == {unrelated.id: [unrelated]}


def test_legacy_revert_to_pre_append_text_is_independent(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    legacy.update("profile", text="Original manual preference")
    legacy.agent_edit("append", chat_id="chat", message_id="source", skill_id="profile",
                      text="Extra detail from the chat")
    legacy.restore("profile", 1)
    store = MeGraphStore(tmp_path)
    store.open()
    store.revoke_sources({"source"}, scope="chat")
    state = MeGraphStore(tmp_path).open()
    assert store.current(state, "profile").text == "Original manual preference"
    assert "Extra detail" not in state.model_dump_json()


def test_legacy_partial_rewrite_preserves_dependency(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    legacy.update("profile", text="Initial manual note")
    legacy.agent_edit("append", chat_id="chat", message_id="source", skill_id="profile",
                      text="Enrolled at the school of engineering.")
    legacy.update("profile", text="Currently enrolled at the school of engineering, part time.")
    store = MeGraphStore(tmp_path)
    store.open()
    store.revoke_sources({"source"})
    state = MeGraphStore(tmp_path).open()
    assert state.entries["profile"][-1].deleted
    assert state.entries["profile"][0].text == "Initial manual note"
    assert "engineering" not in state.model_dump_json()


def test_ambiguous_legacy_agent_version_cannot_be_restored(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    item = legacy.create("Example skill", "Description", "First unknown origin", source="agent")
    store = MeGraphStore(tmp_path)
    initial = store.current(store.open(), item.id)
    later = store.update(item.id, initial.revision, enabled=False)
    with pytest.raises(MeConflict):
        store.restore(item.id, later.revision, initial.revision)


def test_scoped_entry_cannot_be_reassigned_from_a_chat_to_a_deck(tmp_path: Path) -> None:
    store = MeGraphStore(tmp_path)
    store.remember(text="Explain in English", chat_id="context", source_id="question",
                   answer_id="answer", area="chat", epoch=store.current_epoch())
    state = store.open()
    entry_id = next(iter(state.entries))
    with pytest.raises(MeError):
        store.update(entry_id, state.revision, area="practice", text="Explain in English")
    assert store.open() == state
    updated = store.update(entry_id, state.revision, area="personal", text="I study English")
    assert updated.scope == "context"


def test_undo_created_entry_has_a_content_free_tombstone(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path)
    edit = graph.remember(text="A private statement", chat_id="discussion", source_id="question",
                          answer_id="answer", area="personal", epoch=graph.current_epoch())
    removed = graph.undo(edit)
    assert removed.deleted and not removed.enabled and removed.text == ""
    reopened = MeGraphStore(tmp_path)
    assert reopened.open().edits[edit].undone
    with pytest.raises(MeConflict):
        reopened.undo(edit)
    with pytest.raises(MeConflict):
        reopened.remember(text="A private statement", chat_id="discussion", source_id="question",
                          answer_id="retry", area="personal", epoch=reopened.current_epoch())


def test_undo_legacy_procedure_deletion_restores_only_that_procedure(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    procedure = legacy.create("My outline", "For monthly review", "Read and annotate")
    deletion = legacy.agent_edit("delete", chat_id="origin", message_id="answer", skill_id=procedure.id)
    graph = MeGraphStore(tmp_path)
    assert graph.open().entries[procedure.id][-1].deleted
    restored = graph.undo(deletion.id)
    assert restored.kind == "procedure" and restored.text == procedure.text and not restored.deleted
    graph.revoke_sources({"answer"}, scope="origin")
    assert graph.current(graph.open(), procedure.id).text == procedure.text


@pytest.mark.parametrize("keep", [False, True])
def test_legacy_merged_sentences_do_not_lose_the_added_source(tmp_path: Path, keep: bool) -> None:
    legacy = MeStore(MeVault(tmp_path))
    base = "My research is about river ecology."
    legacy.update("profile", text=base)
    legacy.agent_edit("append", chat_id="discussion", message_id="source", skill_id="profile",
                      text="I work at the Northern Estuary Institute.")
    legacy.update("profile", text="My research is about river ecology at the Northern Estuary Institute.")
    legacy.update("how-to-work", text="Please use an example for ecology.")
    store = MeGraphStore(tmp_path)
    store.open()
    store.revoke_sources({"source"}, scope="discussion", keep_experience=keep)
    state = MeGraphStore(tmp_path).open()
    assert "Estuary" not in state.model_dump_json()
    assert state.entries["profile"][-1].deleted and state.entries["profile"][0].text == base
    assert "example for ecology" in profile_block(state, "other")


def test_legacy_shared_description_does_not_survive_its_author(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    skill = legacy.create("Analysis recipe", "For reviews", "Outline")
    legacy.agent_edit("append", chat_id="discussion", message_id="source", skill_id=skill.id,
                      description="Sensitive lab membership", text="Private addendum")
    legacy.update(skill.id, text="List the hypotheses in order")
    store = MeGraphStore(tmp_path)
    assert store.open().entries[skill.id][-1].description == "Sensitive lab membership"
    store.revoke_sources({"source"})
    after = MeGraphStore(tmp_path).open()
    assert [v.text for v in after.entries[skill.id]] == ["Outline", "List the hypotheses in order"]
    assert all(v.title == "Analysis recipe" for v in after.entries[skill.id])
    assert "Sensitive lab" not in after.model_dump_json()


def test_legacy_restore_keeps_the_confirmation_requirement(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    legacy.agent_edit("append", chat_id="discussion", message_id="source", skill_id="profile",
                      text="I collect old atlases")
    legacy.update("profile", text="I study music")
    legacy.restore("profile", 1)
    graph = MeGraphStore(tmp_path)
    old = graph.current(graph.open(), "profile")
    assert "atlases" not in profile_block(graph.open(), "other")
    assert entry_status(old) == "needs_context"
    graph.update(old.id, old.revision, text=old.text)
    assert "atlases" in profile_block(graph.open(), "other")
    graph.revoke_sources({"source"})
    assert "atlases" not in MeGraphStore(tmp_path).open().model_dump_json()


@pytest.mark.parametrize("independent", [False, True])
def test_confirmed_search_stays_in_search(tmp_path: Path, independent: bool) -> None:
    legacy = MeStore(MeVault(tmp_path))
    legacy.update("search", text="Prefer technical books")
    graph = MeGraphStore(tmp_path)
    old = graph.current(graph.open(), "search")
    revised = graph.update(old.id, old.revision, text="Prioritize peer reviewed articles",
                           independent=independent)
    after = MeGraphStore(tmp_path).open()
    assert revised.text not in profile_block(after, "another")
    assert entry_status(revised) == "needs_context"
    search = TurnContext("another", "Find sources", "unknown", False, search_scope=True)
    assert revised.text in resolve(after, search).block


def test_revoking_agent_created_name_keeps_independent_body_under_opaque_id(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    edit = legacy.agent_edit("create", chat_id="discussion", message_id="source", title="Orchid lodge",
                             description="Monthly dues", text="List the expenses")
    legacy.update(edit.skill_id, text="Review the catalogue")
    graph = MeGraphStore(tmp_path)
    graph.open()
    graph.revoke_sources({"source"})
    cold = MeGraphStore(tmp_path).open()
    assert "orchid" not in cold.model_dump_json().lower()
    assert "Monthly dues" not in cold.model_dump_json()
    active = [rows[-1] for rows in cold.entries.values() if rows[-1].text]
    assert len(active) == 1 and active[0].text == "Review the catalogue"
    assert not active[0].deleted and not active[0].title
    assert MeGraphStore(tmp_path).open().entries == cold.entries


def test_single_borrowed_line_cannot_be_labeled_an_independent_replacement(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    legacy.update("profile", text="I like reading")
    legacy.agent_edit("append", chat_id="discussion", message_id="source", skill_id="profile",
                      text="I work in Marseilles.")
    graph = MeGraphStore(tmp_path)
    initial = graph.open()
    with pytest.raises(MeError):
        graph.update("profile", 2, text="I work in MARSEILLES", independent=True)
    assert graph.open() == initial
    # The pre-existing personal statement is not owned by this append.
    graph.update("profile", 2, text="I like reading", independent=True)
    graph.revoke_sources({"source"})
    assert graph.current(graph.open(), "profile").text == "I like reading"


def test_independent_replacement_keeps_user_named_procedure_usable(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    manual = legacy.create("Annual review", "After the semester", "Summarize grades")
    legacy.agent_edit("append", chat_id="discussion", message_id="source", skill_id=manual.id,
                      text="Private addendum")
    graph = MeGraphStore(tmp_path)
    graph.update(manual.id, 2, text="List the new goals", independent=True)
    graph.revoke_sources({"source"})
    cold = MeGraphStore(tmp_path).open()
    assert cold.entries[manual.id][-1].title == manual.title
    context = TurnContext("another", "Use my annual review.", "unknown", False)
    assert "List the new goals" in resolve(cold, context).block
    assert "addendum" not in cold.model_dump_json()


def test_manually_renamed_procedure_keeps_the_new_title_but_not_the_old_slug(tmp_path: Path) -> None:
    legacy = MeStore(MeVault(tmp_path))
    edit = legacy.agent_edit("create", chat_id="discussion", message_id="source", title="Orchid lodge",
                             description="Monthly dues", text="List the expenses")
    legacy.update(edit.skill_id, text="Summarize the readings", title="Learning diary")
    graph = MeGraphStore(tmp_path)
    graph.open()
    graph.revoke_sources({"source"})
    state = MeGraphStore(tmp_path).open()
    assert "orchid" not in state.model_dump_json().lower()
    context = TurnContext("another", "Use my learning diary.", "unknown", False)
    assert "Summarize the readings" in resolve(state, context).block
