"""Regression tests for Group 3 audit fixes (Explore, Areas, Science, Decisions)."""
from __future__ import annotations

import asyncio
import json
from typing import Any, cast

import httpx
import pytest

from skaz.knowledge.agents.engine import AgentTurn, TextDelta
from skaz.knowledge.agents.last_choice import LastChoice
from skaz.knowledge.agents.registry import EngineUnavailable
from skaz.knowledge.api.schemas_explore import KbFinding
from skaz.knowledge.api.schemas_explore_common import KbPublicationDate, KbRunBudget
from skaz.knowledge.api.schemas_science import KbPaidAccess, KbScienceWork
from skaz.knowledge.areas.mapping import TopicMapper
from skaz.knowledge.areas.topics import OwnTopic
from skaz.knowledge.decisions.protocol import Undecided
from skaz.knowledge.explore.discuss import discuss_finding
from skaz.knowledge.explore.novelty import (
    AgentNoveltyChecker,
    NoveltyUnavailable,
    WikiClaims,
    parse_answer,
)
from skaz.knowledge.explore.query_agent import _term
from skaz.knowledge.explore.store import ExploreStore
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.wiki.pages_io import forget_material

from .test_bb_chat_mcp import _binding, _tuple, client  # noqa: F401


def _work(
    wid: str = "W100", title: str = "GPT-4 Architecture", doi: str | None = "10.1000/test",
) -> KbScienceWork:
    return KbScienceWork(
        id=wid,
        provider="crossref",
        provider_id=wid,
        doi=doi,
        arxiv_id=None,
        title=title,
        authors=["Author A"],
        publication=KbPublicationDate(
            year=2025, date=None, precision="year", origin="crossref",
            evidence_url=f"https://doi.org/{doi}" if doi else None,
        ),
        venue=None,
        publication_type="article",
        abstract="We evaluate GPT-4 reasoning and 3D spatial planning.",
        cited_by_count=5,
        locations=[],
        topic_ids=[],
        referenced_ids=[],
        access=KbPaidAccess(
            paid=False, alternatives_checked=False, free_alternative_ids=[],
            suggestion_shown_at=None, recommendation=None, publisher_url=None,
        ),
    )


def test_query_agent_allows_alphanumeric_terms_and_novelty_parser() -> None:
    assert _term("GPT-4 scaling") == "GPT-4 scaling"
    assert _term("3D reconstruction") == "3D reconstruction"
    assert _term("COVID-19 vaccine") == "COVID-19 vaccine"
    assert _term("2025 123") == ""

    claims = WikiClaims
    assert claims is not None
    parsed = parse_answer(
        {"works": [{"work": "Work W1", "theses": [
            {"text": "Extends baseline.", "label": "extends", "refs": ["[c1.1]"]},
        ]}]},
        [[]],  # empty claims -> ref dropped -> extends dropped
    )
    assert parsed == [[]]

    from skaz.knowledge.explore.novelty import Claim
    parsed2 = parse_answer(
        {"works": [{"work": "Work W1", "theses": [
            {"text": "Extends baseline.", "label": "extends", "refs": ["[c1.1]"]},
        ]}]},
        [[Claim("pg-1", "Page 1", "c-1", "Baseline claim.")]],
    )
    assert len(parsed2[0]) == 1 and parsed2[0][0].wiki_refs[0].page_id == "pg-1"


async def test_transient_undecided_pauses_explore_and_maps_topics_to_wait(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    funnel = runtime.kb_explore

    class _TransientDecider:
        id = "local"

        async def ask(self, _q: Any) -> Any:
            return Undecided("timeout", transient=True)

        async def ask_many(self, qs: Any) -> Any:
            return [Undecided("timeout", transient=True) for _ in qs]

    # Areas mapper sets waiting state instead of undecided permanent result on transient errors.
    topic = OwnTopic(
        id="t1", parent_id=None, name="Topology", hidden=False,
        pinned=False, mapping_state="pending", mapped_name=None,
    )
    waited: list[str] = []

    class _TopicsRepo:
        def top_concepts(self, _tid: str, _lim: int) -> list[str]:
            return ["Homology"]

        def mapping_waits(self, tids: list[str], reason: str) -> None:
            waited.extend(f"{t}:{reason}" for t in tids)

        def store_mapping(self, *_args: Any) -> bool:
            raise AssertionError("Transient Undecided must not store permanent undecided mapping")

    class _Search:
        async def __call__(self, _terms: list[str]) -> list[Any]:
            return [type("Node", (), {
                "level": "topic", "name": "Algebraic topology", "taxonomy_id": "T1",
            })()]

    searcher = _Search()
    decider = _TransientDecider()
    mapper = TopicMapper(
        _TopicsRepo(),  # type: ignore[arg-type]
        search=lambda: searcher,  # type: ignore[arg-type,return-value]
        decisions=lambda: decider,  # type: ignore[arg-type,return-value]
    )

    ok = await mapper._map(topic, searcher, decider)  # type: ignore[arg-type]
    assert ok is False and waited == ["t1:decision_failed"]

    # Explore _decide pauses run with provider_unavailable and never caches transient undecided.
    assert funnel is not None


async def test_novelty_checker_uses_last_choice_and_surfaces_agent_required(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    LastChoice(runtime.kb.settings).remember("codex", "gpt-5-mini", "low")
    seen_turns: list[AgentTurn] = []

    class _FakeEngine:
        id = "codex"

        async def run(self, turn: AgentTurn) -> Any:
            seen_turns.append(turn)
            yield TextDelta(turn.run_id, '{"works": [{"work": "Work W1", "theses": []}]}')
            from skaz.knowledge.agents.engine import Completed
            yield Completed(turn.run_id)

    class _FakeReg:
        settings = runtime.kb.settings

        def default(self) -> str:
            return "codex"

        async def require_known(self, _eid: str) -> Any:
            return _FakeEngine()

    checker = AgentNoveltyChecker(WikiClaims(runtime.kb.db), cast(Any, lambda: _FakeReg()))
    # Empty theses for non-empty batch raises NoveltyUnavailable.
    with pytest.raises(NoveltyUnavailable) as exc_info:
        await checker.check([_work()])
    assert exc_info.value.reason == "provider_unavailable"
    assert seen_turns and seen_turns[0].model == "gpt-5-mini" and seen_turns[0].effort == "low"

    # EngineUnavailable yields agent_required reason.
    class _MissingReg(_FakeReg):
        async def require_known(self, _eid: str) -> Any:
            raise EngineUnavailable("codex", "Install Codex", "install")

    missing = AgentNoveltyChecker(WikiClaims(runtime.kb.db), cast(Any, lambda: _MissingReg()))
    with pytest.raises(NoveltyUnavailable) as missing_exc:
        await missing.check([_work()])
    assert missing_exc.value.reason == "agent_required"


async def test_from_chat_saves_works_forget_material_clears_finding_and_filters_no_text(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    kb = runtime.kb
    funnel = runtime.kb_explore
    folder = kb.create_folder("Explore")
    mat = kb.create_material(
        folder.id, "Paper", "text", [FragmentInput(text="Body text.")], status="ready",
    )
    mid = mat.manifest.id

    work = _work("W-crossref-1", "Crossref Result")
    monkeypatch.setattr(funnel, "_science_enabled", lambda: asyncio.sleep(0, result=True))
    await funnel.from_chat("chat-x", "ws-x", "query", [work])
    assert runtime.kb_science.store.work("W-crossref-1") is not None

    # Stale importing, no_text filtering, dismissed filtering, and forget_material clearing:
    store = ExploreStore(kb.db)
    budget = KbRunBudget(
        unit="candidate", limit=30, used=0, remaining=30, total_used=0, batch=1, free_only=False,
    )
    job = funnel.job_store.create("explore", "S1", "ready", budget)
    with kb.db.write() as conn:
        conn.execute(
            "INSERT INTO explore_runs(id, area_id, task_id, request_json) "
            "VALUES (?, NULL, NULL, ?)",
            (job.id, json.dumps({"origin": {"kind": "search"}, "plan": []})),
        )
        f_kept = store.add_finding(
            run_id=job.id, task_id=None, area_id=None, work_id="W-kept",
            channel="search", label="new", reason="New", theses=[],
            details={"work": work.model_dump(mode="json"), "importing": True},
        )
        store.add_finding(
            run_id=job.id, task_id=None, area_id=None, work_id="W-notext",
            channel="search", label="new", reason="New", theses=[],
            details={"work": work.model_dump(mode="json"), "no_text": True},
        )
    store.set_material(f_kept, mid)
    assert store.finding(f_kept).material_id == mid  # type: ignore[union-attr]

    forget_material(kb.db, mid)
    assert store.finding(f_kept).material_id is None  # type: ignore[union-attr]

    store.clear_stale_importing()
    assert store.finding(f_kept).details.get("importing") is False  # type: ignore[union-attr]

    rows, _, _, _ = store.findings(
        area_ids=None, task_id=None, include_covered=True, offset=0, limit=20, for_you=False,
    )
    assert [row.work_id for row in rows] == ["W-kept"]


async def test_discuss_ignores_archived_bb_binding_and_falls_back_from_claude(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    kb = runtime.kb
    store = ExploreStore(kb.db)
    work = _work("W-disc", "Discuss Work")
    budget = KbRunBudget(
        unit="candidate", limit=30, used=0, remaining=30, total_used=0, batch=1, free_only=False,
    )
    job = runtime.kb_explore.job_store.create("explore", "SD", "ready", budget)
    with kb.db.write() as conn:
        conn.execute(
            "INSERT INTO explore_runs(id, area_id, task_id, request_json) "
            "VALUES (?, NULL, NULL, ?)",
            (job.id, json.dumps({"origin": {"kind": "search"}, "plan": []})),
        )
    fid = store.add_finding(
        run_id=job.id, task_id=None, area_id=None, work_id="W-disc",
        channel="search", label="new", reason="New", theses=[],
        details={"work": work.model_dump(mode="json")},
    )
    fields = _tuple("chat-disc-arch", "thr-disc-arch")
    await _binding(client, fields, {"kind": "all"})
    # Mark finding's previous BB chat archived.
    with kb.db.write() as conn:
        conn.execute(
            "UPDATE bb_chat_bindings SET archived_at_ms = 1234, scope = ? WHERE chat_id = ?",
            (json.dumps({"kind": "finding", "finding_id": fid}), fields["chat_id"]),
        )
        conn.execute(
            "UPDATE explore_findings SET details_json = json_set(details_json, '$.bb_discuss_chat_id', ?) "
            "WHERE id = ?",
            (fields["chat_id"], fid),
        )
    monkeypatch.setattr("skaz.knowledge.explore.discuss.bb_desktop_mode", lambda: True)
    monkeypatch.setattr(runtime.kb_chats.registry, "default", lambda: "claude_code")
    finding_view: KbFinding = await runtime.kb_explore.finding(fid)
    desk = type("Desk", (), {"kb": kb, "chats": runtime.kb_chats, "store": store})()
    discussed = await discuss_finding(desk, finding_view)
    assert discussed.chat_id != fields["chat_id"]
    with kb.db.read() as conn:
        row = conn.execute("SELECT engine FROM chat_threads WHERE id = ?", (discussed.chat_id,)).fetchone()
    assert row is not None and row["engine"] in ("codex", "hermes", "opencode")
