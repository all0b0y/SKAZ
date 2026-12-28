"""Agent search pages are complete, scoped, and bounded across all result types."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

import pytest

from skaz.knowledge.agents.tools import DEFAULT_MAX_OUTPUT_BYTES, ToolContext, ToolRegistry
from skaz.knowledge.index.indexer import replace_index
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.permissions.source_scope import Narrowing, SourceScope
from skaz.knowledge.service import KnowledgeService

from .test_index_scale import synthetic_scan
from .test_tools import payload


async def collect(tools: ToolRegistry, **request: Any) -> list[dict[str, Any]]:
    pages = []
    cursors = set()
    while True:
        outcome = await tools.call("skaz_search", request)
        assert len(outcome.text.encode()) <= DEFAULT_MAX_OUTPUT_BYTES
        page = payload(outcome)
        pages.append(page)
        count = sum(len(page[k]) for k in ("pages", "blocks", "materials", "fragments"))
        if request.get("format", "full") != "full":
            assert count <= request["limit"]
        if not page["has_more"]:
            assert page["next_cursor"] is None
            return pages
        cursor = page["next_cursor"]
        assert count and cursor and cursor not in cursors and len(pages) < 150
        cursors.add(cursor)
        request["cursor"] = cursor


async def test_material_name_is_not_a_citation_and_respects_filters(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    a, b = ready.create_folder("Books"), ready.create_folder("Other")
    book = ready.create_material(a.id, "Объём отчёта", "pdf", [FragmentInput(text="Пролог.", page=1)])
    paper = ready.create_material(b.id, "Объём отчёта 2", "text", [FragmentInput(text="Отчёт.")])
    mid = book.manifest.id
    query = {"query": "объем отчета"}
    response = payload(await tools.call("skaz_search", query))
    assert [m["id"] for m in response["materials"]] == [mid, paper.manifest.id]
    assert not response["fragments"]
    for filters in (
        {"folder": a.id},
        {"kinds": ["pdf"]},
        {"material_id": mid},
        {"exclude_material_ids": [paper.manifest.id]},
    ):
        result = payload(await tools.call("skaz_search", {**query, **filters, "limit": 1}))
        assert result["materials"] == [{"id": mid, "title": "Объём отчёта", "kind": "pdf"}]
        assert not result["has_more"]


async def test_exclusions_and_changed_chat_scope_apply_on_every_call(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    ids = [
        ready.create_material(
            ready.folders()[0].id, f"Chapter {i}", "text", [FragmentInput(text="chapter")]
        ).manifest.id
        for i in range(5)
    ]
    chosen = SourceScope(frozenset(ids), frozenset(ids[3:]))

    async def scope(name: str, args: Any, context: ToolContext | None) -> tuple[None, Narrowing]:
        return None, Narrowing(name, chosen)

    tools.scope = scope
    query = {"query": "chapter", "exclude_material_ids": [ids[2]], "limit": 1}
    rows = await collect(tools, **query)
    assert len(rows) == 2
    assert {r["materials"][0]["id"] for r in rows} == set(ids[:2])
    assert {r["fragments"][0]["material_id"] for r in rows} == set(ids[:2])
    cursor = rows[0]["next_cursor"]
    for changes in ({"query": "other"}, {"format": "titles"}, {"cursor": "broken"}):
        outcome = await tools.call("skaz_search", {**query, "cursor": cursor, **changes})
        assert outcome.is_error
    chosen = SourceScope(frozenset([ids[4]]), frozenset())
    stale = await tools.call("skaz_search", {**query, "cursor": cursor})
    assert stale.is_error and all(mid not in stale.text for mid in ids)
    fresh = payload(await tools.call("skaz_search", query))
    assert fresh["materials"][0]["id"] == fresh["fragments"][0]["material_id"] == ids[4]
    assert not fresh["has_more"]


async def test_rank_rollback_preserves_current_permissions_and_invalidates_cursors(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    replace_index(ready.db, synthetic_scan(3, 5, 3, blocks=5))
    tools = ToolRegistry(ready)
    allowed = frozenset(f"{kind}-{i}" for kind in ("mat", "pg") for i in range(3))
    chosen = SourceScope(allowed, frozenset())

    async def scope(name: str, args: Any, context: ToolContext | None) -> tuple[None, Narrowing]:
        return None, Narrowing(name, chosen)

    tools.scope = scope
    query = {"query": "entropy", "limit": 2}

    async def verify(order: str) -> str:
        pages = await collect(tools, **query)
        fragments = [row for p in pages for row in p["fragments"]]
        blocks = [row for p in pages for row in p["blocks"]]
        assert [f["material_id"] for f in fragments] == [f"mat-{i}" for i in order]
        assert [b["page_id"] for b in blocks] == [f"pg-{i}" for i in order]
        assert len({f["ref"] for f in fragments}) == len(order)
        assert len({b["block_id"] for b in blocks}) == len(order)
        assert all(hidden not in str(pages) for hidden in chosen.excluded)
        return str(pages[0]["next_cursor"])

    async def stale(cursor: str) -> None:
        response = await tools.call("skaz_search", {**query, "cursor": cursor})
        assert response.is_error and not any(key in response.text for key in allowed)

    flag = "SKAZ_MATERIAL_RANKING"
    monkeypatch.delenv(flag, raising=False)
    modern = await verify("012" * 5)
    monkeypatch.setenv(flag, "legacy")
    await stale(modern)
    old = await verify("012" + "000011112222")
    chosen = SourceScope(allowed, frozenset({"mat-1", "pg-1"}))
    monkeypatch.setenv(flag, "unknown")
    await stale(modern)
    restricted = await verify("02" * 5)
    monkeypatch.setenv(flag, "legacy")
    await stale(old)
    await stale(restricted)
    await verify("02" + "00002222")


@pytest.mark.parametrize("fmt", ["full", "snippets", "titles"])
async def test_pages_merge_all_four_sections_under_one_byte_limit(ready: KnowledgeService, fmt: str) -> None:
    scan = synthetic_scan(12, 2, 12, blocks=2)
    large = "target " + "ю" * 1200
    for i, material in enumerate(scan.materials):
        text = large if i != 0 else "Not in this body"
        title = f"Target {i}" if i != 1 else "No heading match"
        material.files.fragments[:] = [replace(f, text=text) for f in material.files.fragments]
        scan.materials[i] = replace(material, files=replace(material.files, title=title))
        page = scan.pages[i]
        scan.pages[i] = replace(page, title=title, blocks=tuple(replace(b, text=text) for b in page.blocks))
    replace_index(ready.db, scan)
    tools = ToolRegistry(ready)
    limit = 30 if fmt == "full" else 3
    rows = await collect(tools, query="target", format=fmt, limit=limit)
    assert len(rows) > 1
    mats = [hit["id"] for row in rows for hit in row["materials"]]
    pages = [hit["id"] for row in rows for hit in row["pages"]]
    fragments = [hit for row in rows for hit in row["fragments"]]
    blocks = [hit for row in rows for hit in row["blocks"]]
    named = set(range(12)) if fmt == "titles" else set(range(12)) - {1}
    assert len(mats) == len(pages) == len(named)
    assert set(mats) == {f"mat-{i}" for i in named}
    assert set(pages) == {f"pg-{i}" for i in named}
    if fmt == "titles":
        assert not fragments and not blocks
    else:
        assert len(fragments) == len(blocks) == 22
        assert {f["ref"] for f in fragments} == {f"mat-{i}:seg-{j}" for i in range(1, 12) for j in (1, 2)}
        assert {b["block_id"] for b in blocks} == {f"c-{i}-{j}" for i in range(1, 12) for j in (0, 1)}
        assert len({f["material_id"] for f in fragments[:11]}) == 11
        assert all("**target**" in f["snippet"] for f in fragments)
        assert all("time" in f for f in fragments)


async def test_adjacent_and_direct_matches_share_one_stable_stream(ready: KnowledgeService) -> None:
    folder = ready.folders()[0].id
    split = ready.create_material(folder, "Partial", "text",
                                  [FragmentInput(text=t) for t in ("alpha", "beta")])
    direct = ready.create_material(folder, "Direct", "pdf", [FragmentInput(text="alpha beta", page=7)])
    ready.create_material(folder, "Alpha beta notes", "text", [FragmentInput(text="preface")])
    ready.create_material(folder, "Alpha beta examples", "text", [FragmentInput(text="preface")])
    pages = await collect(ToolRegistry(ready), query="alpha beta", limit=1)
    assert len(pages) == 2
    (first,) = pages[0]["fragments"]
    assert first["page"] == 7 and first["material_id"] == direct.manifest.id
    (second,) = pages[1]["fragments"]
    assert second["material_id"] == split.manifest.id
    assert second["adjacent"]["ref"] == f"{split.manifest.id}:seg-2"
    combined = await collect(ToolRegistry(ready), query="alpha beta", limit=20)
    assert len(combined) == 1 and combined[0]["fragments"] == [first, second]
