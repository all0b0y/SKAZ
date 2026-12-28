"""WR6 at the scripted engine seam: explicit Notes, durable scope, no sleeps."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.engine import AgentTurn, Failed, TextDelta
from skaz.knowledge.agents.fake import FakeEngine, ScriptItem
from skaz.knowledge.ingest import prompts
from skaz.knowledge.ingest.service import IngestBusy, IngestService
from skaz.knowledge.ingest.settings import WIKI_BUDGET
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.store.database import KnowledgeDatabase
from skaz.knowledge.store.schema import core, service
from skaz.knowledge.store.schema import ingest as ingest_schema

from .ingest_support import PatternDetector, ScriptedWiki, add_material
from .test_ingest_pipeline import CONCEPTS_OK, NOTES_OK
from .test_wr5_engine_queue import drain


@pytest.fixture
def kb(ready: KnowledgeService) -> KnowledgeService:
    return ready


def make_ingest(kb: KnowledgeService, wiki: ScriptedWiki) -> IngestService:
    return IngestService(kb, engines=lambda _: wiki.engine, detector=PatternDetector())


def concept_bytes(kb: KnowledgeService) -> dict[str, bytes]:
    return {p.id: (kb.library_root / p.rel_path).read_bytes() for p in kb.pages(kind="concept")}


async def seed(kb: KnowledgeService) -> tuple[IngestService, ScriptedWiki, str]:
    wiki = ScriptedWiki(concepts=[CONCEPTS_OK])
    ingest = make_ingest(kb, wiki)
    material = add_material(kb, "WR6", "Lecture", kind="recording")
    job = await ingest.request_ingest(material)
    await drain(ingest)
    assert ingest.job(job.id).state == "done", ingest.job(job.id).error
    return ingest, wiki, material


def test_upgrade_keeps_old_jobs_full(tmp_path: Path) -> None:
    path = tmp_path / "knowledge.sqlite3"
    old_values = ("old", '{"fragments":3}', '["saved event"]', "AGENT_UNAVAILABLE")
    older = KnowledgeDatabase(path, modules=(core, service))
    try:
        with older.write() as connection:
            connection.executescript("""
                CREATE TABLE ingest_jobs (
                    job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
                    counters TEXT NOT NULL DEFAULT '{}',
                    journal TEXT NOT NULL DEFAULT '[]',
                    error_code TEXT
                );
                INSERT INTO schema_versions(name, version) VALUES ('ingest', 2);
                INSERT INTO jobs(id, kind, target_id, state, created_at, updated_at)
                    VALUES ('old', 'ingest', 'material-old', 'failed', 'created', 'updated');
            """)
            connection.execute(
                "INSERT INTO ingest_jobs(job_id, counters, journal, error_code) VALUES (?, ?, ?, ?)",
                old_values,
            )
            step = ingest_schema.UPGRADES[3]
            assert callable(step)
            step(connection)
            step(connection)  # Startup reruns the step if its version row was never written.
            assert connection.execute("SELECT scope FROM ingest_jobs").fetchone()[0] == "full"
    finally:
        older.close()

    current = KnowledgeDatabase(path)
    try:
        assert current.schema_versions()["ingest"] == ingest_schema.VERSION
        with current.read() as connection:
            row = connection.execute(
                "SELECT job_id, counters, journal, error_code, scope FROM ingest_jobs",
            ).fetchone()
            assert row is not None and tuple(row) == (*old_values, "full")
            job = connection.execute("SELECT target_id, state, created_at, updated_at FROM jobs").fetchone()
            assert job is not None and tuple(job) == ("material-old", "failed", "created", "updated")
            assert list(connection.execute("PRAGMA foreign_key_check")) == []
    finally:
        current.close()


async def test_default_off_calls_only_concepts_and_material_is_in_wiki(kb: KnowledgeService) -> None:
    ingest, wiki, material = await seed(kb)
    assert ingest.settings().write_notes_automatically is False
    assert not wiki.turns(prompts.NOTES_SCHEMA_TITLE)
    assert len(wiki.turns(prompts.CONCEPTS_SCHEMA_TITLE)) == 1
    assert not kb.pages(kind="note")
    from skaz.knowledge.sources.material_info import wiki_states
    state = wiki_states(kb.db, [material])[material]
    assert state.state == "in_wiki" and state.note_page_id is None and state.concept_count == 2
    log = (kb.library_root / "Wiki/log.md").read_text()
    assert "Notes written" not in log and "Notes rewritten" not in log
    await ingest.close()


async def test_no_concept_statement_is_an_honest_failure_when_notes_off(kb: KnowledgeService) -> None:
    wiki = ScriptedWiki(notes=[NOTES_OK])
    ingest = make_ingest(kb, wiki)
    material = add_material(kb, "WR6", "Empty concepts", kind="pdf")
    job = await ingest.request_ingest(material)
    await drain(ingest)
    assert ingest.job(job.id).state == "failed"
    assert "No concept statement passed the source check" in (ingest.job(job.id).error or "")
    assert not wiki.turns(prompts.NOTES_SCHEMA_TITLE)
    assert not kb.pages()
    await ingest.close()


async def test_opt_in_writes_notes_and_off_keeps_existing_notes(kb: KnowledgeService) -> None:
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[CONCEPTS_OK, CONCEPTS_OK])
    ingest = make_ingest(kb, wiki)
    ingest.update_settings(write_notes_automatically=True)
    material = add_material(kb, "WR6", "Opt in", kind="pdf")
    first = await ingest.request_ingest(material)
    await drain(ingest)
    assert ingest.job(first.id).state == "done"
    page = kb.pages(kind="note")[0]
    before = (kb.library_root / page.rel_path).read_bytes()
    ingest.update_settings(write_notes_automatically=False)
    second = await ingest.request_ingest(material)
    await drain(ingest)
    assert ingest.job(second.id).state == "done"
    assert (kb.library_root / page.rel_path).read_bytes() == before
    assert len(wiki.turns(prompts.NOTES_SCHEMA_TITLE)) == 1
    await ingest.close()


async def test_correction_refresh_restores_existing_notes_when_automatic_notes_are_off(
    kb: KnowledgeService,
) -> None:
    from skaz.knowledge.decisions.protocol import YesNoAnswer

    from .test_corrections import CONCEPTS, NOTES, SPEECH
    from .wiki_support import RECOGNITION, correction, corrections, ingest_done, settle_wiki, wired

    corrected_notes = NOTES.replace("кинетическую", "кинетичную")
    wiki = ScriptedWiki(notes=[NOTES, corrected_notes], concepts=[CONCEPTS, CONCEPTS],
                        answers={RECOGNITION: [corrections(),
                                              corrections(correction(2, "кинетическую", "кинетичную"))]})
    ingest, service = wired(kb, wiki, lambda _: YesNoAnswer(0.95))
    material = add_material(kb, "WR6", "Existing notes", SPEECH)
    try:
        await ingest_done(ingest, material)
        await settle_wiki(service, ingest)
        note = kb.pages(kind="note")[0]
        assert "Температура связана с энергией частиц." in (kb.library_root / note.rel_path).read_text()
        ingest.update_settings(write_notes_automatically=False)
        job = await service.check_recognition_again(material)
        await service.jobs.wait(job.id)
        assert ingest.job(job.id).state == "done", ingest.job(job.id).error
        await settle_wiki(service, ingest)
        assert len(wiki.turns(prompts.NOTES_SCHEMA_TITLE)) == 2
        text = (kb.library_root / note.rel_path).read_text()
        assert "Температура связана с энергией частиц." in text
        source = wiki.turns(prompts.NOTES_SCHEMA_TITLE)[-1].messages[0].content
        assert "среднюю кинетичную энергию" in source and "среднюю кинетическую энергию" not in source
        assert ingest.settings().write_notes_automatically is False
    finally:
        await service.close()
        await ingest.close()


async def test_refresh_without_existing_notes_still_respects_automatic_notes_off(
    kb: KnowledgeService,
) -> None:
    ingest, wiki, material = await seed(kb)
    try:
        wiki.queues[prompts.CONCEPTS_SCHEMA_TITLE] = [CONCEPTS_OK]
        job = await ingest.request_ingest(material, kind="refresh")
        await drain(ingest)
        assert ingest.job(job.id).state == "done", ingest.job(job.id).error
        assert not kb.pages(kind="note") and not wiki.turns(prompts.NOTES_SCHEMA_TITLE)
    finally:
        await ingest.close()


async def test_write_notes_preserves_concepts_and_skips_other_steps(kb: KnowledgeService) -> None:
    ingest, wiki, material = await seed(kb)
    before = concept_bytes(kb)
    wiki.queues[prompts.NOTES_SCHEMA_TITLE] = [NOTES_OK]
    wiki.engine.turns.clear()
    calls: list[str] = []
    ingest.finished_listeners.append(lambda mid, _: calls.append(mid))

    class Recognition:
        async def check(self, request: Any) -> bool:
            pytest.fail("Notes-only must not check recognition")

    ingest.recognition = Recognition()
    job = await ingest.request_notes(material)
    await drain(ingest)
    assert ingest.job(job.id).scope == "notes"
    assert ingest.job(job.id).state == "done", ingest.job(job.id).error
    assert [t.response_schema["title"] for t in wiki.engine.turns
            if t.response_schema] == [prompts.NOTES_SCHEMA_TITLE]
    assert concept_bytes(kb) == before
    assert len(kb.pages(kind="note")) == 1 and not calls
    note = (kb.library_root / kb.pages(kind="note")[0].rel_path).read_text()
    assert all(p.title in note for p in kb.pages(kind="concept"))
    with pytest.raises(IngestBusy):
        await ingest.request_notes(material)
    await ingest.close()


@pytest.mark.parametrize("restart", [False, True])
async def test_notes_quota_continue_retains_scope_and_budget(kb: KnowledgeService, restart: bool) -> None:
    ingest, _, material = await seed(kb)
    before = concept_bytes(kb)
    good = ScriptedWiki(notes=[NOTES_OK])
    first = True

    def answer(turn: AgentTurn) -> list[ScriptItem]:
        nonlocal first
        if first:
            first = False
            return [Failed("", "limit", "private quota detail")]
        return good._answer(turn)

    engine = FakeEngine("codex", script=answer)
    ingest.engines = lambda _: engine
    job = await ingest.request_notes(material)
    await drain(ingest)
    paused = ingest.job(job.id)
    assert paused.state == "paused" and paused.scope == "notes"
    assert paused.execution is not None
    if restart:
        await ingest.close()
        ingest = IngestService(kb, engines=lambda _: engine, detector=PatternDetector())
    continued = await ingest.continue_job(job.id)
    await drain(ingest)
    done = ingest.job(continued.id)
    assert done.state == "done" and done.scope == "notes", done.error
    assert done.execution is not None
    assert done.execution.root_job_id == paused.execution.root_job_id
    assert done.execution.budget_characters == paused.execution.budget_characters
    assert concept_bytes(kb) == before
    assert all(t.response_schema and t.response_schema["title"] == prompts.NOTES_SCHEMA_TITLE
               for t in engine.turns)
    await ingest.close()


async def test_retry_and_restart_recovery_keep_notes_scope(kb: KnowledgeService) -> None:
    ingest, wiki, material = await seed(kb)
    before = concept_bytes(kb)
    ingest.slots = lambda: 0  # type: ignore[method-assign]
    job = await ingest.request_notes(material)
    ingest.jobs.finish(job.id, "failed", error="Stopped fake")
    retry = await ingest.request_from_user(material)
    assert ingest.job(retry.id).scope == "notes"
    # Simulate a process leaving a running row. Startup must requeue it with its scope intact.
    ingest.jobs.queue_slots["codex"] = 1
    assert ingest.jobs.claim_next() is not None
    await ingest.close()
    wiki.queues[prompts.NOTES_SCHEMA_TITLE] = [NOTES_OK]
    wiki.engine.turns.clear()
    recovered = make_ingest(kb, wiki)
    recovered.resume()
    await drain(recovered)
    assert recovered.job(retry.id).state == "done"
    assert recovered.job(retry.id).scope == "notes"
    assert concept_bytes(kb) == before
    assert not wiki.turns(prompts.CONCEPTS_SCHEMA_TITLE)
    await recovered.close()


async def test_notes_checkpoint_survives_quota_restart_and_continues_sections(kb: KnowledgeService) -> None:
    ingest, _, material = await seed(kb)
    before = concept_bytes(kb)
    ingest.update_settings(engine="codex", model="fake-model")
    sections = json.loads(NOTES_OK)["sections"]
    good = ScriptedWiki(notes=[json.dumps({"sections": sections[1:], "more": False})])
    first = True

    def answer(turn: AgentTurn) -> list[ScriptItem]:
        nonlocal first
        if first:
            first = False
            return [TextDelta("", '{"sections": [' + json.dumps(sections[0]) + ', {"title": "unfinished'),
                    Failed("", "limit", "quota")]
        return good._answer(turn)

    engine = FakeEngine("codex", script=answer)
    ingest.engines = lambda _: engine
    job = await ingest.request_notes(material)
    await drain(ingest)
    assert ingest.job(job.id).state == "paused", ingest.job(job.id).error
    with kb.db.read() as connection:
        saved = connection.execute("SELECT response FROM wiki_checkpoint_answers WHERE material_id=?",
                                   (material,)).fetchall()
    assert saved and sections[0]["title"] in json.loads(saved[0][0])["sections"][0]["title"]
    await ingest.close()
    recovered = IngestService(kb, engines=lambda _: engine, detector=PatternDetector())
    await recovered.continue_job(job.id)
    await drain(recovered)
    done = recovered.job(job.id)
    assert done.state == "done" and done.scope == "notes", done.error
    assert done.counters["notes_sections"] == 2
    assert len(engine.turns) == 2
    assert sections[0]["title"] in engine.turns[-1].messages[0].content
    assert concept_bytes(kb) == before
    await recovered.close()


async def test_notes_budget_continue_grants_a_portion_without_concepts(kb: KnowledgeService) -> None:
    ingest, wiki, material = await seed(kb)
    before = concept_bytes(kb)
    wiki.engine.turns.clear()
    ingest.update_settings(engine="codex", model="fake-model")
    kb.settings.set(WIKI_BUDGET, 10_000)
    first_section = json.loads(NOTES_OK)["sections"][0]
    first = True

    def answer(turn: AgentTurn) -> list[ScriptItem]:
        nonlocal first
        if first:
            first = False
            return [TextDelta("", '{"sections": [' + json.dumps(first_section) + ', {"title": "unfinished'),
                    TextDelta("", "x" * 20_000)]
        return wiki._answer(turn)

    engine = FakeEngine("codex", script=answer)
    ingest.engines = lambda _: engine
    paused = await ingest.request_notes(material)
    await drain(ingest)
    assert ingest.job(paused.id).error_code == "BUDGET_REACHED"
    assert ingest.job(paused.id).state == "paused", ingest.job(paused.id).error
    assert len(engine.turns) == 1
    ingest.update_settings(budget=2_000_000)
    wiki.queues[prompts.NOTES_SCHEMA_TITLE] = [NOTES_OK]
    continued = await ingest.request_from_user(material)
    await drain(ingest)
    done = ingest.job(continued.id)
    assert done.state == "done" and done.scope == "notes", done.error
    assert done.execution is not None and done.execution.root_job_id != paused.id
    assert done.execution.budget_characters == 2_000_000
    assert len(engine.turns) == 2
    assert all(turn.response_schema and turn.response_schema["title"] == prompts.NOTES_SCHEMA_TITLE
               for turn in engine.turns)
    assert concept_bytes(kb) == before
    await ingest.close()


async def test_notes_http_and_settings_contract(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    ingest = runtime.kb_ingest
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[CONCEPTS_OK])
    ingest.engines = lambda _: wiki.engine
    ingest.detector = PatternDetector()
    assert (await kb_client.get("/kb/settings/wiki")).json()["write_notes_automatically"] is False
    updated = await kb_client.put("/kb/settings/wiki", json={"write_notes_automatically": True})
    assert updated.status_code == 200 and updated.json()["write_notes_automatically"] is True
    await kb_client.put("/kb/settings/wiki", json={"write_notes_automatically": False})
    material = add_material(runtime.kb, "WR6", "HTTP", kind="pdf")
    assert (await kb_client.post(f"/kb/materials/{material}/notes")).status_code == 409
    initial = await ingest.request_ingest(material)
    await drain(ingest)
    assert ingest.job(initial.id).state == "done"
    response = await kb_client.post(f"/kb/materials/{material}/notes")
    assert response.status_code == 202
    await drain(ingest)
    assert ingest.job(response.json()["id"]).scope == "notes"
    assert ingest.job(response.json()["id"]).state == "done"
    assert (await kb_client.post(f"/kb/materials/{material}/notes")).status_code == 409
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=kb_app),
                                 base_url="http://127.0.0.1:8765") as client:
        assert (await client.post(f"/kb/materials/{material}/notes")).status_code == 401


@pytest.mark.parametrize("stop", ["failure", "budget"])
async def test_retry_or_continue_of_refresh_still_updates_notes(kb: KnowledgeService, stop: str) -> None:
    from .ingest_support import wait_finished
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

    change = corrections(correction(1, "беспорядка", "без порядка"))
    wiki = ScriptedWiki(notes=[LECTURE_NOTES], concepts=[LECTURE_CONCEPTS], answers={RECOGNITION: [change]})
    ingest, service = wired(kb, wiki)
    mid = add_material(kb, "WR6", "Lecture")
    try:
        await ingest_done(ingest, mid)
        await settle_wiki(service, ingest)
        note = kb.pages(kind="note")[0]
        ingest.update_settings(write_notes_automatically=False)
        if stop == "budget":
            kb.settings.set(WIKI_BUDGET, 50_000)
            wiki.queues[prompts.NOTES_SCHEMA_TITLE] = [LECTURE_NOTES + " " * 50_000]
        else:
            wiki.queues[prompts.NOTES_SCHEMA_TITLE] = ["broken"] * 6
        _, entries = service.corrections.corrections(mid)
        change_result = await service.change_correction(entries[0].id, "accept")
        assert change_result.job is not None
        stopped = await wait_finished(ingest, change_result.job.id)
        assert stopped.state == ("failed" if stop == "failure" else "paused"), stopped.error
        assert "мера беспорядка" not in (kb.library_root / note.rel_path).read_text()
        kb.settings.set(WIKI_BUDGET, 2_000_000)
        wiki.queues[prompts.NOTES_SCHEMA_TITLE] = [LECTURE_NOTES.replace("беспорядка", "без порядка")]
        wiki.queues[prompts.CONCEPTS_SCHEMA_TITLE] = [LECTURE_CONCEPTS.replace("беспорядка", "без порядка")]
        again = await ingest.request_from_user(mid)
        record = await wait_finished(ingest, again.id)
        await settle_wiki(service, ingest)
        assert record.state == "done", record.error
        assert record.kind == "refresh"
        assert "мера без порядка" in (kb.library_root / note.rel_path).read_text()
        assert not ingest.settings().write_notes_automatically
    finally:
        await service.close()
        await ingest.close()
