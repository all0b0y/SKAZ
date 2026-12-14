"""A long concept can need several calls before one disagreement check is safe to apply."""
from __future__ import annotations

import json

import pytest

from skaz.knowledge.decisions.protocol import Answer, Question, Undecided, YesNoAnswer
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.wiki import discrepancy, repeats
from skaz.knowledge.wiki.prompts import discrepancy_prompt
from skaz.knowledge.wiki.statements import page_statements

from .wiki_support import DISCREPANCIES, ENTROPY_TITLE, TwoSources, two_sources

REPEAT = json.dumps({"conflicts": [], "repeats": [{"new": 1, "existing": 2}]})
CONFLICT = json.dumps({"conflicts": [{"new": 1, "existing": 2}]})


def _confirm_repeat(question: Question) -> Answer:
    if question.question == repeats.QUESTION:
        return YesNoAnswer(0.95)
    return Undecided("leave it to the agent")


async def _pending(kb: KnowledgeService) -> TwoSources:
    case = await two_sources(kb, conflict=False, answer=_confirm_repeat)
    # As after an interrupted run, both sources on the page need comparison.
    page = case.concept_id(ENTROPY_TITLE)
    with kb.db.write() as db:
        db.execute("DELETE FROM wiki_checked WHERE page_id = ?", (page,))
    return case


async def _run(case: TwoSources) -> list[str]:
    start = len(case.wiki.turns(DISCREPANCIES))
    job = await case.service.find_connections([case.concept_id(ENTROPY_TITLE)])
    await case.service.jobs.wait(job.id)
    record = case.ingest.job(job.id)
    assert record.state == "done", record.error
    assert record.counters["parts_done"] == record.counters["parts_total"] == 1
    return [turn.messages[0].content for turn in case.wiki.turns(DISCREPANCIES)[start:]]


async def test_a_conflict_in_a_later_window_prevents_an_earlier_repeat_merge(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = await _pending(ready)
    page = case.concept_id(ENTROPY_TITLE)
    before = page_statements(ready, page)
    old = [item for item in before if item.material_id == case.lecture]
    new = [item for item in before if item.material_id == case.textbook]
    monkeypatch.setattr(discrepancy, "MAX_NEW", 1)
    monkeypatch.setattr(discrepancy, "MAX_EXISTING", 1)
    case.wiki.queues[DISCREPANCIES] = [REPEAT, CONFLICT]
    prompts = await _run(case)
    assert len(prompts) == 4
    for left in new:
        for right in old:
            assert sum(left.text in prompt and right.text in prompt for prompt in prompts) == 1
    [notice] = [item for item in ready.notifications() if item.kind == "discrepancy"]
    assert [side["block_id"] for side in notice.payload["sides"]] == [old[1].block_id, new[0].block_id]
    assert page_statements(ready, page) == before
    assert await _run(case) == []


async def test_an_unusable_window_keeps_the_page_pending_and_defers_merges(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = await _pending(ready)
    page = case.concept_id(ENTROPY_TITLE)
    before = page_statements(ready, page)
    limit = max(len(discrepancy_prompt([(ENTROPY_TITLE, [a], [b])]))
                for a in before for b in before if a.material_id != b.material_id)
    monkeypatch.setattr(discrepancy, "MAX_BATCH_CHARS", limit)
    # The second window fails even after the normal repair attempt.
    case.wiki.queues[DISCREPANCIES] = [REPEAT, "not JSON", "not JSON"]
    await _run(case)
    assert page_statements(ready, page) == before
    prompts = await _run(case)
    assert len(prompts) == 4 and all(len(prompt) <= limit for prompt in prompts)
    assert await _run(case) == []
