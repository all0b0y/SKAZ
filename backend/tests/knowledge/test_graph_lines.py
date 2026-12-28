"""What each line of the compact graph is, and which materials and topics its pages come from.

The sheet hides automatic lists and groups pages into islands. Both rest on these columns, so the
tests go through HTTP and the real index and never look at how the answer is put together.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, cast

import httpx
import pytest

from skaz.knowledge.index import indexer
from skaz.knowledge.index.scanner import IndexedBlock, ScannedPage
from skaz.knowledge.markdown.page import PageKind, PageMeta
from skaz.knowledge.markdown.text import name_key
from skaz.knowledge.service import KnowledgeService

GRAPH = "/kb/graph"
COMPACT = {"view": "compact"}
#: (block id, kind, text)
Line = tuple[str, str, str]


def put(kb: KnowledgeService, key: str, folders: Sequence[str], *lines: Line, kind: str = "concept",
        sources: Sequence[str] = (), title: str = "") -> None:
    meta = PageMeta(skaz_id=key, kind=cast(PageKind, kind), title=title or key, language="en",
                    folders=tuple(folders), sources=tuple(sources))
    blocks = tuple(IndexedBlock(block, i, None, role, "agent", "h", text, True)
                   for i, (block, role, text) in enumerate(lines))
    indexer.put_page(kb.db, ScannedPage(meta, title or key, f"Wiki/{key}.md", f"hash-{key}-{lines}", blocks))


def material(kb: KnowledgeService, key: str, folder: str, title: str) -> None:
    with kb.db.write() as conn:
        conn.execute(
            "INSERT INTO materials(id,folder_id,kind,status,title,rel_dir,source_file,created_at) "
            "VALUES (?,?,'lecture','ready',?,?,?,'2026-12-01')",
            (key, folder, title, f"Materials/{key}", f"Materials/{key}/{title}.md"))


def topic(kb: KnowledgeService, key: str, name: str, *materials: str) -> None:
    with kb.db.write() as conn:
        conn.execute("INSERT INTO explore_areas(id,level,original_name,name) VALUES (?,'custom',?,?)",
                     (key, name, name))
        conn.executemany(
            "INSERT INTO explore_area_materials(material_id,area_id,origin,labelled_at) "
            "VALUES (?,?,'agent','now')",
            [(item, key) for item in materials])


async def read(client: httpx.AsyncClient, **params: str) -> dict[str, Any]:
    reply = await client.get(GRAPH, params={**COMPACT, **params})
    assert reply.status_code == 200
    data: dict[str, Any] = reply.json()
    assert len(data["lines"]) == len(data["edges"])
    assert len(data["sources"]) == len(data["ids"])
    return data


def lines(data: dict[str, Any]) -> dict[tuple[str, str], str]:
    """The letters of each directed pair, joined when a pair has more than one line."""
    found: dict[tuple[str, str], str] = {}
    for (a, b), letter in zip(data["edges"], data["lines"], strict=True):
        pair = (data["ids"][a], data["ids"][b])
        found[pair] = "".join(sorted(found.get(pair, "") + letter))
    return found


def grounds(data: dict[str, Any]) -> dict[str, list[tuple[str, str | None]]]:
    """Page → its materials with their topics, by name."""
    topics = [item["name"] for item in data["topics"]]
    named = [(item["title"], None if item["topic"] is None else topics[item["topic"]])
             for item in data["materials"]]
    return {page: sorted((named[i] for i in own), key=str)
            for page, own in zip(data["ids"], data["sources"], strict=True)}


@pytest.fixture
async def kb(kb_app: Any, kb_client: httpx.AsyncClient) -> KnowledgeService:
    await kb_client.post("/kb/library", json={})
    service: KnowledgeService = kb_app.state.runtime.kb
    return service


async def test_a_line_says_whether_it_is_a_connection_a_text_link_or_an_automatic_list(
    kb: KnowledgeService, kb_client: httpx.AsyncClient,
) -> None:
    folder = kb.create_folder("Group").id
    put(kb, "hub", [folder],
        ("c-in-folders", "connection", "[[overview]]"),
        ("c-related", "connection", "[[near]]"),
        ("c-link-1", "connection", "Both rest on one idea. [[idea]]"),
        ("c-1", "from_source", "As [[plain]] says."),
        ("u-1", "user_note", "See [[mine]]."))
    put(kb, "notes", [folder], ("c-concepts", "connection", "[[hub]], [[plain]]"), kind="note")
    for key in ("near", "idea", "plain", "mine"):
        put(kb, key, [folder])
    put(kb, "overview", [folder], kind="folder")
    data = await read(kb_client)
    assert lines(data) == {
        ("hub", "overview"): "a", ("hub", "near"): "a", ("hub", "idea"): "c", ("hub", "plain"): "t",
        ("hub", "mine"): "t", ("notes", "hub"): "a", ("notes", "plain"): "a",
    }
    full = (await kb_client.get(GRAPH)).json()
    kinds = {(edge["source"], edge["target"]): edge["kind"] for edge in full["edges"]}
    assert set(kinds.values()) == {"link", "connection"}
    assert kinds["hub", "idea"] == "connection" and kinds["hub", "near"] == "link"


@pytest.mark.parametrize("first", ["list", "text"])
async def test_a_link_written_in_the_text_is_not_hidden_by_the_same_link_in_a_list(
    kb: KnowledgeService, kb_client: httpx.AsyncClient, first: str,
) -> None:
    folder = kb.create_folder("Group").id
    listed: Line = ("c-related", "connection", "[[b]], [[c]]")
    text: Line = ("c-9", "explanation", "Compare with [[b]].")
    put(kb, "a", [folder], *((listed, text) if first == "list" else (text, listed)))
    put(kb, "b", [folder])
    put(kb, "c", [folder])
    assert lines(await read(kb_client)) == {("a", "b"): "t", ("a", "c"): "a"}
    # The text link goes away with an edit. The list alone is left, and the line says so.
    put(kb, "a", [folder], listed)
    assert lines(await read(kb_client)) == {("a", "b"): "a", ("a", "c"): "a"}
    put(kb, "a", [folder], listed, ("c-link-7", "connection", "One explains the other. [[b]]"))
    assert "c" in lines(await read(kb_client))["a", "b"]


async def test_links_by_title_and_by_path_keep_their_kind_when_a_page_is_renamed(
    kb: KnowledgeService, kb_client: httpx.AsyncClient,
) -> None:
    folder = kb.create_folder("Group").id
    put(kb, "a", [folder], ("c-related", "connection", "[[Wiki/b|Old]]"), ("c-3", "explanation", "[[Name]]"))
    put(kb, "b", [folder], title="Old")
    assert lines(await read(kb_client)) == {("a", "b"): "a"}
    put(kb, "b", [folder], title="Name")
    assert lines(await read(kb_client)) == {("a", "b"): "t"}


async def test_pages_carry_their_materials_topics_and_folder_names(
    kb: KnowledgeService, kb_client: httpx.AsyncClient,
) -> None:
    first, second = kb.create_folder("Climate").id, kb.create_folder("Cities").id
    for key, folder, title in (("m1", first, "Lecture"), ("m2", first, "Report"), ("m3", second, "Atlas"),
                               ("m4", second, "Unused")):
        material(kb, key, folder, title)
    topic(kb, "t1", "Prices", "m1")
    topic(kb, "t2", "Streets", "m3", "m4")
    put(kb, "one", [first], sources=["m1"])
    put(kb, "both", [first, second], sources=["m2", "m1", "m3"])
    put(kb, "mine", [first])
    put(kb, "lost", [second], sources=["gone", "m3"])
    data = await read(kb_client)
    assert grounds(data) == {
        "both": [("Atlas", "Streets"), ("Lecture", "Prices"), ("Report", None)],
        "lost": [("Atlas", "Streets")], "mine": [], "one": [("Lecture", "Prices")],
    }
    # Only what the pages use is sent.
    assert sorted(item["id"] for item in data["materials"]) == ["m1", "m2", "m3"]
    topics = sorted((item["id"], item["name"]) for item in data["topics"])
    assert topics == [("t1", "Prices"), ("t2", "Streets")]
    names = {item["id"]: item["name"] for item in data["folder_names"]}
    assert names == {first: "Climate", second: "Cities"}


async def test_inside_a_folder_a_page_shows_only_the_materials_of_that_folder(
    kb: KnowledgeService, kb_client: httpx.AsyncClient,
) -> None:
    first, second = kb.create_folder("Climate").id, kb.create_folder("Cities").id
    material(kb, "m1", first, "Lecture")
    material(kb, "m2", second, "Atlas")
    topic(kb, "t2", "Streets", "m2")
    put(kb, "both", [first, second], sources=["m1", "m2"])
    put(kb, "only", [first], sources=["m1"])
    inside = await read(kb_client, folder_id=first)
    assert grounds(inside) == {"both": [("Lecture", None)], "only": [("Lecture", None)]}
    assert [item["id"] for item in inside["materials"]] == ["m1"] and inside["topics"] == []
    other = await read(kb_client, folder_id=second)
    assert grounds(other) == {"both": [("Atlas", "Streets")]}


async def test_new_names_and_topics_reach_the_screen_without_waking_the_paid_search(
    kb: KnowledgeService, kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    """The background search for connections starts when ``signature()`` changes, on the user's model."""
    graph = kb_app.state.runtime.kb_wiki.graph
    folder = kb.create_folder("Climate").id
    material(kb, "m1", folder, "Lecture")
    topic(kb, "t1", "Prices", "m1")
    topic(kb, "t2", "Risk")
    put(kb, "a", [folder], sources=["m1"])

    async def tag() -> str:
        reply = await kb_client.get(GRAPH, params=COMPACT)
        seen = str(reply.headers["etag"])
        again = await kb_client.get(GRAPH, params=COMPACT, headers={"If-None-Match": seen})
        assert again.status_code == 304
        return seen

    tags = [await tag()]
    for change in (
        "UPDATE explore_areas SET name='Carbon prices' WHERE id='t1'",
        "UPDATE explore_area_materials SET area_id='t2' WHERE material_id='m1'",
        "DELETE FROM explore_area_materials WHERE material_id='m1'",
        "UPDATE materials SET title='First lecture' WHERE id='m1'",
    ):
        with kb.db.write() as conn:
            conn.execute(change)
        tags.append(await tag())
    kb.rename_folder(folder, "Climate policy")
    tags.append(await tag())
    assert len(set(tags)) == len(tags)
    assert (await read(kb_client))["folder_names"] == [{"id": folder, "name": "Climate policy"}]
    with kb.db.write() as conn:
        conn.execute("UPDATE explore_areas SET name='Prices again' WHERE id='t1'")
        conn.execute("INSERT INTO explore_area_materials VALUES ('m1','t1','user','now')")
    middle = graph.signature()
    with kb.db.write() as conn:
        conn.execute("UPDATE explore_area_materials SET area_id='t2' WHERE material_id='m1'")
        conn.execute("UPDATE explore_areas SET name='Other' WHERE id='t2'")
    assert graph.signature() == middle


async def test_one_page_and_an_empty_library_have_the_same_columns(
    kb: KnowledgeService, kb_client: httpx.AsyncClient,
) -> None:
    empty = await read(kb_client)
    assert empty["ids"] == [] and empty["lines"] == "" and empty["materials"] == [] and empty["topics"] == []
    folder = kb.create_folder("Group").id
    material(kb, "m1", folder, "Lecture")
    put(kb, "a", [folder], ("c-1", "explanation", "[[b]]"), sources=["m1"])
    put(kb, "b", [folder], ("c-related", "connection", "[[a]]"))
    put(kb, "far", [folder])
    near = await read(kb_client, page_id="a")
    assert lines(near) == {("a", "b"): "t", ("b", "a"): "a"}
    assert grounds(near) == {"a": [("Lecture", None)], "b": []}


async def test_the_old_name_of_a_merged_page_keeps_the_kind_of_its_line(
    kb: KnowledgeService, kb_client: httpx.AsyncClient,
) -> None:
    folder = kb.create_folder("Group").id
    put(kb, "kept", [folder])
    with kb.db.write() as conn:
        conn.execute("INSERT INTO wiki_merged_names(library_id,page_id,name,undo_id) "
                     "SELECT library_id,'kept',?,'undo-1' FROM library_state WHERE id=1", (name_key("Gone"),))
    put(kb, "text", [folder], ("c-1", "explanation", "See [[Gone]]."))
    put(kb, "list", [folder], ("c-related", "connection", "[[Gone]]"))
    put(kb, "both", [folder],
        ("c-related", "connection", "[[Gone]]"), ("c-1", "explanation", "And [[kept]]."))
    put(kb, "idea", [folder], ("c-link-1", "connection", "One principle. [[Gone]]"))
    put(kb, "paper", [folder], ("c-1", "explanation", "From [[Materials/m1/Gone]]."))
    expected = {("text", "kept"): "t", ("list", "kept"): "a", ("both", "kept"): "t", ("idea", "kept"): "c"}
    assert lines(await read(kb_client)) == expected
    assert lines(await read(kb_client, page_id="kept")) == expected
    # A page that takes the old name for itself gets the links, by title also from a material's path.
    put(kb, "new", [folder], title="Gone")
    assert lines(await read(kb_client)) == {
        ("text", "new"): "t", ("list", "new"): "a", ("both", "new"): "a", ("both", "kept"): "t",
        ("idea", "new"): "c", ("paper", "new"): "t",
    }
