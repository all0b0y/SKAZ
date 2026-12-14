"""A deck uses structured calls without a live consumer. Their streamed output still costs budget."""
from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.engine import AgentTurn, Completed, ModelOption, TextDelta, TurnMessage, Usage
from skaz.knowledge.agents.fake import FakeEngine
from skaz.knowledge.ingest.budget import BudgetReached
from skaz.knowledge.ingest.execution import DraftExecution, ProcessingProfile, execution_scope, run_wiki_turn
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService

from .ingest_support import PatternDetector, add_material


async def test_deck_preview_stops_a_long_answer_before_publication(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    """[feature:materials.cards] Stop a long stream even when its JSON would have been valid."""
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    fact = "A week has seven days."
    mid = add_material(runtime.kb, "Time", "Days", [FragmentInput(text=fact)], kind="pdf")
    payload = json.dumps({"cards": [
        {"question": f"Question {i}?", "answer": "x" * 800,
         "citations": [{"material_id": mid, "seg": 1, "quote": fact}]} for i in range(24)
    ]})
    chunks = [TextDelta("", payload[i:i + 1000]) for i in range(0, len(payload), 1000)]
    engine = FakeEngine(script=[*chunks, Completed("")])
    runtime.kb_ingest.engines = lambda _: engine
    runtime.kb_ingest.detector = PatternDetector()
    runtime.kb_ingest.update_settings(budget=10_000)
    body = {"sources": [mid], "count": None, "kind": "qa"}
    response = await kb_client.post("/kb/study/decks/preview", json=body)
    assert response.status_code == 503
    assert "budget" in response.json()["detail"]
    assert len(engine.turns) == 1 and not engine.active_runs()
    assert not runtime.kb.pages(kind="deck")


TURN = AgentTurn("turn", (TurnMessage("user", "x"),), instructions="OK", tools=None)
PROFILE = ProcessingProfile("codex", "selected", "low", "en")
MODEL = ModelOption("selected", "Selected", ("low",))


async def test_budget_charges_the_piece_that_stopped_the_stream(ready: KnowledgeService) -> None:
    # Three input characters and five output characters exceed seven. The last delta stays unread.
    scope = DraftExecution(ready.db, "draft", "draft", PROFILE, budget=7)
    engine = FakeEngine(models=[MODEL], script=[
        TextDelta("", "ab"), TextDelta("", "cde"), TextDelta("", "unread"), Completed(""),
    ])
    with execution_scope(scope), pytest.raises(BudgetReached) as stopped:
        await run_wiki_turn(engine, TURN)
    assert stopped.value.spent == 8 and not stopped.value.progressed
    assert scope.spent() == (8, 0)
    assert scope.totals["output_characters"] == 5 and scope.totals["failed_calls"] == 1
    assert not engine.active_runs()


@pytest.mark.parametrize(("budget", "pieces"), [(None, ["ab", "cde"]), (8, ["ab", "cde"]), (4, ["abcde"])])
async def test_complete_answer_is_charged_once_with_or_without_a_budget(
    ready: KnowledgeService, budget: int | None, pieces: list[str],
) -> None:
    # A complete single-piece reply is retained. Its full cost counts against the next request.
    scope = DraftExecution(ready.db, "draft", "draft", PROFILE, budget=budget)
    engine = FakeEngine(models=[MODEL], script=[
        *(TextDelta("", part) for part in pieces), Completed("", Usage(input_tokens=2, output_tokens=3)),
    ])
    with execution_scope(scope):
        result = await run_wiki_turn(engine, TURN)
        if budget is not None:
            with pytest.raises(BudgetReached) as stopped:
                await run_wiki_turn(engine, TURN)
            assert stopped.value.progressed and stopped.value.spent == 8
    assert result.text == "abcde" and isinstance(result.terminal, Completed)
    assert scope.spent() == (8, 1)
    assert scope.totals["calls"] == 1 and scope.totals["output_tokens"] == 3
    [turn] = engine.turns
    assert (turn.model, turn.effort) == ("selected", "low")
