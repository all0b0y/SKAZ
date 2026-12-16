"""Data for the Explore graph and the origin of each result."""
import asyncio
import json
from collections.abc import Sequence
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.tools import ToolRegistry
from skaz.knowledge.api.deps import get_kb
from skaz.knowledge.api.explore import get_service
from skaz.knowledge.api.schemas_explore import KbFunnelStart, KbWikiGapOrigin
from skaz.knowledge.api.schemas_explore_common import KbContinue, KbRunBudget
from skaz.knowledge.decisions.protocol import ChoiceAnswer, ChoiceQuestion
from skaz.knowledge.freshness import service as freshness
from skaz.knowledge.permissions.science_tools import science_search_tool
from skaz.knowledge.permissions.search_rules import WebRules
from skaz.knowledge.science import openalex
from skaz.knowledge.service import KnowledgeService
from tests.knowledge.test_b1_science import NOW, fixture_json, ok_json
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_b2_funnel import run_to_end, work
from tests.knowledge.test_b5_freshness import _add_material
from tests.knowledge.test_ex3_explore import page
from tests.knowledge.test_science_tools import CatalogChat
from tests.knowledge.test_science_tools import catalog as catalog
from tests.knowledge.test_web_read import payload


async def test_graph_counts_all_undated_materials_on_every_page(
    kb_app: Any, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    kb: KnowledgeService = kb_app.state.runtime.kb
    kb.connect(None)
    monkeypatch.setattr(freshness, "MAX_PAGE_LIST", 1)
    for year in (2022, 2024):
        _add_material(kb, title=str(year), origin={"type": "url", "url": f"https://example.org/{year}"},
                      html=f'<html><head><meta name="date" content="{year}-01-05"></head></html>')
    for title in ("Undated", "Unknown"):
        _add_material(kb, title=title, kind="text")
    # The fixture writes its original HTML after import. Browsing reads only saved dates.
    await kb_client.post("/kb/materials/publication-index", json={})
    url = "/kb/materials/by-publication"
    query = {"dates": {"unknown": "separate"}, "limit": 1}
    first = (await kb_client.post(url, json=query)).json()
    assert first["next_cursor"]
    last = (await kb_client.post(url, json={**query, "cursor": first["next_cursor"]})).json()
    assert last["next_cursor"] is None
    assert [batch["materials"][0]["publication"]["year"] for batch in (first, last)] == [2024, 2022]
    for batch in (first, last):
        assert batch["unknown_count"] == 2
        assert len(batch["unknown_date"]) == 1
        assert batch["materials"][0]["wiki_pages"] == 0
    dated_only = (await kb_client.post(url, json={"dates": {}})).json()
    assert dated_only["unknown_count"] == 2
    assert dated_only["unknown_date"] == []


def _concept(kb: KnowledgeService, sources: int) -> None:
    with kb.db.write() as db:
        db.execute(
            "INSERT INTO pages(id,kind,title,rel_path,language,file_sha256,indexed_at)"
            " VALUES ('p','concept','Interleaving','p.md','en','hash','2026-01-01')"
        )
        db.executemany("INSERT INTO page_sources VALUES ('p',?)", [(str(i),) for i in range(sources)])


async def test_only_real_wiki_gaps_can_be_attributed_by_the_caller(
    kb_app: Any, kb_client: httpx.AsyncClient
) -> None:
    runtime = kb_app.state.runtime
    runtime.kb.connect(None)
    _concept(runtime.kb, 2)
    url = "/kb/explore/runs"
    for origin, status in [
        ({"kind": "chat", "chat_id": "x"}, 422),
        ({"kind": "library"}, 422),
        ({"kind": "search"}, 422),
        ({"kind": "wiki_gap", "page_id": "absent"}, 404),
        ({"kind": "wiki_gap", "page_id": "p", "gap": "no_source"}, 422),
        ({"kind": "wiki_gap", "page_id": "p"}, 422),
    ]:
        response = await kb_client.post(url, json={"query": "topic", "origin": origin})
        assert response.status_code == status
    with runtime.kb.db.write() as db:
        db.execute("DELETE FROM page_sources")
        db.execute("UPDATE pages SET kind='note' WHERE id='p'")
    body = {"query": "topic", "origin": {"kind": "wiki_gap", "page_id": "p"}}
    assert (await kb_client.post(url, json=body)).status_code == 422
    assert not (await runtime.kb_explore.searches()).items


@pytest.mark.parametrize(("sources", "gap", "reason"), [
    (0, "no_source", "no sources"), (1, "one_source", "only one source"),
])
async def test_wiki_origin_keeps_the_gap_but_uses_the_current_title(
    parts: SimpleNamespace, sources: int, gap: str, reason: str
) -> None:
    _concept(parts.kb, sources)
    parts.science.search_works = [work(1)]
    run = await run_to_end(parts, KbFunnelStart(
        query="Interleaving", channels=["search"], origin=KbWikiGapOrigin(kind="wiki_gap", page_id="p"),
    ))
    origin = parts.funnel.store.run(run.id).request["origin"]
    assert origin == {"kind": "wiki_gap", "page_id": "p", "gap": gap}
    with parts.kb.db.write() as db:
        db.execute("UPDATE pages SET title='Practice' WHERE id='p'")
        db.execute("INSERT INTO page_sources VALUES ('p', 'new')")
    (finding,) = await page(parts, run.id)
    assert finding.origin == (await parts.funnel.searches()).items[0].origin
    assert (finding.origin.kind, finding.origin.page_id, finding.origin.page_title) == (
        "wiki_gap", "p", "Practice",
    )
    assert finding.origin.note == f"«Practice» has {reason}"


async def test_weekly_novelty_and_legacy_origins_count_every_active_page(parts: SimpleNamespace) -> None:
    parts.science.search_works = [work(1)]
    weekly = await run_to_end(parts, KbFunnelStart(area_id="area-ai", channels=["search"]), free_only=True)
    checked = await run_to_end(parts, KbFunnelStart(candidate_ids=await parts.funnel.waiting(weekly.id)))
    assert weekly.owner == checked.owner == "weekly"
    (library,) = await page(parts, checked.id)
    assert library.origin.kind == "library"
    parts.science.search_works = [work(2), work(3), work(4)]
    search = await run_to_end(parts, KbFunnelStart(query="paper", channels=["search"]))
    assert parts.funnel.store.run(search.id).request["origin"] == {"kind": "search"}
    with parts.kb.db.write() as db:
        db.execute("UPDATE explore_runs SET request_json=json_remove(request_json, '$.origin')")
    searches = {s.id: s.origin.kind for s in (await parts.funnel.searches()).items}
    assert searches == {weekly.id: "library", checked.id: "library", search.id: "search"}
    shown = await parts.funnel.findings(limit=1)
    assert shown.next_cursor and shown.origin_counts == {
        "all": 4, "library": 1, "search": 3, "chat": 0, "wiki_gap": 0,
    }
    assert (await parts.funnel.findings(area_id="area-ai")).origin_counts["all"] == 1
    one, two, three = await page(parts, search.id)
    assert one.origin.kind == "search"
    await parts.funnel.dismiss(one.id)
    parts.funnel.store.update_details(two.id, {"importing": True})
    parts.funnel.store.set_material(three.id, "material")
    assert (await parts.funnel.findings(limit=1)).origin_counts["all"] == 1


async def test_five_fit_choices_in_one_call_and_rank_before_pagination(parts: SimpleNamespace) -> None:
    scores = [3, 5, 2, 1, 4]
    calls: list[Sequence[ChoiceQuestion]] = []

    async def score(questions: Sequence[ChoiceQuestion]) -> list[ChoiceAnswer]:
        calls.append(questions)
        return [
            ChoiceAnswer(str(fit), {str(fit): 1.0}, 1.0)
            for fit, _ in zip(scores, questions, strict=True)
        ]

    parts.deciders._layer.ask_many = score
    parts.science.search_works = [work(index) for index in range(5)]
    run = await run_to_end(parts, KbFunnelStart(query="topic", channels=["search"]))
    assert len(calls) == 1 and len(calls[0]) == 5
    assert all(list(q.options) == ["5", "4", "3", "2", "1"] for q in calls[0])
    for index, fit in enumerate(scores):
        decision = json.loads(parts.jobs.result(run.id, f"work-{index}", "decision"))
        assert decision["fit"] == fit and decision["on_topic"] == (fit >= 3)
    assert set(parts.novelty.checked) == {"work-0", "work-1", "work-4"}
    assert [item.relevance for item in await page(parts, run.id)] == [1, 0.75, 0.5]
    for run_id in (None, run.id):
        cursor = None
        for expected in (1, 0.75, 0.5):
            results = await parts.funnel.findings(run_id=run_id, cursor=cursor, limit=1)
            assert results.groups[0].findings[0].relevance == expected
            cursor = results.next_cursor
        assert cursor is None


async def test_reuse_and_manual_fit_have_no_score(parts: SimpleNamespace) -> None:
    parts.science.search_works = [work(1), work(2, title="Off topic")]
    weekly = await run_to_end(parts, KbFunnelStart(query="topic", channels=["search"]), free_only=True)
    await parts.funnel.mark_fits(weekly.id, "work-2")
    checked = await run_to_end(parts, KbFunnelStart(candidate_ids=await parts.funnel.waiting(weekly.id)))
    assert parts.deciders._layer.asked == 2
    assert json.loads(parts.jobs.result(checked.id, "work-1", "decision"))["reused"]
    assert [item.relevance for item in await page(parts, checked.id)] == [None, None]


def _connect_chat(parts: SimpleNamespace, catalog: CatalogChat) -> None:
    catalog.grant()
    parts.science.store = catalog.gateway.store
    catalog.registry = ToolRegistry(parts.kb, (science_search_tool(
        catalog.gateway, catalog.broker, catalog.rules, catalog.runs.get, on_results=parts.funnel.from_chat,
    ),))


@pytest.mark.parametrize("provider", ["local", "openrouter_jev"])
async def test_chat_hands_over_only_visible_papers_and_waits_for_continue(
    parts: SimpleNamespace, catalog: CatalogChat, provider: str
) -> None:
    _connect_chat(parts, catalog)
    layer = parts.deciders._layer
    layer.id = provider
    catalog.rules.set_global(WebRules(only_on=True, only=("arxiv.org",)))
    item = {**fixture_json("openalex_work_open.json"), "publication_year": 2026}
    hidden = {"id": "W112", "title": "Blocked", "primary_location": {
        "landing_page_url": "https://denied.example.com/private",
    }}
    results = [hidden, item, {**item, "id": "W111"}]
    catalog.bases.on(openalex.API_HOST, "/works", ok_json({"results": results}))
    answer = payload(await catalog.call(' retrieval  ("documents") '))
    assert answer["status"] == "ok" and len(answer["links"]) == 1
    (search,) = (await parts.funnel.searches()).items
    assert search.query == search.name == "retrieval documents"
    assert search.origin.kind == "chat" and search.origin.chat_title == "Chat"
    assert parts.funnel.store.run(search.id).request["origin"] == {
        "kind": "chat", "chat_id": "chat", "search_id": catalog.records[0].id,
    }
    paused = await parts.funnel.settled(search.id)
    assert paused.counters.checked == paused.counters.after_rules == 1
    assert paused.state == "paused" and paused.stop_reason == "needs_check"
    assert await parts.funnel.on_start() == []
    paused = await parts.funnel.settled(search.id)
    assert layer.asked == int(provider == "local")
    assert not parts.novelty.checked and not parts.science.calls
    assert paused.state == "paused" and paused.budget.used == 0
    await parts.funnel.resume(search.id, KbContinue(
        checkpoint_id=paused.checkpoint.id, revision=paused.checkpoint.revision,
    ))
    assert (await parts.funnel.settled(search.id)).state == "done"
    assert catalog.bases.hosts() == [openalex.API_HOST] and parts.science.count("search") == 0
    assert layer.asked == 1 and len(parts.novelty.checked) == 1
    (finding,) = await page(parts, search.id)
    assert finding.work.title == answer["links"][0]["title"]
    assert finding.origin == search.origin and (await parts.funnel.findings()).origin_counts["chat"] == 1
    with parts.kb.db.write() as db:
        db.execute("UPDATE chat_threads SET title='Renamed' WHERE id='chat'")
    assert (await parts.funnel.finding(finding.id)).origin.chat_title == "Renamed"
    with parts.kb.db.write() as db:
        db.execute("DELETE FROM chat_threads WHERE id='chat'")
    origin = (await parts.funnel.finding(finding.id)).origin
    assert origin.kind == "chat" and origin.chat_id == "chat" and origin.chat_title is None


async def test_chat_does_not_start_an_empty_or_disabled_search(
    parts: SimpleNamespace, catalog: CatalogChat
) -> None:
    _connect_chat(parts, catalog)
    catalog.bases.on(openalex.API_HOST, "/works", ok_json({"results": []}))
    assert payload(await catalog.call("unknown"))["links"] == []
    catalog.gateway.store.set_enabled(False, NOW)
    assert json.loads((await catalog.call("paper")).text)["reason"] == "science_consent_required"
    await parts.funnel.from_chat("chat", "search", "topic", [work(2)])
    assert not (await parts.funnel.searches()).items


async def test_chat_can_choose_local_at_the_first_checkpoint(parts: SimpleNamespace) -> None:
    parts.deciders._layer = None
    await parts.funnel.from_chat("chat", "search-1", "topic", [work(1), work(2)])
    (search,) = (await parts.funnel.searches()).items
    paused = await parts.funnel.settled(search.id)
    assert paused.stop_reason == "needs_check" and not parts.novelty.checked
    await parts.funnel.resume(search.id, KbContinue(
        checkpoint_id=paused.checkpoint.id, revision=paused.checkpoint.revision,
        decision_choice="download_local",
    ))
    done = await parts.funnel.settled(search.id)
    assert done.state == "done" and done.counters.decided == 2
    assert parts.novelty.checked == ["work-1", "work-2"]
    assert parts.science.count("search") == 0
    (only,) = (await parts.funnel.searches()).items
    assert only.id == search.id


async def test_chat_search_without_decider_can_continue_from_paper(
    parts: SimpleNamespace, catalog: CatalogChat, kb_app: Any, kb_client: httpx.AsyncClient
) -> None:
    kb_app.dependency_overrides[get_kb] = lambda: parts.kb
    kb_app.dependency_overrides[get_service] = lambda: parts.funnel
    parts.deciders._layer = None
    await parts.funnel.from_chat("chat", "search-1", "topic", [work(1), work(2), work(2)])
    (search,) = (await parts.funnel.searches()).items
    paused = await parts.funnel.settled(search.id)
    assert paused.counters.checked == 2 and paused.counters.decided == 0
    assert paused.budget.used == 0 and not parts.novelty.checked
    url = "/kb/paper/explore/searches"
    assert (await kb_client.get(url)).json()["items"] == []
    (row,) = (await kb_client.get(url, params={"chat_id": "chat"})).json()["items"]
    assert paused.stop_reason == "needs_check"
    assert row == {
        "id": search.id, "query": "topic", "state": "paused", "stop_reason": "needs_check",
        "checkpoint_id": paused.checkpoint.id, "checkpoint_revision": paused.checkpoint.revision,
        "chat_id": "chat", "chat_title": "Chat", "search_id": "search-1",
        "created_at": search.model_dump(mode="json")["created_at"], "found": 2,
    }
    endpoint = f"/kb/explore/runs/{row['id']}/continue"
    body = {"checkpoint_id": row["checkpoint_id"], "revision": row["checkpoint_revision"]}
    assert (await kb_client.post(endpoint, json=body)).status_code == 200
    choice = await parts.funnel.settled(search.id)
    assert choice.stop_reason == "decision_model_required" and not parts.novelty.checked
    assert (await kb_client.post(endpoint, json=body)).status_code == 409
    approve = {"checkpoint_id": choice.checkpoint.id, "revision": choice.checkpoint.revision,
               "decision_choice": "download_local"}
    assert (await kb_client.post(endpoint, json=approve)).status_code == 200
    assert (await parts.funnel.settled(search.id)).state == "done"
    assert parts.novelty.checked == ["work-1", "work-2"] and parts.science.count("search") == 0
    (done,) = (await kb_client.get(url, params={"run_id": search.id})).json()["items"]
    assert done["state"] == "done" and done["found"] == 2 and done["checkpoint_id"] is None


async def test_paper_chat_searches_are_scoped_before_pagination(
    parts: SimpleNamespace, kb_app: Any, kb_client: httpx.AsyncClient
) -> None:
    kb_app.dependency_overrides[get_kb] = lambda: parts.kb
    url = "/kb/paper/explore/searches"
    for i, chat in enumerate(("one", "two", "one"), start=1):
        await parts.funnel.from_chat(chat, f"s{i}", "topic", [work(i)])
        latest = (await parts.funnel.searches()).items[0]
        await parts.funnel.settled(latest.id)
    regular = await run_to_end(parts, KbFunnelStart(query="paper", channels=["search"]))
    (original,) = (await kb_client.get(url)).json()["items"]
    assert original == {"id": regular.id, "query": "paper", "state": "done",
                        "checkpoint_id": None, "checkpoint_revision": None}
    chats = (await kb_client.get(url, params={"chat_only": True})).json()["items"]
    assert [item["search_id"] for item in chats] == ["s3", "s2", "s1"]
    assert all(item["chat_title"] is None for item in chats)
    first = (await kb_client.get(url, params={"chat_id": "one", "limit": 1})).json()
    assert first == {"items": [chats[0]], "next_id": chats[0]["id"]}
    last = (await kb_client.get(url, params={"chat_id": "one", "after_id": first["next_id"]})).json()
    assert last == {"items": [chats[2]], "next_id": None}
    wrong = {"chat_id": "two", "run_id": chats[0]["id"]}
    assert (await kb_client.get(url, params=wrong)).json()["items"] == []
    assert (await kb_client.get(url, params={"run_id": regular.id})).json()["items"] == [original]


async def test_actual_quit_during_chat_check_is_still_recoverable(parts: SimpleNamespace) -> None:
    await parts.funnel.from_chat("chat", "s1", "topic", [work(1)])
    (search,) = (await parts.funnel.searches()).items
    paused = await parts.funnel.settled(search.id)
    assert paused.stop_reason == "needs_check"
    parts.novelty.gate = asyncio.Event()
    await parts.funnel.resume(search.id, KbContinue(
        checkpoint_id=paused.checkpoint.id, revision=paused.checkpoint.revision,
    ))
    await parts.funnel.aclose()
    assert (await parts.funnel.run(search.id)).stop_reason == "app_exit"
    parts.novelty.gate.set()
    assert await parts.funnel.on_start() == [search.id]
    recovered = await parts.funnel.settled(search.id)
    assert recovered.stop_reason == "app_exit" and recovered.budget.used == 0
    assert not parts.novelty.checked and not parts.science.calls


async def test_pending_chat_searches_skip_newer_finished_runs_before_limit(
    parts: SimpleNamespace, kb_app: Any, kb_client: httpx.AsyncClient
) -> None:
    kb_app.dependency_overrides[get_kb] = lambda: parts.kb
    await parts.funnel.from_chat("one", "pending", "topic", [work(1)])
    (first,) = (await parts.funnel.searches()).items
    await parts.funnel.settled(first.id)
    await parts.funnel.from_chat("two", "finished", "topic", [work(2)])
    latest = (await parts.funnel.searches()).items[0]
    paused = await parts.funnel.settled(latest.id)
    await parts.funnel.resume(latest.id, KbContinue(
        checkpoint_id=paused.checkpoint.id, revision=paused.checkpoint.revision,
    ))
    assert (await parts.funnel.settled(latest.id)).state == "done"
    response = await kb_client.get("/kb/paper/explore/searches", params={"pending_only": True, "limit": 1})
    page = response.json()
    assert [item["id"] for item in page["items"]] == [first.id] and page["next_id"] is None


async def test_paper_chat_history_keeps_legacy_findings_without_search_id(
    parts: SimpleNamespace, kb_app: Any, kb_client: httpx.AsyncClient
) -> None:
    kb_app.dependency_overrides[get_kb] = lambda: parts.kb
    # A completed historical run can have only saved findings and a chat reference.
    budget = KbRunBudget(
        unit="candidate", limit=30, used=1, remaining=29, total_used=1, batch=1, free_only=True,
    )
    old = parts.jobs.create("explore", "Spring flowers", "ready", budget)
    request = {"query": "Spring flowers", "origin": {"kind": "chat", "chat_id": "spring"}}
    parts.funnel.store.create_run(old.id, area_id=None, task_id=None, request=request)
    parts.jobs.stop(old.id, "completed")
    parts.funnel.store.add_finding(
        run_id=old.id, task_id=None, area_id=None, work_id="work-1", channel="search",
        label="new", reason="Observation", theses=[], details={"work": work(1).model_dump(mode="json")},
    )
    await parts.funnel.from_chat("summer", "s2", "topic", [work(2), work(3)])
    latest = (await parts.funnel.searches()).items[0]
    await parts.funnel.settled(latest.id)
    response = await kb_client.get("/kb/paper/explore/searches", params={"chat_only": True})
    assert response.status_code == 200
    assert [(row["chat_id"], row["search_id"], row["found"]) for row in response.json()["items"]] == [
        ("summer", "s2", 2), ("spring", None, 1),
    ]
