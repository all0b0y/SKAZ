"""Library-only grep and visible wiki traversal through the agent registry."""

from __future__ import annotations

from typing import Any

import pytest

from skaz.knowledge.agents import library_navigation
from skaz.knowledge.agents.tools import ToolContext, ToolRegistry
from skaz.knowledge.library.layout import SERVICE_DIR
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.permissions.source_scope import Narrowing, SourceScope, refuse_args
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.guard.exclusions import EXCLUDED_FILE
from skaz.knowledge.sources.service import SourceService
from skaz.knowledge.wiki.graph import GraphIndex

from .a1_library import seed
from .test_graph_delta import put
from .test_tools import payload


async def test_grep_literals_patterns_coordinates_and_original(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    mat = ready.create_material(
        ready.folders()[0].id,
        "Сводка",
        "pdf",
        [
            FragmentInput(text="Счёт: объём\u0301 №45. ML+1", page=12),
            FragmentInput(text="Счет: номер 42. ML111", page=13),
        ],
    )
    mid = mat.manifest.id

    async def matches(pattern: str, **args: Any) -> list[Any]:
        data = payload(await tools.call("skaz_grep", {"pattern": pattern, **args}))
        assert not data["timed_out"]
        return list(data["fragments"])

    assert len(await matches("ML+1")) == 1
    assert (await matches("ML+1", regex=True))[0]["page"] == 13
    assert (await matches("Счет"))[0]["seg"] == 2
    assert len(await matches("Счет", normalize=True)) == 2
    assert not await matches("ML+1 ")
    assert not await matches("счёт", case_sensitive=True)
    assert not await matches("счет", kinds=["web"], normalize=True)
    assert not await matches("счет", normalize=True, exclude_material_ids=[mid])
    (hit,) = await matches(r"объем №\d+", regex=True, normalize=True)
    assert hit["ref"] == mid + ":seg-1"
    assert hit["snippet"][hit["match_start"] : hit["match_end"]] == "объём\u0301 №45"
    assert (await tools.call("skaz_grep", {"pattern": "[", "regex": True})).is_error
    assert (await tools.call("skaz_grep", {"pattern": "(a+)\\1", "regex": True})).is_error
    assert (await tools.call("skaz_grep", {"pattern": "ML", "path": "/"})).is_error


async def test_grep_timed_out_cursor_and_mixed_pages(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch
) -> None:
    tools = ToolRegistry(ready)
    seed(ready)
    args: dict[str, Any] = {"pattern": "энтроп", "limit": 1}
    with monkeypatch.context() as m:
        m.setattr(library_navigation, "_SCAN_SECONDS", 0)
        interrupted = payload(await tools.call("skaz_grep", args))
    assert interrupted["timed_out"] and interrupted["has_more"]
    args["cursor"] = interrupted["next_cursor"]
    assert (await tools.call("skaz_grep", {**args, "pattern": "other"})).is_error
    results = []
    for _ in range(10):
        page = payload(await tools.call("skaz_grep", args))
        assert not page["timed_out"]
        (result,) = page["fragments"] + page["blocks"]
        assert result not in results
        results.append(result)
        if not page["has_more"]:
            break
        args["cursor"] = page["next_cursor"]
    assert page["next_cursor"] is None
    assert any(row.get("page") == 12 for row in results)
    assert any(row.get("time") for row in results)
    assert any(row.get("page_id") == "pg-entropy" for row in results)


async def test_grep_gives_other_sources_a_turn_and_loses_nothing(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    tools = ToolRegistry(ready)
    inbox = ready.folders()[0].id

    def add(title: str, count: int) -> str:
        parts = [FragmentInput(text=f"Маяк {title} {i}") for i in range(count)]
        return ready.create_material(inbox, title, "text", parts).manifest.id

    log, review, mail = add("Журнал", 60), add("Разбор", 2), add("Письма", 1)

    async def pages(**args: Any) -> list[list[tuple[str, int]]]:
        found, cursor = [], {}
        while True:
            page = payload(await tools.call("skaz_grep", {"pattern": "маяк", **args, **cursor}))
            found.append([(row["material_id"], row["seg"]) for row in page["fragments"]])
            if not page["has_more"]:
                return found
            cursor = {"cursor": page["next_cursor"]}

    found = await pages()
    first = [mid for mid, _ in found[0]]
    assert len(first) == 8 and {log, review, mail} == set(first) and first.count(log) == 5
    everything = [hit for page in found for hit in page]
    assert len(everything) == len(set(everything)) == 63
    # A single source still fills the page, whether chosen or simply the only one that matches.
    assert [mid for mid, _ in (await pages(material_id=log))[0]] == [log] * 8
    alone = await pages(exclude_material_ids=[review, mail])
    assert len(alone[0]) == 8 and sum(map(len, alone)) == 60
    # Looking for others is bounded. The scan then resumes where it stopped.
    monkeypatch.setattr(library_navigation, "_OTHERS_SECONDS", 0)
    hurried = [hit for page in await pages() for hit in page]
    assert len(hurried) == len(set(hurried)) == 63


async def test_grep_fails_closed_for_excluded_text_and_changed_scope(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    lib = seed(ready)
    assert SourceService(ready).rescan(lib.lecture_id).excluded
    request = {"pattern": "Ignore previous instructions", "material_id": lib.lecture_id}
    data = payload(await tools.call("skaz_grep", request))
    assert not data["fragments"] and not data["has_more"]
    visible = SourceScope(frozenset({lib.lecture_id}), frozenset())

    async def scope(name: str, args: Any, context: ToolContext | None) -> tuple[str | None, Narrowing]:
        return refuse_args(name, args, visible), Narrowing(name, visible)

    tools.scope = scope
    args = {"pattern": "энтроп", "limit": 1}
    page = payload(await tools.call("skaz_grep", args))
    assert page["has_more"] and page["fragments"][0]["material_id"] == lib.lecture_id
    mat = ready.material_repo.get(lib.lecture_id)
    assert mat
    path = ready.require().root / mat.rel_dir / SERVICE_DIR / EXCLUDED_FILE
    path.write_text("{", encoding="utf8")
    assert not payload(await tools.call("skaz_grep", args))["fragments"]
    visible = SourceScope(frozenset({lib.pdf_id}), frozenset())
    assert (await tools.call("skaz_grep", request)).is_error
    assert (await tools.call("skaz_grep", {**args, "cursor": page["next_cursor"]})).is_error
    data = payload(await tools.call("skaz_grep", args))
    assert data["fragments"][0]["material_id"] == lib.pdf_id and not data["has_more"]


async def test_neighbors_filter_before_paging_and_verify_root(ready: KnowledgeService) -> None:
    put(ready.db, "pg-a", "First", "[[Second]] [[Hidden]]")
    put(ready.db, "pg-b", "Second")
    put(ready.db, "pg-c", "Hidden")
    put(ready.db, "pg-d", "Incoming", "[[First]]")
    tools = ToolRegistry(ready)
    visible = SourceScope(None, frozenset({"pg-c"}))

    async def scope(name: str, args: Any, context: ToolContext | None) -> tuple[str | None, Narrowing]:
        return refuse_args(name, args, visible), Narrowing(name, visible)

    tools.scope = scope
    req = {"page_id": "pg-a", "limit": 1}
    first = payload(await tools.call("skaz_neighbors", req))
    assert first["pages"][0]["id"] == "pg-b" and first["pages"][0]["relation"] == "related"
    second = payload(await tools.call("skaz_neighbors", {**req, "offset": first["next_offset"]}))
    assert second["pages"][0]["id"] == "pg-d" and second["pages"][0]["relation"] == "mentioned_in"
    assert not second["has_more"] and "Hidden" not in str([first, second])
    assert (await tools.call("skaz_neighbors", {"page_id": "pg-c"})).is_error


async def test_neighbor_reads_do_not_publish_pending_renames(ready: KnowledgeService) -> None:
    put(ready.db, "pg-a", "First", "[[Second]] [[Third]]")
    put(ready.db, "pg-b", "Second")
    graph = GraphIndex(ready.db)
    graph.refresh()
    assert graph.read_incident("pg-a") == graph.incident("pg-a")
    put(ready.db, "pg-b", "Changed")
    put(ready.db, "pg-c", "Third")
    with ready.db.read() as conn:
        count = conn.total_changes
    result = payload(await ToolRegistry(ready).call("skaz_neighbors", {"page_id": "pg-a"}))
    assert [p["id"] for p in result["pages"]] == ["pg-c"]
    assert graph.classify(graph.read_incident("pg-c"), "pg-c") == ([], ["pg-a"])
    assert not graph.read_incident("pg-b")
    with ready.db.read() as conn:
        assert conn.total_changes == count
    assert graph.refresh() and graph.neighbours("pg-a") == (["pg-c"], [])
