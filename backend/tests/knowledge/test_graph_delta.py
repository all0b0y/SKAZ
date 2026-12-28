"""An edited page and the links that can change meaning are the unit of graph maintenance."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from skaz.knowledge.index import indexer
from skaz.knowledge.index.scanner import IndexedBlock, ScannedPage
from skaz.knowledge.markdown.page import PageMeta
from skaz.knowledge.store.database import KnowledgeDatabase
from skaz.knowledge.store.schema import core, graph_delta
from skaz.knowledge.wiki import graph
from skaz.knowledge.wiki.graph import Edge, GraphIndex
from skaz.knowledge.wiki.links import LinkResolver, block_link_targets


@pytest.fixture
def db() -> Iterator[KnowledgeDatabase]:
    database = KnowledgeDatabase(":memory:")
    try:
        yield database
    finally:
        database.close()


def put(db: KnowledgeDatabase, key: str, title: str, *texts: str, path: str | None = None) -> None:
    meta = PageMeta(skaz_id=key, kind="concept", title=title, language="ru")
    blocks = tuple(IndexedBlock(f"c-{i}", i, None, "explanation", "agent", "h", text, True)
                   for i, text in enumerate(texts))
    # Keep the hash constant to catch changes in file path/name and programmatic block replacements.
    indexer.put_page(db, ScannedPage(meta, title, path or f"Wiki/{key}.md", "h", blocks))


def test_rebind_unresolved_links_on_rename_collision_and_removal(db: KnowledgeDatabase) -> None:
    g = GraphIndex(db)
    put(db, "a", "A", "[[яДро#anchor|text]] [[A]]")
    put(db, "z", "Z", "[[Wiki/special]]")
    assert g.edges() == []
    put(db, "b", "Ядро", path="Wiki/special.md")
    assert g.neighbours("b") == ([], ["a", "z"])
    put(db, "c", "ЯДРО")
    assert g.neighbours("b") == ([], ["z"])
    assert g.neighbours("a") == ([], [])
    put(db, "b", "Ядро ОС", path="Wiki/new.md")
    assert g.edges() == [Edge("a", "c", "link", "a", "c-0")]
    with db.write() as conn:
        conn.execute("DELETE FROM pages WHERE id='c'")
    assert g.edges() == []
    # A path can fall back to a unique bare title, then start pointing at an exact path again.
    put(db, "d", "Special")
    assert g.neighbours("z") == (["d"], [])
    put(db, "e", "Different", path="Wiki/special.md")
    assert g.neighbours("z") == (["e"], [])
    with db.write() as conn:
        conn.execute("DELETE FROM pages WHERE id='e'")
    assert g.neighbours("z") == (["d"], [])
    assert g.refresh(force=True)
    assert g.edges() == [Edge("z", "d", "link", "z", "c-0")]


def test_only_edited_blocks_are_parsed_and_only_affected_edges_written(
    db: KnowledgeDatabase, monkeypatch: pytest.MonkeyPatch
) -> None:
    g = GraphIndex(db)
    put(db, "a", "A", "[[B]]")
    put(db, "b", "B", "[[C]]")
    put(db, "c", "C", "[[A]]")
    assert g.refresh()
    parsed: list[str] = []
    original = graph.link_targets

    def parsing(text: str) -> list[str]:
        parsed.append(text)
        return original(text)

    monkeypatch.setattr(graph, "link_targets", parsing)
    with db.write() as c:
        c.execute("CREATE TEMP TRIGGER guard_edge BEFORE DELETE ON edges WHEN old.src_id='c' "
                  "BEGIN SELECT RAISE(ABORT, 'unrelated edge'); END")
    put(db, "b", "Other", "[[A]] [[A]]")
    assert g.neighbours("a") == ([], ["b", "c"])
    assert parsed == ["[[A]] [[A]]"]
    assert not GraphIndex(db).refresh()
    with db.write() as c:
        c.execute("UPDATE blocks SET text='[[C]]' WHERE page_id='b'")
    assert g.neighbours("c") == (["a"], ["b"])
    assert parsed == ["[[A]] [[A]]", "[[C]]"]


def test_incident_order_kinds_duplicate_targets_and_user_removal(db: KnowledgeDatabase) -> None:
    put(db, "b", "B", "[[Wiki/a]] [[B]]", "[[A]]", "[[D]]")
    put(db, "a", "A", "[[B]]")
    put(db, "c", "C", "[[B]]")
    put(db, "d", "D", "[[B]]")
    put(db, "e", "E", "[[A]]")
    with db.write() as c:
        c.execute("UPDATE blocks SET kind='connection' WHERE page_id='c'")
        c.execute("UPDATE blocks SET kind='connection',block_id='c-related' WHERE page_id='d'")
    g = GraphIndex(db)
    assert g.incident("b") == [edge for edge in g.edges() if "b" in (edge.source, edge.target)]
    assert Edge("b", "a", "link", "b", "c-0") in g.incident("b")
    assert len(g.incident("b")) == 5
    assert g.neighbours("b") == (["a", "d", "c"], [])
    assert g.connected("b", "c") and g.connected("c", "b")
    assert not g.connected("b", "d")
    with db.write() as c:
        c.execute("DELETE FROM blocks WHERE page_id='c'")
    assert not g.connected("b", "c")
    assert g.neighbours("b") == (["a", "d"], [])
    indexer.clear_index(db)
    assert g.edges() == []
    with db.read() as c:
        for table in ("graph_refs", "graph_dirty", "graph_names"):
            assert not c.execute(f"SELECT 1 FROM {table}").fetchone()


def test_failed_publish_preserves_queue_and_graph_then_one_thread_retries(db: KnowledgeDatabase) -> None:
    put(db, "a", "A", "[[B]]")
    put(db, "b", "B")
    g = GraphIndex(db)
    assert g.refresh()
    put(db, "a", "A", "no link")
    with db.write() as c:
        c.execute("CREATE TEMP TRIGGER fail_refresh BEFORE DELETE ON graph_dirty "
                  "BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
    with pytest.raises(sqlite3.IntegrityError, match="interrupted"):
        g.refresh()
    with db.write() as c:
        assert [row[0] for row in c.execute("SELECT page_id FROM graph_dirty")] == ["a"]
        assert c.execute("SELECT dst_id FROM edges").fetchone()[0] == "b"
        c.execute("DROP TRIGGER fail_refresh")
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sum(pool.map(lambda _: GraphIndex(db).refresh(), range(10))) == 1
    assert not g.edges()


def test_existing_library_bootstraps_once_and_preserves_pending_edits(tmp_path: Path) -> None:
    path = tmp_path / "index.db"
    old = KnowledgeDatabase(path, modules=[core])
    try:
        with old.write() as c:
            c.executemany("INSERT INTO pages VALUES (?,'concept',?,? ,NULL,'en','hash','now')",
                          [("a", "A", "a.md"), ("b", "B", "b.md")])
            c.execute("INSERT INTO blocks VALUES ('a','c-1',1,NULL,'explanation','agent','h','[[B]]',1)")
            c.execute("INSERT INTO edges VALUES ('page','gone','page','a','link','gone','c-0')")
    finally:
        old.close()
    updated = KnowledgeDatabase(path, modules=[core, graph_delta])
    try:
        assert GraphIndex(updated).edges() == [Edge("a", "b", "link", "a", "c-1")]
        with updated.write() as c:
            c.execute("UPDATE pages SET title='Other' WHERE id='b'")
    finally:
        updated.close()
    reopened = KnowledgeDatabase(path, modules=[core, graph_delta])
    try:
        assert GraphIndex(reopened).edges() == []
        assert not GraphIndex(reopened).refresh()
    finally:
        reopened.close()


def test_page_resolver_agrees_with_full_index_on_collision_and_legacy_paths(db: KnowledgeDatabase) -> None:
    put(db, "a", "Name")
    put(db, "b", "name")
    put(db, "c", "Unique")
    put(db, "d", "Deck", path="Study/Decks/Deck.md")
    with db.write() as c:
        c.execute("UPDATE pages SET kind='deck' WHERE id='d'")
        c.execute("INSERT INTO folders VALUES ('f','F','Materials/F',0,'now')")
        c.execute("INSERT INTO materials(id,folder_id,kind,status,title,rel_dir,source_file,created_at) "
                  "VALUES('m','f','pdf','ready','Title','Materials/F/Title','Title.pdf','now')")
    text = ("[[Name]] [[Wiki/b]] [[s/UNIQUE]] [[Wiki/Decks/Deck]] [[Deck]] [[Materials/f/title/file]] "
            "[[Materials/F/Title#^seg-2]] [[Missing]]")
    narrowed = LinkResolver(db, targets=set(block_link_targets(text))).links(text)
    assert narrowed == LinkResolver(db).links(text)
    assert [item.page_id or item.material_id for item in narrowed] == [None, "b", "c", "d", None, "m", None]
