"""The corrections layer and exclusion list can change while the writing engine is answering."""
from __future__ import annotations

import asyncio

import pytest

from skaz.knowledge.agents.engine import AgentTurn
from skaz.knowledge.ingest.prompts import CONCEPTS_SCHEMA_TITLE
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.service import SourceEvent
from skaz.knowledge.wiring import AutoIngest

from .ingest_support import ScriptedWiki, add_material, settle, wait_finished
from .wiki_support import (
    LECTURE_CONCEPTS,
    LECTURE_NOTES,
    RECOGNITION,
    correction,
    corrections,
    ingest_done,
    settle_wiki,
    wired,
)


@pytest.mark.parametrize("when", ["first", "refresh", "restore", "followup"])
async def test_one_followup_for_a_change_during_writing(ready: KnowledgeService, when: str) -> None:
    gate = asyncio.Event()
    gate.set()
    once = LECTURE_CONCEPTS.replace("беспорядка", "без порядка")
    twice = once.replace("кинетическую", "кинетичную")

    def hold(_: AgentTurn) -> str:
        gate.clear()
        return once if when == "refresh" else LECTURE_CONCEPTS

    def hold_again(_: AgentTurn) -> str:
        gate.clear()
        return once

    proposals = corrections(correction(1, "беспорядка", "без порядка"),
                            correction(2, "кинетическую", "кинетичную"))
    wiki = ScriptedWiki(gate=gate, answers={RECOGNITION: [proposals]}, notes=[
        LECTURE_NOTES, LECTURE_NOTES.replace("беспорядка", "без порядка"),
        LECTURE_NOTES.replace("беспорядка", "без порядка")])
    ingest, service = wired(ready, wiki)
    mid = add_material(ready, "Физика", "Лекция 8")
    excluded = ready.require().read_material(mid).directory / ".skaz" / "excluded.json"
    if when == "restore":
        excluded.write_text("[2]")
    queue = wiki.queues[CONCEPTS_SCHEMA_TITLE]
    if when == "refresh":
        queue.append(LECTURE_CONCEPTS)
        await ingest_done(ingest, mid)
        await settle_wiki(service, ingest)
    queue.extend([hold, hold_again if when == "followup" else
                  twice if when == "refresh" else LECTURE_CONCEPTS if when == "restore" else once])
    if when == "refresh":
        _, entries = service.corrections.corrections(mid)
        job = (await service.change_correction(entries[0].id, "accept")).job
        assert job
    else:
        job = await ingest.request_ingest(mid)
    await settle(lambda: not gate.is_set())
    _, entries = service.corrections.corrections(mid)
    if when == "restore":
        excluded.write_text('[{"seg":2,"restored":true}]')
        auto = AutoIngest(ready, ingest)
        auto(SourceEvent("fragment_restored", mid, 2))
        await asyncio.gather(*auto.running)
    else:
        await service.change_correction(entries[int(when == "refresh")].id, "accept")
    gate.set()
    assert (await wait_finished(ingest, job.id)).state == "done"
    if when == "followup":
        await settle(lambda: not gate.is_set() or not ingest.busy)
        assert not gate.is_set()
        await service.change_correction(entries[1].id, "accept")
        gate.set()
    await settle_wiki(service, ingest)
    refreshes = [j for j in ingest.list_jobs(material_id=mid) if j.kind == "refresh" and j.id != job.id]
    assert len(refreshes) == 1
    quotes = [c.quote for page in ready.pages(kind="concept") for entry in ready.page(page.id).entries
              for c in entry.citations if c.quote]
    if when == "restore":
        assert any("кинетическую" in q for q in quotes)
    else:
        assert any("без порядка" in q for q in quotes) and all("беспорядка" not in q for q in quotes)
        if when in ("refresh", "followup"):
            assert all("кинетическую" not in q for q in quotes)
        if when == "refresh":
            assert any("кинетичную" in q for q in quotes)
    await service.close()
    await ingest.close()
