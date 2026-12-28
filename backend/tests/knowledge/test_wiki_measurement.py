"""Offline measurement with a delayed, scripted follow-up. No application or login."""
from __future__ import annotations

import argparse
import asyncio
import json
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest
from scripts import wiki_quality as quality

from skaz.knowledge.agents.engine import AgentTurn, Completed, Usage
from skaz.knowledge.agents.fake import ScriptItem
from skaz.knowledge.decisions.protocol import Question, Undecided
from skaz.knowledge.service import KnowledgeService

from .ingest_support import LECTURE, settle
from .test_wiki_connection_batches import LECTURE_CONCEPTS, AuthoredWiki, entropy_temperature
from .wiki_support import wired


@pytest.mark.parametrize("known,with_decisions", [(True, False), (False, False), (True, True)])
async def test_measurement_reads_the_finished_pages_and_counts_each_job_once(
    ready: KnowledgeService, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, known: bool,
    with_decisions: bool,
) -> None:
    class Replies(AuthoredWiki):
        def _answer(self, turn: AgentTurn) -> list[ScriptItem]:
            return [replace(event, usage=Usage(17, 5) if known else None)
                    if isinstance(event, Completed) else event for event in super()._answer(turn)]

    wiki = Replies(entropy_temperature, concepts=[LECTURE_CONCEPTS])
    wiki.hold = gate = asyncio.Event()
    ingest, service = wired(ready, wiki)
    runtime = SimpleNamespace(kb=ready, kb_ingest=ingest, kb_wiki=service, close=lambda: None)
    app = SimpleNamespace(state=SimpleNamespace(runtime=runtime))
    monkeypatch.setattr("skaz.app.create_app", lambda *a, **kw: app)
    monkeypatch.setattr(quality, "materials", lambda: [
        {"id": "one", "folder": "Курс", "title": "Лекция", "kind": "text",
         "paragraphs": [f.text for f in LECTURE]}])
    out = tmp_path / "archive.json"
    empty = tmp_path / "empty"
    empty.mkdir()
    args = argparse.Namespace(engine="codex", model="fake-model", effort=None, language="ru",
                              login=empty, out=out, only=None, decisions=None)
    class ScriptedClient:
        async def answer(self, base: str, questions: list[Question], *, mode: str) -> list[Undecided]:
            return [Undecided("unsure") for _ in questions]

    layer = None
    if with_decisions:
        args.decisions = "scripted"
        layer = quality.NativeLayer(None, "")
        monkeypatch.setattr(layer, "client", ScriptedClient())
    building = asyncio.create_task(quality.build(args, layer))
    try:
        await settle(lambda: bool(wiki.connection_calls) or building.done())
        if building.done():
            await building
        await asyncio.sleep(0.45)  # the main job has finished, its connection has not
        assert not out.exists()
        gate.set()
        await asyncio.wait_for(building, 3)
        data = json.loads(out.read_text())
        assert any(b["kind"] == "connection" and "Рост температуры" in b["text"]
                   for page in data["pages"] for b in page["statements"])
        [main] = data["materials"]
        background = data["follow_ups"]
        jobs = background["jobs"]
        expected = {j.id for j in ingest.jobs.list_all() if j.kind != "ingest"}
        assert len(jobs) == len(expected) == 2 and {j["id"] for j in jobs} == expected
        assert {j["kind"] for j in jobs} == {"folder_overview", "connections"}
        assert all(j["state"] == "done" and j["material"] == "one" for j in jobs)
        assert background["seconds"] > 0
        if with_decisions:
            # Four support checks and three page choices, then the three pairs of those pages.
            assert data["decision_layer"]["asked"] == 7
            assert background["decision_layer"]["asked"] == 3
        else:
            assert data["decision_layer"] is None and background["decision_layer"] is None
        assert sum(j["usage"]["calls"] for j in jobs) == background["usage"]["calls"] == 2
        assert main["usage"]["calls"] + 2 == len(wiki.engine.turns)
        assert background["usage"]["input_tokens"] == (34 if known else None)
        assert background["usage"]["output_tokens"] == (10 if known else None)
    finally:
        gate.set()
        await asyncio.gather(building, return_exceptions=True)
        await service.close()
        await ingest.close()
