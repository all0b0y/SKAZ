"""Stop waits for the files, then skips the rest of this build's optional work."""
from __future__ import annotations

import asyncio
import threading
from pathlib import Path

import pytest

from skaz.knowledge.areas.labelling import MaterialLabeller, TopicLabels
from skaz.knowledge.areas.prompts import LABEL_SCHEMA_TITLE
from skaz.knowledge.areas.topics import TopicStore
from skaz.knowledge.ingest import prompts
from skaz.knowledge.service import KnowledgeService

from .ingest_support import ScriptedWiki, add_material, match_answer, settle
from .wiki_support import (
    DISCREPANCIES,
    ENTROPY_TITLE,
    LECTURE_CONCEPTS,
    LECTURE_NOTES,
    TEXTBOOK_CONCEPTS,
    TEXTBOOK_NOTES,
    settle_wiki,
    two_sources,
    wired,
)


@pytest.mark.parametrize("quit_app", [False, True])
@pytest.mark.parametrize("phase", ["disagreement", "topic"])
async def test_stop_after_save_skips_optional_work(
    ready: KnowledgeService, phase: str, quit_app: bool,
) -> None:
    case = await two_sources(ready, conflict=False)
    ingest, service, wiki = case.ingest, case.service, case.wiki
    ingest.topics = MaterialLabeller(TopicLabels(TopicStore(ready)), lambda: None)
    gate = wiki.gate = asyncio.Event()
    gate.set()

    def hold(_: object) -> str:
        gate.clear()
        return '{"conflicts": []}'

    schema = DISCREPANCIES if phase == "disagreement" else LABEL_SCHEMA_TITLE
    wiki.queues.setdefault(schema, []).append(hold)
    wiki.queues[prompts.NOTES_SCHEMA_TITLE].append(TEXTBOOK_NOTES)
    wiki.queues[prompts.CONCEPTS_SCHEMA_TITLE].append(TEXTBOOK_CONCEPTS)
    wiki.queues[prompts.MATCH_SCHEMA_TITLE].append(match_answer(1))
    page_id = case.concept_id(ENTROPY_TITLE)
    job = await ingest.request_ingest(case.textbook, kind="refresh")
    try:
        await settle(lambda: not gate.is_set())
        turns = len(wiki.engine.turns)
        if quit_app:
            await asyncio.wait_for(ingest.close(), 1)
        else:
            assert (await ingest.cancel(job.id)).state == "done"
        await settle_wiki(service, ingest)
        record = ingest.job(job.id)
        assert record.state == "done" and record.error is None
        assert len(wiki.engine.turns) == turns and not wiki.engine.active_runs()
        messages = " ".join(item.message.lower() for item in record.journal if "skip" in item.message.lower())
        assert "topic" in messages and "connections" in messages
        assert ("disagreement" in messages) == (phase == "disagreement")
        blocks = [b for b in ready.page_repo.blocks(page_id) if b.kind == "from_source"
                  and any(c.material_id == case.textbook for c in b.citations)]
        assert len(blocks) == 2
        if phase == "disagreement":
            with ready.db.read() as db:
                checked = set(db.execute("SELECT block_id FROM wiki_checked WHERE page_id=?", (page_id,)))
                assert not {b.block_id for b in blocks}.intersection(row[0] for row in checked)
    finally:
        gate.set()
        await ingest.close()
        await service.close()


@pytest.mark.parametrize("quit_app", [False, True])
async def test_stop_between_files_finishes_the_write_only(
    ready: KnowledgeService, quit_app: bool, monkeypatch: pytest.MonkeyPatch,
) -> None:
    wiki = ScriptedWiki(notes=[LECTURE_NOTES], concepts=[LECTURE_CONCEPTS])
    ingest, service = wired(ready, wiki)
    ingest.topics = MaterialLabeller(TopicLabels(TopicStore(ready)), lambda: None)
    mid = add_material(ready, "Физика", "Лекция")
    library = ready.require()
    create = library.create_page
    entered, release = threading.Event(), threading.Event()

    def between(*args: object, **kwargs: object) -> Path:
        path = create(*args, **kwargs)  # type: ignore[arg-type]
        entered.set()
        assert release.wait(4)
        return path

    monkeypatch.setattr(library, "create_page", between)
    job = await ingest.request_ingest(mid)
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        stopping = asyncio.ensure_future(ingest.close() if quit_app else ingest.cancel(job.id))
        await asyncio.sleep(0.08)
        waiting = not stopping.done()
        release.set()
        await asyncio.wait_for(stopping, 2)
        assert waiting
        await settle_wiki(service, ingest)
        assert ingest.job(job.id).state == "done"
        assert len(ready.pages(kind="concept")) == 2 and len(ready.pages(kind="note")) == 1
        assert not wiki.turns(LABEL_SCHEMA_TITLE)
    finally:
        release.set()
        await ingest.close()
        await service.close()
