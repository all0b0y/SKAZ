"""Only confident decisions can outlive a stopped build. All turns are scripted."""
from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Sequence
from pathlib import Path

import httpx
import pytest

from skaz.knowledge.agents.engine import AgentTurn, Completed, Failed, TextDelta
from skaz.knowledge.agents.fake import FakeEngine, Gate, ScriptItem
from skaz.knowledge.decisions import subscription
from skaz.knowledge.decisions.llama import SERVER_GONE, LlamaClient
from skaz.knowledge.decisions.local import LlamaServerManager, LocalDecider
from skaz.knowledge.decisions.protocol import Answer, Question, Undecided, YesNoQuestion
from skaz.knowledge.decisions.subscription import DecisionAgent, SubscriptionDecider
from skaz.knowledge.ingest import selection, support
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.wiring import CurrentDecisions

from .ingest_support import ScriptedWiki, add_material, settle, wait_finished
from .wiki_support import LECTURE_CONCEPTS, settle_wiki, wired


@pytest.mark.parametrize("change", ["stop", "limit", "restart", "model", "source", "question", "options"])
async def test_retry_only_asks_unsettled_decisions(
    ready: KnowledgeService, change: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    gate = asyncio.Event()
    gate.set()
    asks: list[tuple[str, int]] = []

    def decide(turn: AgentTurn) -> list[ScriptItem]:
        text = turn.messages[0].content
        checking = "Allowed answers: yes" in text
        n = len(re.findall(r"^Question \d+:", text, re.M))
        asks.append(("support" if checking else "page", n))
        # The final statement and the final concept aren't decided.
        votes = [{"item": i, "answer": "unsure" if i == n else "yes" if checking else "1"}
                 for i in range(1, n + 1)]
        return [TextDelta("", json.dumps({"answers": votes})), Completed("")]

    engine = FakeEngine("claude_code", script=decide)

    async def resolve(_: str) -> FakeEngine:
        return engine

    model = "first"
    decisions = CurrentDecisions(lambda: SubscriptionDecider(resolve, DecisionAgent("claude_code", model)))
    wiki = ScriptedWiki(concepts=[LECTURE_CONCEPTS] * 2)

    def writing(turn: AgentTurn) -> list[ScriptItem]:
        if turn.response_schema == selection.SELECTION_SCHEMA and gate.is_set():
            gate.clear()
            if change == "limit":
                return [Failed("", "limit", "Usage limit reached.")]
            return [Gate(gate)]
        return wiki._answer(turn)

    wiki.engine = FakeEngine(script=writing)
    ingest, service = wired(ready, wiki)
    ingest.finished_listeners.clear()
    ingest.decisions = decisions
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Лекция", kind="text")
    job = await ingest.request_ingest(mid)
    await settle(lambda: not gate.is_set())
    assert asks == [("support", 3), ("page", 2)], [a.message for a in ingest.job(job.id).journal]
    asks.clear()
    if change == "restart":
        await ingest.close()
        await service.close()
        ready.close()
        ready = KnowledgeService(ready.data_dir, documents_dir=ready.documents_dir,
                                 documents_sandbox=ready.documents_sandbox)
        ready.connect(None)
        ready.rescan()
        ingest, service = wired(ready, wiki)
        ingest.finished_listeners.clear()
        ingest.decisions = decisions
        ingest.update_settings(write_notes_automatically=False)
        ingest.resume()
        again = job
    else:
        if change == "limit":
            assert (await wait_finished(ingest, job.id)).state == "paused"
        else:
            await ingest.cancel(job.id)
        if change == "model":
            model = "second"
        elif change == "source":
            path = ready.require().read_material(mid).source_path
            path.write_text(path.read_text().replace("Если температура", "Когда температура"))
        elif change == "question":
            monkeypatch.setattr(support, "SUPPORT_QUESTION", "Different question?")
        elif change == "options":
            monkeypatch.setitem(selection.OPTIONS, "page", "Changed option")
        again = await ingest.request_from_user(mid)
    result = await wait_finished(ingest, again.id)
    await settle_wiki(service, ingest)
    await service.close()
    await ingest.close()
    assert result.state == "done", result.error
    if change == "restart":
        ready.close()
    assert asks == [("support", 3 if change in ("model", "source", "question") else 1),
                    ("page", 2 if change in ("model", "source", "options") else 1)]


async def test_stop_in_later_subscription_batch_keeps_the_first(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(subscription, "BATCH_ITEMS", 1)
    monkeypatch.setattr(subscription, "PARALLEL", 1)
    gate = asyncio.Event()
    asked: list[str] = []

    def answer(turn: AgentTurn) -> list[ScriptItem]:
        text = turn.messages[0].content
        asked.append(text)
        if len(asked) == 2:
            return [Gate(gate)]
        if len(asked) == 1:
            return [TextDelta("", '{"answers":[{"item":1,"answer":"yes"}]}'), Completed("")]
        return [Failed("", "auth", "Scripted failure")]

    engine = FakeEngine("claude_code", script=answer)

    async def resolve(_: str) -> FakeEngine:
        return engine

    wiki = ScriptedWiki(concepts=[LECTURE_CONCEPTS] * 3)
    ingest, service = wired(ready, wiki)
    ingest.finished_listeners.clear()
    ingest.update_settings(write_notes_automatically=False)
    ingest.decisions = SubscriptionDecider(resolve, DecisionAgent("claude_code", "test"))
    mid = add_material(ready, "Курс", "Лекция", kind="text")
    job = await ingest.request_ingest(mid)
    await settle(lambda: len(asked) == 2)
    await ingest.cancel(job.id)
    gate.set()
    for _ in range(2):
        job = await ingest.request_from_user(mid)
        assert (await wait_finished(ingest, job.id)).state == "done"
        await settle_wiki(service, ingest)
    await service.close()
    await ingest.close()
    assert asked.count(asked[0]) == 1
    assert asked.count(asked[1]) == 3


async def test_an_unavailable_local_model_stops_the_batch_before_retry(tmp_path: Path) -> None:
    calls = 0

    class Manager(LlamaServerManager):
        async def ensure_running(self) -> tuple[str, str]:
            return "https://scripted.invalid", ""

    def unavailable(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        raise httpx.ConnectError("Stopped", request=request)

    async def keep(batch: Sequence[Question], answers: Sequence[Answer]) -> None:
        assert all(isinstance(a, Undecided) for a in answers)

    async with httpx.AsyncClient(transport=httpx.MockTransport(unavailable)) as http:
        layer = LocalDecider(Manager(tmp_path, http), LlamaClient(http))
        answers = await layer.ask_many([YesNoQuestion(str(i), "Supported?") for i in range(3)], keep=keep)
    assert answers == [Undecided(SERVER_GONE, transient=True)] * 3
    assert calls == 1
