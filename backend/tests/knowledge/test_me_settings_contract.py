"""Public ME Graph settings routes, with a separate database and vault per test."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
import pytest

BASE = "/kb/me/entries"


def test_settings_only_explain_unconfirmed_learning_choices(tmp_path: Path) -> None:
    from skaz.knowledge.api.me import _settings
    from skaz.knowledge.me.graph import MeGraphStore

    state = MeGraphStore(tmp_path).open()
    controls = state.controls.model_copy(update={"study_previous": True, "chat_previous": False})
    paused = _settings(state.model_copy(update={"controls": controls}))
    assert paused.study_previous is True and paused.chat_previous is False
    chosen = controls.model_copy(update={"study_chosen": True, "chat_chosen": True})
    decided = _settings(state.model_copy(update={"controls": chosen}))
    assert decided.study_previous is None and decided.chat_previous is None


def test_unverified_import_is_explained_as_an_independent_rewrite(tmp_path: Path) -> None:
    from skaz.knowledge.api.me import _graph_entry
    from skaz.knowledge.me.graph import MeGraphStore

    store = MeGraphStore(tmp_path)
    entry = store.create(text="Use SI units.", area="chat")
    imported = entry.model_copy(
        update={"provenance_unknown": True, "origin": "agent", "kind": "legacy_import"}
    )
    row = _graph_entry(store.open(), imported)
    assert row.status == "needs_context" and row.depends_on_chat
    assert "source" in row.why and "rewrite" in row.why


def test_settings_distinguish_search_from_unknown_imports(tmp_path: Path) -> None:
    from skaz.knowledge.api.me import _graph_entry
    from skaz.knowledge.me.graph import MeGraphStore

    graph = MeGraphStore(tmp_path)
    entry = graph.create(text="Start with the catalogue.", area="chat")
    imported = entry.model_copy(update={"kind": "legacy_import", "legacy_kind": "search"})
    row = _graph_entry(graph.open(), imported)
    assert row.status == "needs_context" and "only during search" in row.why
    ambiguous = _graph_entry(graph.open(), imported.model_copy(update={"provenance_unknown": True}))
    assert "only during search" not in ambiguous.why and "rewrite" in ambiguous.why


def test_disabled_pattern_reasons_describe_the_blocking_control(tmp_path: Path) -> None:
    from skaz.knowledge.api.me import _graph_pattern
    from skaz.knowledge.me.graph import MeGraphStore
    from skaz.knowledge.me.observations import Hypothesis, forecast

    graph = MeGraphStore(tmp_path)
    state = graph.open()
    item = Hypothesis(
        id="local",
        revision=4,
        family="study_revision",
        context_key="quiz",
        scope="deck",
        positive=1,
        negative=0,
        unknown=0,
        sessions=1,
        supports=("decision",),
        counters=(),
        forecast=forecast([], "quiz"),
    )
    state = state.model_copy(update={"ledger": state.ledger.model_copy(update={"patterns": {item.id: item}})})
    assert "Learn from Study is off" in _graph_pattern(state, item, frozenset()).why
    paused = state.model_copy(update={"controls": state.controls.model_copy(update={"enabled": False})})
    assert "Use Me in chats is off" in _graph_pattern(paused, item, frozenset()).why
    earlier = item.model_copy(update={"revision": 3})
    assert _graph_pattern(state, earlier, frozenset()) == _graph_pattern(paused, earlier, frozenset())


async def test_late_edit_response_does_not_include_an_entry_forgotten_during_session_cleanup(
    tmp_path: Path,
) -> None:
    from unittest.mock import AsyncMock

    from skaz.knowledge.api.me import KbGraphUpdate, update_graph_entry
    from skaz.knowledge.me import MeNotFound
    from skaz.knowledge.me.graph import MeGraphStore

    graph = MeGraphStore(tmp_path)
    entry = graph.create(text="My original preference", area="chat")
    change = KbGraphUpdate(text="My updated preference", expected_revision=entry.revision)

    async def concurrent_forget() -> None:
        graph.forget(entry.id, graph.open().revision)

    chats = AsyncMock()
    chats.drop_graph_sessions.side_effect = concurrent_forget
    with pytest.raises(MeNotFound):
        await update_graph_entry(entry.id, change, graph, chats)
    assert not graph.open().entries


def test_undo_of_creation_does_not_echo_removed_text_or_claim_availability(tmp_path: Path) -> None:
    from skaz.knowledge.api.me import _graph_entry
    from skaz.knowledge.me.graph import MeGraphStore

    graph = MeGraphStore(tmp_path)
    receipt = graph.remember(
        text="An old instruction.",
        area="chat",
        chat_id="session",
        source_id="edition",
        answer_id="reply",
        epoch=graph.current_epoch(),
    )
    removed = graph.undo(receipt)
    result = _graph_entry(graph.open(), removed)
    assert result.text == "" and not result.enabled and result.status == "not_used"
    assert "An old instruction." not in result.model_dump_json()


async def test_reset_requires_fresh_confirmation_of_unreadable_vault(
    kb_client: httpx.AsyncClient,
    kb_app: Any,
) -> None:
    graph = kb_app.state.runtime.kb_me_graph
    saved = await _create(kb_client, "Use figures from the source.")
    path = graph.vault.path
    before = path.read_bytes()
    path.write_bytes(b"unreadable fixture")
    failed = (await kb_client.get("/kb/me")).json()
    assert failed["status"] == "recovery_required" and not failed["erase_pending"]
    assert failed["recovery_token"]
    assert (await kb_client.post("/kb/me/retry")).status_code == 503
    assert (await kb_client.delete("/kb/me/data", params={"expected_revision": 0})).status_code == 503
    assert path.read_bytes() == b"unreadable fixture"
    path.write_bytes(before)
    assert (await kb_client.post("/kb/me/retry")).is_success
    reset = "/kb/me/recovery/reset"
    stale = await kb_client.post(reset, json={"token": failed["recovery_token"]})
    assert stale.status_code == 409 and stale.json()["code"] == "stale_revision"
    assert (await kb_client.get(BASE)).json()["entries"] == [saved]
    path.write_bytes(b"second failure")
    token = (await kb_client.get("/kb/me")).json()["recovery_token"]
    fresh = await kb_client.post(reset, json={"token": token})
    assert fresh.is_success and fresh.json()["status"] == "ready"
    assert not any(fresh.json()[key] for key in ("enabled", "personal", "study", "chat"))
    assert (await kb_client.get(BASE)).json()["entries"] == []
    assert (await kb_client.post(reset, json={"token": token})).status_code == 409


async def _create(client: httpx.AsyncClient, text: str, area: str = "chat") -> dict[str, Any]:
    revision = (await client.get("/kb/me")).json()["revision"]
    response = await client.post(BASE, json={"text": text, "area": area, "expected_revision": revision})
    assert response.status_code == 201
    return dict(response.json())


async def test_settings_refresh_identifies_erasure_without_publishing_internal_generation(
    kb_client: httpx.AsyncClient,
    kb_app: Any,
) -> None:
    first = (await kb_client.get("/kb/me")).json()
    assert first["generation"] and first["generation"] != kb_app.state.runtime.kb_me_graph.open().generation
    await _create(kb_client, "Check the units.")
    changed = (await kb_client.get("/kb/me")).json()
    assert first["generation"] == changed["generation"]
    cleared = await kb_client.delete("/kb/me/data", params={"expected_revision": changed["revision"]})
    assert cleared.status_code == 200
    assert cleared.json()["generation"] != first["generation"]
    assert (await kb_client.get("/kb/me")).json() == cleared.json()


async def test_scoped_chat_entry_cannot_be_transferred_to_a_deck(
    kb_client: httpx.AsyncClient,
    kb_app: Any,
) -> None:
    graph = kb_app.state.runtime.kb_me_graph
    graph.remember(
        text="Use a concrete example.",
        area="chat",
        chat_id="original-chat",
        source_id="a-question",
        answer_id="reply",
        epoch=graph.current_epoch(),
    )
    [row] = (await kb_client.get(BASE)).json()["entries"]
    assert row["scoped"] and row["area"] == "chat"
    path = f"{BASE}/{row['id']}"
    body = {"area": "practice", "expected_revision": row["revision"], "text": row["text"]}
    assert (await kb_client.patch(path, json=body)).status_code == 422
    assert (await kb_client.get(path)).json() == row
    edited = await kb_client.patch(path, json={**body, "area": "personal"})
    assert edited.is_success and edited.json()["scoped"] and edited.json()["area"] == "personal"


async def test_settings_failures_preserve_both_the_reason_and_the_object(
    kb_client: httpx.AsyncClient,
) -> None:
    first = await _create(kb_client, "Use a diagram.")
    second = await _create(kb_client, "Explain the units.")
    path = f"{BASE}/{second['id']}"
    for text, revision, code in [
        ("  USE a  diagram. ", second["revision"], "duplicate_entry"),
        ("Give a numbered list.", first["revision"], "stale_revision"),
    ]:
        result = await kb_client.patch(
            path, json={"text": text, "area": "chat", "expected_revision": revision}
        )
        assert result.status_code == 409
        assert result.json()["code"] == code
        assert (await kb_client.get(path)).json() == second
    assert (await kb_client.delete(path, params={"expected_revision": second["revision"]})).status_code == 204
    assert (await kb_client.get(path + "/history")).status_code == 404
    assert (
        await kb_client.patch(
            path,
            json={
                "text": "Do not re-create this.",
                "expected_revision": second["revision"],
            },
        )
    ).status_code == 404
    assert (await kb_client.get(BASE)).json()["entries"] == [first]


@pytest.mark.parametrize("length", [3599, 3600, 3601])
async def test_settings_report_real_eligibility_without_truncation(
    kb_client: httpx.AsyncClient,
    length: int,
) -> None:
    text = "🚲" * length
    created = await _create(kb_client, text)
    assert created["text"] == text
    assert created["status"] == ("too_large" if length > 3600 else "ready")
    assert (created["size"], created["size_limit"], created["size_unit"]) == (length, 3600, "characters")
    assert (await kb_client.get(BASE)).json()["entries"] == [created]
    if length > 3600:
        shortened = await kb_client.patch(
            f"{BASE}/{created['id']}",
            json={
                "text": text[:-1],
                "area": "chat",
                "expected_revision": created["revision"],
            },
        )
        assert shortened.json()["status"] == "ready"


async def test_settings_restore_history_has_no_fabricated_current_access(
    kb_client: httpx.AsyncClient,
) -> None:
    entry = await _create(kb_client, "Write dates in words.")
    path = f"{BASE}/{entry['id']}"
    second = (
        await kb_client.patch(
            path,
            json={
                "text": "Use ISO dates.",
                "area": "chat",
                "expected_revision": entry["revision"],
            },
        )
    ).json()
    off = (
        await kb_client.patch(path, json={"enabled": False, "expected_revision": second["revision"]})
    ).json()
    rows = (await kb_client.get(path + "/history")).json()["versions"]
    assert [v["revision"] for v in rows] == [off["revision"], second["revision"], entry["revision"]]
    assert [v["status"] for v in rows] == ["not_used", "historical", "historical"]
    assert "disabled this entry" in rows[0]["why"]
    assert "disabled" not in rows[1]["why"]
    body = {"revision": entry["revision"], "expected_revision": off["revision"]}
    restored = (await kb_client.post(path + "/restore", json=body)).json()
    assert restored["text"] == entry["text"] and restored["enabled"] is False
    assert (await kb_client.post(path + "/restore", json=body)).status_code == 409


async def test_settings_snapshot_correction_and_forget_when_learning_is_off(
    kb_client: httpx.AsyncClient,
    kb_app: Any,
) -> None:
    from skaz.knowledge.me.experience import Attempt, Situation

    graph = kb_app.state.runtime.kb_me_graph
    graph.set_controls(graph.open().revision, chat=True)
    epoch = graph.source_epoch("chat")
    graph.record_reply(
        Attempt(
            chat="discussion",
            question="ask",
            answer="delivered",
            epoch=epoch,
            shapes=("table",),
            situation=Situation(words=frozenset({"transport"})),
        )
    )
    graph.react("delivered", epoch, "feedback", 1, {"table": "confirmed"})
    [pattern] = (await kb_client.get(BASE)).json()["entries"]
    assert pattern["status"] == "shadow" and pattern["snapshot_only"] is True
    path = f"{BASE}/{pattern['id']}"
    assert (await kb_client.get(path + "/history")).json()["versions"] == [pattern]
    invalid = await kb_client.patch(
        path,
        json={
            "text": "Use graphs.",
            "area": "personal",
            "expected_revision": pattern["revision"],
        },
    )
    assert invalid.status_code == 422
    assert (await kb_client.get(path)).json() == pattern
    corrected = await kb_client.patch(
        path,
        json={
            "text": "Use graphs.",
            "area": "chat",
            "expected_revision": pattern["revision"],
        },
    )
    assert corrected.status_code == 200 and corrected.json()["kind"] == "instruction"
    disabled = (await kb_client.get(path)).json()
    assert not disabled["enabled"] and "disabled this pattern" in disabled["why"]
    graph.set_controls(graph.open().revision, chat=False, study=False, enabled=False)
    page = (await kb_client.get(BASE, params={"offset": 1, "limit": 1})).json()
    [off] = page["entries"]
    assert off["status"] == "not_used" and off["id"] == pattern["id"]
    assert "Use Me in chats is off" in off["why"]
    assert (
        await kb_client.delete(path, params={"expected_revision": pattern["revision"]})
    ).status_code == 409
    assert (await kb_client.delete(path, params={"expected_revision": off["revision"]})).status_code == 204
    graph.set_controls(graph.open().revision, enabled=True, chat=True)
    assert (await kb_client.get(path + "/history")).status_code == 404
    [rule] = (await kb_client.get(BASE)).json()["entries"]
    assert rule["text"] == "Use graphs." and rule["status"] == "ready"


async def test_settings_explain_observed_choices_per_revision(
    kb_client: httpx.AsyncClient, kb_app: Any
) -> None:
    from datetime import UTC, datetime

    from skaz.knowledge.me.observations import SHARED_CHAT, Offer, TrustedEvent

    graph = kb_app.state.runtime.kb_me_graph
    graph.set_controls(graph.open().revision, chat=True)
    for index in range(2):
        event = TrustedEvent(
            producer="chat",
            family="chat_return",
            scope=SHARED_CHAT,
            session_id=f"session_{index}",
            epoch=graph.source_epoch("chat"),
            event_id=f"open_{index}",
            episode_id=f"case_{index}",
            source_ref=f"source_{index}",
            context_key="branching",
            sequence=0,
            occurred_at=datetime.now(UTC),
            kind="opportunity",
            actor="system",
            offered_set=(
                Offer(action="return_to_goal", position=0),
                Offer(action="continue_branch", position=1),
            ),
        )
        assert graph.observe(event) == "accepted"
        assert (
            graph.observe(
                event.model_copy(
                    update={
                        "event_id": f"outcome_{index}",
                        "actor": "user",
                        "kind": "choice",
                        "sequence": 1,
                        "selected": "return_to_goal",
                        "uncued": True,
                    }
                )
            )
            == "accepted"
        )
    [pattern] = (await kb_client.get(BASE)).json()["entries"]
    path = f"{BASE}/{pattern['id']}"
    history = (await kb_client.get(path + "/history")).json()["versions"]
    assert history[0] == pattern
    assert (pattern["choices"], pattern["sessions"]) == (2, 2)
    older = next(v for v in history if v["choices"] == 1 and v["sessions"] == 1)
    assert older["why"] != pattern["why"] and older["status"] == "historical"
    graph.set_controls(graph.open().revision, chat=False)
    refreshed = (await kb_client.get(path + "/history")).json()["versions"]
    assert refreshed[0]["status"] == "not_used"
    assert refreshed[1:] == history[1:]
    assert (
        await kb_client.delete(path, params={"expected_revision": pattern["revision"]})
    ).status_code == 204
    assert (await kb_client.get(path + "/history")).status_code == 404
