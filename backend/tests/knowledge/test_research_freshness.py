"""Dates on visible evidence, conservative newer leads and isolated model comparisons."""
from __future__ import annotations

from dataclasses import replace
from datetime import date
from typing import Any

from skaz.knowledge.agents.tools import ToolContext, ToolRegistry
from skaz.knowledge.chats.context import ContextBuilder
from skaz.knowledge.chats.resolve import MaterialReader
from skaz.knowledge.permissions.source_scope import Narrowing, SourceScope
from skaz.knowledge.permissions.web_read import WEB_READ_TOOL, WebPageReader, WebReadArgs
from skaz.knowledge.service import KnowledgeService

from .test_freshness_metadata import article
from .test_tools import payload

STATUS = "skaz_research_status"
CTX = ToolContext("document-1", "codex")


async def test_only_opened_library_copies_match_external_versions(ready: KnowledgeService) -> None:
    first = article(ready, url="https://arxiv.org/pdf/2212.12345v1.pdf?token=PROTECTED")
    second = article(ready, url="https://arxiv.org/abs/2212.12345v1")
    tools = ToolRegistry(ready)
    await tools.call("skaz_search", {"query": "First"}, CTX)
    await tools.call("skaz_read_material", {"material_id": first}, CTX)
    tools.research.acquire(CTX.run_id).observe_results({
        "status": "ok", "links": [{"url": "https://arxiv.org/html/2212.12345v2"}],
    })
    external = payload(await tools.call(STATUS, {}, CTX))["external"]
    assert external["matching_materials"] == external["other_versions_seen"] == [first]
    assert second not in str(external) and "PROTECTED" not in str(external)
    assert external["unopened_results"] == 1


async def test_publication_is_consistent_in_attachment_results_and_read(ready: KnowledgeService) -> None:
    mid = article(ready, published_at="2019", modified_at="2020-09", version="v2", author="А. Петров")
    tools = ToolRegistry(ready)
    for name, args, section in (
        ("skaz_search", {"query": "Paper", "format": "titles"}, "materials"),
        ("skaz_search", {"query": "First"}, "fragments"),
        ("skaz_grep", {"pattern": "First"}, "fragments"),
        ("skaz_list_materials", {}, "materials"),
    ):
        out = payload(await tools.call(name, args, CTX))
        assert out[section][0]["freshness"] == {
            "published": "2019", "source_updated": "2020-09", "version": "v2",
            "publication_origin": "metadata",
        }
    for name, params in (("skaz_get_fragment", {"seg": 1}), ("skaz_read_material", {})):
        material = payload(await tools.call(name, {"material_id": mid, **params}, CTX))["material"]
        assert material["freshness"]["published"] == "2019"
        assert material["freshness"]["author"] == "А. Петров" and "PROTECTED" not in str(material)
        assert material["today"] == date.today().isoformat()
    attached = ContextBuilder(ready, MaterialReader(ready))._attachment(mid, 500)
    assert attached and '"published":"2019"' in attached[0] and "PROTECTED" not in attached[0]


async def test_timeline_respects_scope_partial_dates_and_unknowns(ready: KnowledgeService) -> None:
    old = article(ready, published_at="2018")
    article(ready, published_at="2018-09")
    new = article(ready, published_at="2020-07")
    hidden = article(ready, published_at="2022")
    article(ready, published_at="2999")
    article(ready, fetched_at="2025-01-01")
    tools = ToolRegistry(ready)

    async def scope(name: str, args: Any, ctx: ToolContext | None) -> tuple[None, Narrowing]:
        return None, Narrowing(name, SourceScope(None, frozenset({hidden})))

    tools.scope = scope
    matches = await tools.call("skaz_search", {"query": "First"}, CTX)
    assert hidden not in matches.text and '"published":"2022"' not in matches.text
    await tools.call("skaz_read_material", {"material_id": old}, CTX)
    status = await tools.call(STATUS, {}, CTX)
    assert hidden not in status.text
    topic = payload(status)["topics"][0]
    dates = topic["freshness"]
    assert dates["opened_publications"] == ["2018"]
    assert dates["unknown_or_future"] == 2 and dates["dated_materials"] == 3
    assert dates["newer_unopened"] == [{"id": new, "published": "2020-07"}]
    await tools.call("skaz_read_material", {"material_id": new}, CTX)
    assert payload(await tools.call(STATUS, {}, CTX))["topics"][0]["freshness"]["newer_unopened"] == []


async def test_external_comparison_requires_open_page_and_local_quote(ready: KnowledgeService) -> None:
    mid = article(ready, published_at="2019")
    tools = ToolRegistry(ready)
    url = "https://example.org/article"

    async def read(ctx: ToolContext | None, args: WebReadArgs) -> dict[str, Any]:
        return {"status": "ok", "snapshot_id": "snap", "published_at": "2024-06",
                "fetched_at": "2025-01-01", "text": "an update with private words", "url": args.url}

    tools.add([replace(WebPageReader(None, None, None).tool(), run=read)])  # type: ignore[arg-type]
    request = {"material_id": mid, "topic": "Evidence", "claim": "old", "check_quote": "First."}
    await tools.call("skaz_read_material", request, CTX)
    note = {"topic": "Evidence", "claim": "old", "citation": f"⟦m:{mid}:1|First.⟧",
            "comparison": {"snapshot_id": "snap", "assessment": "updates"}}
    checks = {"checks": [note]}
    assert (await tools.call(STATUS, checks, CTX)).is_error
    await tools.call(WEB_READ_TOOL, {"url": url}, ToolContext("another"))
    assert (await tools.call(STATUS, checks, CTX)).is_error
    assert not (await tools.call(WEB_READ_TOOL, {"url": url}, CTX)).is_error
    before = payload(await tools.call(STATUS, {}, CTX))["topics"][0]["quote_checks"]
    assert len(before) == 1 and "comparison" not in before[0]
    assert (await tools.call(STATUS, {"checks": [{**note, "citation": f"⟦m:{mid}:1|fake⟧"}]}, CTX)).is_error
    for args in (checks, {}, checks):
        outcome = await tools.call(STATUS, args, CTX)
        assert url not in outcome.text and "private words" not in outcome.text
        result = payload(outcome)
        assert result["quote_matches"] == 1
        check = result["topics"][0]["quote_checks"][0]
        assert check["published"] == "2019"
        comparison = check["comparison"]
        assert comparison["model_assessment"] == "updates"
        assert comparison["published"] == "2024-06" and comparison["compared_at"].endswith("Z")
    tools.research.forget(CTX.run_id)
    await tools.call("skaz_read_material", request, CTX)
    assert (await tools.call(STATUS, checks, CTX)).is_error


async def test_late_page_cannot_reach_another_answer(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)

    async def read(ctx: ToolContext | None, args: WebReadArgs) -> dict[str, Any]:
        tools.research.forget(CTX.run_id)
        tools.research.acquire(CTX.run_id)
        return {"status": "ok", "snapshot_id": "late", "text": "private words"}

    tools.add([replace(WebPageReader(None, None, None).tool(), run=read)])  # type: ignore[arg-type]
    result = await tools.call(WEB_READ_TOOL, {"url": "https://example.org/article"}, CTX)
    assert result.is_error and "private words" not in result.text
    assert not tools.research.acquire(CTX.run_id).pages


async def test_publication_period_qualification_reaches_the_quote_log(ready: KnowledgeService) -> None:
    from skaz.knowledge.library.library import INBOX_ID
    from skaz.knowledge.sources.service import SourceService

    text = "First. Publication date: 2018–2020."
    mid = SourceService(ready).add_text(text, INBOX_ID, "Review").material_id
    tools = ToolRegistry(ready)
    for name, args, section in (
        ("skaz_search", {"query": "First"}, "fragments"),
        ("skaz_grep", {"pattern": "First"}, "fragments"),
        ("skaz_list_materials", {}, "materials"),
    ):
        out = payload(await tools.call(name, args, CTX))
        facts = out[section][0]["freshness"]
        assert facts["published"] == "2018" and facts["published_end"] == "2020"
        assert facts["publication_origin"] == "text" and facts["publication_confidence"] == "estimate only"
    request = {"material_id": mid, "topic": "Edition", "claim": "first", "check_quote": text}
    read = payload(await tools.call("skaz_read_material", request, CTX))
    assert read["material"]["freshness"]["publication_confidence"] == "estimate only"
    status = payload(await tools.call(STATUS, {}, CTX))
    topic = next(item for item in status["topics"] if item["topic"] == "Edition")
    check = topic["quote_checks"][0]
    assert check["published"] == "2018" and check["published_end"] == "2020"
    assert check["publication_confidence"] == "estimate only"
    assert not topic["freshness"]["newer_unopened"]


def test_small_search_budget_keeps_each_distinct_period_before_repeat_rows(ready: KnowledgeService) -> None:
    from unittest.mock import patch

    from skaz.knowledge.agents import tools
    from skaz.knowledge.library.library import INBOX_ID
    from skaz.knowledge.sources.service import SourceService

    src = SourceService(ready)
    ids = [src.add_text(f"Publication date: 2018–2020. Edition {i}", INBOX_ID, f"Edition {i}").material_id
           for i in range(2)]
    items = [{"material_id": mid, "seg": pos} for pos, mid in enumerate([ids[0], ids[0], ids[1]], start=1)]
    result: dict[str, Any] = {"materials": [], "fragments": items, "next_cursor": "continue"}
    name = "skaz_search"
    budget = tools.size(tools.render(name, result)) + 330
    with patch.object(tools, "DEFAULT_MAX_OUTPUT_BYTES", 512 + budget):
        output = tools._dated_hits(ready, name, result)
    assert output["next_cursor"] == "continue" and len(output["fragments"]) == 3
    assert output["freshness_incomplete"] is True
    assert tools.size(tools.render(name, output)) <= budget
    assert "freshness" not in output["fragments"][1]
    for ix in [0, 2]:
        dates = output["fragments"][ix]["freshness"]
        assert dates["published_end"] == "2020" and dates["publication_confidence"] == "estimate only"
