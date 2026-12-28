"""Branch detection uses the same delivered history at compose, release and observation."""
from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import httpx
import pytest

from skaz.knowledge.me.graph import MeGraphStore
from skaz.knowledge.me.observations import SHARED_CHAT, Offer, TrustedEvent

from .test_bb_chat_mcp import _control, client  # noqa: F401
from .test_bb_turn_receipts import _compose, _dispatch
from .test_chat_history import _ask, _open


def _populate(graph: MeGraphStore) -> None:
    epoch = graph.set_controls(graph.open().revision, chat=True).controls.chat_epoch
    for i in range(6):
        opening = TrustedEvent(
            producer="chat", family="chat_return", scope=SHARED_CHAT, session_id=f"episode{i}", epoch=epoch,
            event_id=f"open-{i}", episode_id=f"episode-{i}", source_ref=f"source-{i}",
            context_key="branching", sequence=0, occurred_at=datetime(2026, 1, 1, tzinfo=UTC),
            kind="opportunity", actor="system",
            offered_set=(Offer(action="return_to_goal"), Offer(action="continue_branch")),
        )
        assert graph.observe(opening) == "accepted"
        assert graph.observe(opening.model_copy(update={
            "event_id": f"choice-{i}", "source_ref": f"result-{i}", "actor": "user", "kind": "choice",
            "selected": "return_to_goal", "uncued": True, "sequence": 1,
        })) == "accepted"


async def test_bb_prior_matches_first_and_subsequent_pivots(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    graph = kb_app.state.runtime.kb_me_graph
    _populate(graph)
    assert not graph.admitted
    fields, grant = await _open(client, "jump")
    for key in ("east", "west", "north"):
        await _ask(client, fields, grant, key, "Show direction", f"Direction {key}")
    for index, key in enumerate(("east", "west", "east", "west")):
        receipt = f"jump-{index}"
        message = {"message_id": f"ans-{key}", "text": f"Direction {key}"}
        args = {
            **fields, "request_id": receipt, "answer": message,
            "input": {"text": "Elaborate", "selection": {**message, "kind": "text", "intent": "explain"}},
        }
        if index == 1:
            monkeypatch.setattr(graph, "admitted", frozenset({"chat_return"}))
        elif index == 3:
            monkeypatch.setattr(graph, "admitted", frozenset())
        composed = await _control(client, "compose", {**args, "defer_profile": index == 2})
        assert composed.is_success, composed.text
        payload = composed.json()["text"]
        if index == 2:
            assert "return_to_goal" not in payload
            prepared = await _control(client, "check-dispatch", {
                **fields, "request_id": receipt, "release_profile": True,
            })
            assert prepared.is_success, prepared.text
            payload = prepared.text
        assert ("return_to_goal" in payload) == (index in (1, 2)), index
        assert (await _dispatch(client, fields, grant, receipt)).status_code == 204
        completion = {**fields, "request_id": receipt, "answer_id": f"ans-{receipt}", "text": "More."}
        for _ in range(2):
            assert (await _control(client, "complete-turn", completion)).status_code == 204
    [pattern] = graph.open().ledger.patterns.values()
    assert (pattern.positive, pattern.negative, pattern.unknown) == (6, 0, 3)


async def test_prior_excludes_completion_that_arrived_after_dispatch(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    graph = kb_app.state.runtime.kb_me_graph
    graph.set_controls(graph.open().revision, chat=True)
    fields, grant = await _open(client, "late")
    for key, text in (("before", "Compare these numbers."), ("after", "The table helped.")):
        assert (await _compose(client, fields, key, text)).is_success
        assert (await _dispatch(client, fields, grant, key)).status_code == 204
    for key, text in (("before", "| X | Y |\n| --- | --- |\n| 1 | 2 |"), ("after", "OK.")):
        done = {**fields, "request_id": key, "answer_id": f"ans-{key}", "text": text}
        assert (await _control(client, "complete-turn", done)).status_code == 204
    assert graph.open().replies.attempts["ans-before"].outcomes() == {"table": "unknown"}
