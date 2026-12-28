"""The graph over HTTP, including the page panel and conditional compact snapshots."""

from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import perf_counter
from typing import Any

import httpx
import pytest

from skaz.knowledge.api.graph import graph_response
from skaz.knowledge.index import indexer
from skaz.knowledge.index.scanner import IndexedBlock, ScannedPage
from skaz.knowledge.markdown.page import PageMeta
from skaz.knowledge.service import KnowledgeService

GRAPH = "/kb/graph"
COMPACT = {"view": "compact"}


def put(kb: KnowledgeService, key: str, folder: str, links: str = "", *, title: str = "") -> None:
    title = title or key
    meta = PageMeta(skaz_id=key, kind="concept", title=title, language="en", folders=(folder,))
    blocks = (IndexedBlock("c-0", 0, None, "explanation", "agent", "h", links, True),) if links else ()
    indexer.put_page(kb.db, ScannedPage(meta, title, f"Wiki/{key}.md", f"hash-{title}", blocks))


async def test_graph_compact_is_indexed_like_full_and_etag_varies_by_filter(
    kb_app: Any, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await kb_client.post("/kb/library", json={})
    kb, wiki = kb_app.state.runtime.kb, kb_app.state.runtime.kb_wiki
    folder = kb.create_folder("Group").id
    put(kb, "a", folder, "[[b]] [[c]] [[d]]")
    put(kb, "b", folder, "[[a]]")
    put(kb, "c", folder)
    put(kb, "d", kb.create_folder("Outside").id)
    full = await kb_client.get(GRAPH)
    graph = full.json()
    result = await kb_client.get(GRAPH, params=COMPACT)
    assert result.status_code == 200
    ids = [node["id"] for node in graph["nodes"]]
    assert ids == ["a", "b", "c", "d"]
    compact = result.json()
    outside = graph["nodes"][3]["folder_ids"][0]
    names = {item["id"]: item["name"] for item in compact.pop("folder_names")}
    assert names == {folder: "Group", outside: "Outside"}
    assert compact == {
        "ids": ids,
        "titles": [node["title"] for node in graph["nodes"]],
        "kinds": [node["kind"] for node in graph["nodes"]],
        "folders": [node["folder_ids"] for node in graph["nodes"]],
        "hubs": [True, False, False, False],
        "edges": [[ids.index(edge["source"]), ids.index(edge["target"])] for edge in graph["edges"]],
        "lines": "tttt", "sources": [[], [], [], []], "materials": [], "topics": [],
    }
    tag = result.headers["etag"]
    assert re.fullmatch(r'"[a-f0-9]{64}"', tag)
    assert tag != full.headers["etag"]
    headers = {"If-None-Match": tag}
    group = await kb_client.get(GRAPH, params={**COMPACT, "folder_id": folder}, headers=headers)
    assert group.status_code == 200 and group.headers["etag"] != tag
    assert group.json()["ids"] == ["a", "b", "c"]
    assert group.json()["edges"] == [[0, 1], [0, 2], [1, 0]]
    assert group.json()["hubs"] == [False, False, False]
    missing = await kb_client.get(GRAPH, params={**COMPACT, "folder_id": "missing"}, headers=headers)
    assert missing.status_code == 404
    assert (await kb_client.get(GRAPH, params={"view": "unknown"})).status_code == 422

    def no_graph(*_: Any, **__: Any) -> None:
        pytest.fail("a conditional hit must not materialize the graph")

    with monkeypatch.context() as guard:
        guard.setattr(wiki.graph, "graph", no_graph)
        guard.setattr(wiki.graph, "compact", no_graph)
        guard.setattr(wiki.graph, "edges", no_graph)
        for value in [tag, f'"old", W/{tag}']:
            hit = await kb_client.get(GRAPH, params=COMPACT, headers={"If-None-Match": value})
            assert hit.status_code == 304 and hit.content == b"" and hit.headers["etag"] == tag
    put(kb, "a", folder, "[[b]]", title="Updated")
    changed = await kb_client.get(GRAPH, params=COMPACT, headers=headers)
    assert changed.status_code == 200 and changed.headers["etag"] != tag
    assert "Updated" in changed.json()["titles"]


async def test_ready_graph_reads_the_last_index_during_a_background_file_scan(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    await kb_client.post("/kb/library", json={})
    kb, wiki = kb_app.state.runtime.kb, kb_app.state.runtime.kb_wiki
    put(kb, "saved", "fld-inbox")
    with ThreadPoolExecutor(max_workers=1) as executor, kb.writing():
        # The scanner holds the file lock, but has not started replacing index rows.
        response = executor.submit(graph_response, wiki, None, None, "compact", None).result(timeout=2)
        assert response.status_code == 200 and b'"saved"' in bytes(response.body)


async def test_graph_tag_cannot_reuse_another_library(
    kb_app: Any, kb_client: httpx.AsyncClient, documents: Path,
) -> None:
    await kb_client.post("/kb/library", json={})
    first = await kb_client.get(GRAPH, params=COMPACT)
    kb_app.state.runtime.kb.connect(str(documents / "Second"))
    next_graph = await kb_client.get(GRAPH, params=COMPACT, headers={"If-None-Match": first.headers["etag"]})
    assert next_graph.json() == first.json()
    assert next_graph.status_code == 200 and next_graph.headers["etag"] != first.headers["etag"]


async def test_revalidate_when_a_path_link_breaks_without_editing_the_file(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Group").id
    put(kb, "a", folder, "[[Wiki/b]]")
    # A different title rules out the resolver's fallback from a path to a bare name.
    put(kb, "b", folder, title="Topic")
    first = await kb_client.get(GRAPH, params=COMPACT)
    assert first.json()["edges"] == [[0, 1]]
    with kb.db.write() as conn:
        conn.execute("UPDATE pages SET rel_path='Wiki/moved.md' WHERE id='b'")
    changed = await kb_client.get(GRAPH, params=COMPACT, headers={"If-None-Match": first.headers["etag"]})
    assert changed.status_code == 200 and changed.json()["edges"] == []


async def test_page_graph_is_local_in_both_directions(
    kb_app: Any, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await kb_client.post("/kb/library", json={})
    kb, wiki = kb_app.state.runtime.kb, kb_app.state.runtime.kb_wiki
    inside, outside = kb.create_folder("Inside").id, kb.create_folder("Outside").id
    put(kb, "a", inside, "[[b]]")
    put(kb, "b", inside, "[[c]] [[d]]")
    put(kb, "c", outside, "[[a]]")
    put(kb, "d", outside)
    put(kb, "e", inside)

    def no_all(*_: Any, **__: Any) -> None:
        pytest.fail("opening Connections must not read the whole graph or hash every page")

    monkeypatch.setattr(wiki.graph, "edges", no_all)
    monkeypatch.setattr(wiki.graph, "signature", no_all)
    params = {"page_id": "a"}
    page = await kb_client.get(GRAPH, params=params)
    assert page.status_code == 200
    near = page.json()
    assert [n["id"] for n in near["nodes"]] == ["a", "b", "c"]
    assert [(e["source"], e["target"], e["cross_folder"]) for e in near["edges"]] == [
        ("a", "b", False), ("c", "a", True),
    ]
    assert near["edges"][0]["block_id"] == "c-0"
    headers = {"If-None-Match": page.headers["etag"]}
    assert (await kb_client.get(GRAPH, params=params, headers=headers)).status_code == 304
    only = await kb_client.get(GRAPH, params={**params, "folder_id": inside}, headers=headers)
    assert [n["id"] for n in only.json()["nodes"]] == ["a", "b"]
    isolated = await kb_client.get(GRAPH, params={**COMPACT, "page_id": "e"}, headers=headers)
    assert isolated.json()["ids"] == ["e"] and not isolated.json()["edges"]
    for query in [{"page_id": "missing"}, {**params, "folder_id": outside}]:
        assert (await kb_client.get(GRAPH, params=query, headers=headers)).status_code == 404


def seed_graph(kb: KnowledgeService, count: int) -> None:
    """A synthetic published index. Leave no pending text for the graph refresher to parse."""
    ids = [f"pg-{n:08x}" for n in range(count)]
    with kb.db.write() as conn:
        conn.executemany(
            "INSERT INTO pages(id,kind,title,rel_path,language,file_sha256,indexed_at) "
            "VALUES (?, 'concept', ?, ?, 'en', 'digest', 'now')",
            ((key, f"Point {n}", f"Wiki/{key}.md") for n, key in enumerate(ids)),
        )
        conn.executemany("INSERT INTO page_folders VALUES (?, 'fld-main')", ((key,) for key in ids))
        conn.executemany(
            "INSERT INTO edges VALUES ('page', ?, 'page', ?, 'link', ?, 'c-example')",
            ((key, ids[(n + offset) % count], key) for n, key in enumerate(ids) for offset in (1, 2, 3)),
        )
        conn.execute("DELETE FROM graph_dirty")


async def test_compact_graph_size_and_revalidation_at_10k(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    seed_graph(kb_app.state.runtime.kb, 10_000)
    start = perf_counter()
    full = await kb_client.get(GRAPH)
    middle = perf_counter()
    result = await kb_client.get(GRAPH, params=COMPACT)
    sent = perf_counter()
    assert len(result.content) < 1_050_000 and len(result.content) * 5 < len(full.content)
    hit = await kb_client.get(GRAPH, params=COMPACT, headers={"If-None-Match": result.headers["etag"]})
    done = perf_counter()
    assert hit.status_code == 304 and hit.content == b""
    graph = result.json()
    assert len(graph["ids"]) == 10_000 and len(graph["edges"]) == 30_000
    print(f"10k/30k: full {len(full.content)} B {(middle-start)*1000:.1f} ms, "
          f"compact {len(result.content)} B {(sent-middle)*1000:.1f} ms, 304 {(done-sent)*1000:.1f} ms")
