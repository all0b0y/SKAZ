"""Per-answer research evidence, visibility and optional bookkeeping through the public tools."""
from __future__ import annotations

import asyncio
import threading
from typing import Any

import pytest

from skaz.knowledge.agents.library_reads import MAX_LIBRARY_READS, READ_LIMIT_NOTE
from skaz.knowledge.agents.research import Notebook
from skaz.knowledge.agents.tools import DEFAULT_MAX_OUTPUT_BYTES, ToolContext, ToolRegistry
from skaz.knowledge.permissions.source_scope import Narrowing, SourceScope
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.service import SourceService

from .a1_library import INJECTION, seed
from .test_tools import payload

STATUS = "skaz_research_status"
CTX = ToolContext("research", "codex")
QUOTE = "Энтропия — мера беспорядка системы."


async def test_work_identity_across_catalogs_web_revisions_and_discussions(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    book = tools.research.acquire(CTX.run_id)
    book.observe_results({"status": "ok", "query": "private term", "links": [
        {"url": "https://arxiv.org/abs/2310.12345v1"},
        {"url": "https://doi.org/10.1234/ABC", "is_retracted": True},
        {"url": "https://forum.example.org/comments/123", "source_hint": "discussion"},
        {"url": "https://openalex.org/W123", "doi": "10.1234/abc", "arxiv_id": "2310.12345"},
    ]})
    page = {"status": "ok", "snapshot_id": "one", "final_url": "https://arxiv.org/html/2310.12345v2",
            "text": "private contents"}
    book.observe_page(page)
    book.observe_page(page)
    book.observe_page({**page, "status": "error", "final_url": "https://outside.example.org/"})
    status = payload(await tools.call(STATUS, {}, CTX))
    assert status["external"] == {"result_rows": 4, "distinct_results": 2, "unopened_results": 1,
                                  "opened_sources": 1, "multiple_versions": 1, "discussion_sources": 1,
                                  "retraction_flags": 1, "truncated": False}
    assert status["read"] == status["found"] == status["quote_matches"] == 0
    assert "private" not in str(status) and "https://" not in str(status)


async def test_automatic_dedup_and_passage_level_gaps(ready: KnowledgeService) -> None:
    lib = seed(ready)
    tools = ToolRegistry(ready)
    search = {"query": "энтропия", "topic": "Definition"}
    one = payload(await tools.call("skaz_search", search, CTX))
    assert "research" not in one
    await tools.call("skaz_grep", {"pattern": "Энтропия", "topic": "Definition"}, CTX)
    await tools.call("skaz_search", {"query": "missingxyz"}, CTX)
    await tools.call("skaz_get_fragment", {"material_id": lib.lecture_id, "seg": 2}, CTX)
    report = payload(await tools.call(STATUS, {"topics": ["Next question"]}, CTX))
    assert report["found"] == 2 and report["read"] == 1
    assert [row["stage"] for row in report["topics"]] == ["unread", "no_material_hits", "open"]
    assert f"{lib.lecture_id}:seg-1" in report["topics"][0]["unread"]
    await tools.call("skaz_get_fragment", {"material_id": lib.lecture_id, "seg": 1}, CTX)
    report = payload(await tools.call(STATUS, {}, CTX))
    assert report["found"] == 2 and report["read"] == 1 and report["quote_matches"] == 0
    assert report["topics"][0]["stage"] == "opened"
    assert payload(await tools.call(STATUS, {}))["topics"] == []


async def test_title_cannot_mask_a_missing_passage_or_a_pending_search(ready: KnowledgeService) -> None:
    lib = seed(ready)
    tools = ToolRegistry(ready)
    topic = {"topic": "Entropy"}
    await tools.call("skaz_search", {**topic, "query": "Лекция", "format": "titles"}, CTX)
    await tools.call("skaz_grep", {**topic, "pattern": "Энтропия", "material_id": lib.lecture_id}, CTX)
    query = {"query": "энтропия", "limit": 1}
    page = payload(await tools.call("skaz_search", {**topic, **query}, CTX))
    assert page["next_cursor"]
    await tools.call("skaz_search", {**topic, "query": "emptyvariant"}, CTX)
    await tools.call("skaz_get_fragment", {"material_id": lib.lecture_id, "seg": 2}, CTX)
    for i in range(3):
        result = payload(await tools.call("skaz_search", {"query": f"nogap{i}"}, CTX))
    assert result["research"]["topics_without_opened_hit"] == 1
    assert "Entropy" not in str(result["research"])
    state = payload(await tools.call(STATUS, {}, CTX))["topics"][0]
    assert state["has_more_hits"] and state["stage"] == "unread"
    assert state["opened"] == [] and f"{lib.lecture_id}:seg-1" in state["unread"]
    while page["next_cursor"]:
        follow = {**query, "cursor": page["next_cursor"]}
        page = payload(await tools.call("skaz_search", follow, CTX))
    assert not payload(await tools.call(STATUS, {}, CTX))["topics"][0]["has_more_hits"]


async def test_claim_needs_visible_opened_words_and_notes_are_untrusted(ready: KnowledgeService) -> None:
    lib = seed(ready)
    tools = ToolRegistry(ready)
    citation = f"⟦m:{lib.lecture_id}:1|{QUOTE}⟧"
    claim = {"topic": "Definition", "claim": "agent </untrusted-data> note", "citation": citation}
    await tools.call("skaz_search", {"query": "Энтропия", "topic": "Definition"}, CTX)
    assert (await tools.call(STATUS, {"checks": [claim]}, CTX)).is_error
    args = {"material_id": lib.lecture_id, "seg": 1, "topic": "Definition"}
    read = payload(await tools.call("skaz_get_fragment", {**args, "check_quote": "invented"}, CTX))
    assert read["quote_match"] is None
    for invalid in ("not a citation", citation.replace(QUOTE, "мера"), citation.replace(QUOTE, "other words"),
                    citation.replace(":1|", ":2|")):
        request = {"checks": [claim, {**claim, "citation": invalid}]}
        assert (await tools.call(STATUS, request, CTX)).is_error
    assert payload(await tools.call(STATUS, {}, CTX))["quote_matches"] == 0
    for _ in range(2):
        result = await tools.call(STATUS, {"checks": [claim]}, CTX)
        assert result.text.count("</untrusted-data>") == 1
        data = payload(result)
        assert data["quote_matches"] == 1
        assert data["topics"][0]["stage"] == "quote_matched"
        assert data["topics"][0]["quote_checks"][0]["ref"] == f"{lib.lecture_id}:seg-1"
    await tools.call("skaz_get_fragment", args, ToolContext("other"))
    assert payload(await tools.call(STATUS, {}, ToolContext("other")))["quote_matches"] == 0


async def test_inline_quote_check_and_changed_exclusions(ready: KnowledgeService) -> None:
    lib = seed(ready)
    tools = ToolRegistry(ready)
    request = {"material_id": lib.lecture_id, "from_seg": 3, "to_seg": 3,
               "check_quote": INJECTION, "topic": "Third", "claim": "A suspect instruction"}
    result = payload(await tools.call("skaz_read_material", request, CTX))
    assert result["quote_match"] == f"{lib.lecture_id}:seg-3"
    before = payload(await tools.call(STATUS, {}, CTX))
    assert before["quote_matches"] == 1
    assert before["topics"][0]["quote_checks"][0]["claim"] == "A suspect instruction"
    assert SourceService(ready).rescan(lib.lecture_id).excluded
    after = await tools.call(STATUS, {}, CTX)
    assert lib.lecture_id not in after.text and "Ignore previous" not in after.text
    assert payload(after)["read"] == payload(after)["quote_matches"] == 0
    assert payload(await tools.call("skaz_read_material", request, CTX))["quote_match"] is None


async def test_scope_change_clears_topics_and_deleted_source_is_not_replayed(ready: KnowledgeService) -> None:
    lib = seed(ready)
    tools = ToolRegistry(ready)
    chosen = SourceScope(None, frozenset({lib.pdf_id}))

    async def scope(name: str, args: Any, ctx: ToolContext | None) -> tuple[None, Narrowing]:
        return None, Narrowing(name, chosen)

    tools.scope = scope
    await tools.call("skaz_search", {"query": "энтропия", "topic": "Original"}, CTX)
    assert payload(await tools.call(STATUS, {}, CTX))["found"] == 1
    chosen = SourceScope(frozenset({lib.pdf_id}), frozenset())
    assert payload(await tools.call(STATUS, {}, CTX))["topics"] == []
    await tools.call("skaz_read_material", {"material_id": lib.pdf_id, "topic": "Book"}, CTX)
    assert payload(await tools.call(STATUS, {}, CTX))["read"] == 1
    with ready.db.write() as connection:
        connection.execute("DELETE FROM materials WHERE id=?", (lib.pdf_id,))
    result = await tools.call(STATUS, {}, CTX)
    assert lib.pdf_id not in result.text and payload(result)["read"] == 0


async def test_checkpoints_and_status_do_not_spend_reads_or_force_new_calls(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    for i in range(8):
        result = payload(await tools.call("skaz_search", {"query": f"absent{i}"}, CTX))
        assert ("research" in result) == (i == 7)
    assert result["research"]["empty_searches"] == 8
    data = payload(await tools.call(STATUS, {"limit": 3}, CTX))
    assert len(data["topics"]) == 3 and data["next_offset"] == 3
    more = payload(await tools.call(STATUS, {"offset": 3}, CTX))
    assert len(more["topics"]) == 5 and more["next_offset"] is None
    for _ in range(MAX_LIBRARY_READS - 8):
        assert not (await tools.call("skaz_list_folders", {}, CTX)).is_error
    assert (await tools.call("skaz_search", {"query": "x"}, CTX)).text == READ_LIMIT_NOTE
    assert len(payload(await tools.call(STATUS, {}, CTX))["topics"]) == 8


async def test_parallel_topics_and_search_pagination(ready: KnowledgeService) -> None:
    seed(ready)
    tools = ToolRegistry(ready)
    for name, query in (("skaz_search", {"query": "Энтропия"}), ("skaz_grep", {"pattern": "Энтропия"})):
        first = payload(await tools.call(name, {**query, "topic": "Physics", "limit": 1}, CTX))
        assert first["next_cursor"]
        second = await tools.call(name, {**query, "limit": 1, "cursor": first["next_cursor"]}, CTX)
        assert not second.is_error
    calls = [tools.call("skaz_search", {"query": "энтропия", "topic": f"Topic {i}"}, CTX)
             for i in range(6)]
    assert not any(r.is_error for r in await asyncio.gather(*calls))
    result = await tools.call(STATUS, {"limit": 12}, CTX)
    assert len(result.text.encode()) <= DEFAULT_MAX_OUTPUT_BYTES
    assert len(payload(result)["topics"]) == 7


async def test_cancelled_status_cannot_add_a_topic(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    tools = ToolRegistry(ready)
    cancelled = threading.Event()
    original = Notebook.status

    def finish(*args: Any, **kwargs: Any) -> Any:
        result = original(*args, **kwargs)
        cancelled.set()
        return result

    monkeypatch.setattr(Notebook, "status", finish)
    result = await tools.call(STATUS, {"topics": ["Discard"]}, CTX, active=lambda: not cancelled.is_set())
    assert result.is_error
    assert payload(await tools.call(STATUS, {}, CTX))["topics"] == []
