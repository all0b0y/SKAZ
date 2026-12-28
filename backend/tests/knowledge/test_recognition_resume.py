"""A stopped recognition check resumes before ingest starts its Notes or Concepts."""
from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from skaz.knowledge.agents.engine import AgentTurn, Failed
from skaz.knowledge.agents.fake import FakeEngine, ScriptItem
from skaz.knowledge.corrections import check
from skaz.knowledge.ingest.settings import WIKI_BUDGET
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.store.database import KnowledgeDatabase
from skaz.knowledge.store.schema import MODULES

from .ingest_support import LECTURE, ScriptedWiki, add_material, settle, wait_finished
from .test_wr1_checkpoints import V4
from .wiki_support import (
    LECTURE_CONCEPTS,
    LECTURE_NOTES,
    RECOGNITION,
    correction,
    corrections,
    settle_wiki,
    wired,
)


def _long(kb: KnowledgeService) -> str:
    return add_material(kb, "Курс", "Лекция", [*LECTURE, *[
        FragmentInput(text=f"Часть {i}. " + "слово " * 1800) for i in range(1, 7)]])


def _parts(wiki: ScriptedWiki) -> list[int]:
    return [int(turn.messages[0].content.split()[2]) for turn in wiki.turns(RECOGNITION)]


@pytest.mark.parametrize("reason", ["stop", "restart", "limit", "budget", "separate"])
async def test_resume_recognition_keeps_parsed_answers(ready: KnowledgeService, reason: str) -> None:
    mid = _long(ready)
    gate = asyncio.Event()
    gate.set()
    fix = corrections(correction(1, "беспорядка", "без порядка"))
    wiki = ScriptedWiki(notes=[LECTURE_NOTES] * 6, concepts=[LECTURE_CONCEPTS] * 6,
                        answers={RECOGNITION: [fix, corrections()]}, gate=gate)
    checker = ScriptedWiki(answers={RECOGNITION: [fix, corrections()]}) if reason == "separate" else wiki
    stopped = False

    def answer(turn: AgentTurn) -> list[ScriptItem]:
        nonlocal stopped
        if len(_parts(checker)) == 3 and not stopped and reason != "budget":
            stopped = True
            if reason in ("limit", "separate"):
                return [Failed("", "limit", "Usage limit reached.")]
            gate.clear()
        return checker._answer(turn)

    checker.engine = FakeEngine("claude_code" if reason == "separate" else "codex", script=answer)
    ingest, service = wired(ready, wiki)
    if reason == "separate":
        ingest.engines = lambda engine: checker.engine if engine == "claude_code" else wiki.engine
        service.update_recognition(engine="claude_code", model="claude-sonnet-5", effort="low")
    if reason == "budget":
        ready.settings.set(WIKI_BUDGET, 50_000)
    job = await ingest.request_ingest(mid)
    if reason in ("stop", "restart"):
        await settle(lambda: len(_parts(checker)) == 3)
        if reason == "stop":
            await ingest.cancel(job.id)
        else:
            await ingest.close()
            await service.close()
            ready.close()
            ready = KnowledgeService(ready.data_dir, documents_dir=ready.documents_dir,
                                     documents_sandbox=ready.documents_sandbox)
            ready.connect(None)
            ready.rescan()
            ingest, service = wired(ready, wiki)
        gate.set()
    else:
        record = await wait_finished(ingest, job.id)
        assert record.state == ("done" if reason == "separate" else "paused"), record.error
        if reason == "limit":
            assert "starts this material over" not in (record.error or "")
        await settle_wiki(service, ingest)
        if reason == "budget":
            ready.settings.set(WIKI_BUDGET, 2_000_000)
    before = _parts(checker)
    if reason == "restart":
        ingest.resume()
        again = job
    else:
        again = await ingest.request_from_user(mid)
    result = await wait_finished(ingest, again.id)
    await settle_wiki(service, ingest)
    assert result.state == "done", result.error
    assert before[:2] == [1, 2]
    assert 1 not in _parts(checker)[len(before):] and 2 not in _parts(checker)[len(before):]
    assert _parts(checker)[-1] == 6
    assert [item.before for item in service.store.read_or_empty(mid).corrections] == ["беспорядка"]
    if reason == "stop":
        check_again = await service.check_recognition_again(mid)
        await service.jobs.wait(check_again.id)
        assert _parts(checker)[-6:] == [1, 2, 3, 4, 5, 6]
    await service.close()
    await ingest.close()
    if reason == "restart":
        ready.close()


@pytest.mark.parametrize("change", ["text", "exclusions", "instructions", "schema"])
async def test_changed_input_rechecks_even_the_first_part(ready: KnowledgeService, change: str,
                                                         monkeypatch: pytest.MonkeyPatch) -> None:
    mid = _long(ready)
    gate = asyncio.Event()
    gate.set()

    def hold(_: AgentTurn) -> str:
        gate.clear()
        return corrections()

    wiki = ScriptedWiki(notes=[LECTURE_NOTES] * 3, concepts=[LECTURE_CONCEPTS] * 3,
                        answers={RECOGNITION: [corrections(), hold]}, gate=gate)
    ingest, service = wired(ready, wiki)
    job = await ingest.request_ingest(mid)
    await settle(lambda: _parts(wiki) == [1, 2])
    await ingest.cancel(job.id)
    gate.set()
    files = ready.require().read_material(mid)
    if change == "text":
        path = files.source_path
        path.write_text(path.read_text().replace("Часть 6.", "Глава 6."))
    elif change == "exclusions":
        (files.directory / ".skaz" / "excluded.json").write_text("[9]")
    elif change == "instructions":
        monkeypatch.setattr(check, "INSTRUCTIONS", check.INSTRUCTIONS + " ")
    else:
        monkeypatch.setattr(check, "SCHEMA", {**check.SCHEMA, "description": "test"})
    again = await ingest.request_from_user(mid)
    result = await wait_finished(ingest, again.id)
    await settle_wiki(service, ingest)
    assert result.state == "done", result.error
    assert _parts(wiki)[2] == 1
    await service.close()
    await ingest.close()


def test_upgrade_preserves_writer_answers(tmp_path: Path) -> None:
    v5 = SimpleNamespace(NAME="wiki_execution", VERSION=5, SQL=V4.SQL.replace(
        " REFERENCES materials(id) ON DELETE CASCADE", ""))
    path = tmp_path / "v5.sqlite"
    old = KnowledgeDatabase(path, modules=tuple(v5 if m.NAME == v5.NAME else m for m in MODULES))
    with old.write() as conn:
        conn.execute("INSERT INTO wiki_checkpoints VALUES ('mat-a','rev','writer')")
        conn.execute("INSERT INTO wiki_checkpoint_answers VALUES ('mat-a','step','{}','now','writer')")
    old.close()
    current = KnowledgeDatabase(path)
    try:
        with current.read() as conn:
            assert conn.execute("SELECT response FROM wiki_checkpoint_answers").fetchone()[0] == "{}"
            assert not conn.execute("SELECT 1 FROM recognition_answers").fetchall()
            assert not conn.execute("SELECT 1 FROM decision_answers").fetchall()
    finally:
        current.close()
