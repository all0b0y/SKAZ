"""Lookup migration, index lifecycle and ranking against synthetic local data."""
from __future__ import annotations

import json
import sqlite3
from dataclasses import replace
from pathlib import Path

import pytest

from skaz.knowledge.index import indexer
from skaz.knowledge.index.search import search
from skaz.knowledge.markdown.source import Origin
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.duplicates import Duplicate, content_hash, find_duplicate
from skaz.knowledge.sources.material_search import counts, search_materials
from skaz.knowledge.store.database import KNOWLEDGE_DB_NAME, KnowledgeDatabase
from skaz.knowledge.store.schema import MODULES, lookup
from tests.knowledge.test_index_scale import synthetic_scan

_SHORT = "https://example.org/r"
_TARGET = "https://publisher.example/doi/full/10.1000/Identity"
_DOI = "https://doi.org/10.1000/identity"
_ADDRESS = "https://example.org/paper?a=1"
_CONTENT = b"the stored bytes"


@pytest.mark.parametrize("partial", [False, True])
def test_saved_answer_index_upgrade(tmp_path: Path, partial: bool) -> None:
    path = tmp_path / KNOWLEDGE_DB_NAME
    db = KnowledgeDatabase(path)
    with db.write() as conn:
        conn.execute("UPDATE schema_versions SET version=1 WHERE name='lookup'")
        if not partial:
            conn.execute("DROP INDEX saved_answer_blocks")
    db.close()
    reopened = KnowledgeDatabase(path)
    try:
        with reopened.read() as conn:
            assert conn.execute("SELECT 1 FROM sqlite_master WHERE name='saved_answer_blocks'").fetchone()
        assert reopened.schema_versions()["lookup"] == lookup.VERSION
    finally:
        reopened.close()


def _legacy_database(root: Path) -> None:
    """Populate using the schema immediately before the new module, without a file rescan."""
    db = KnowledgeDatabase(root / KNOWLEDGE_DB_NAME, modules=MODULES[:MODULES.index(lookup)])
    try:
        with db.write() as conn:
            conn.execute("INSERT INTO folders VALUES ('fld', 'Inbox', 'Materials/Inbox', 1, 'now')")
            origins = [
                ("doi", "Article", {"type": "url", "url": _SHORT, "final_url": _TARGET}),
                ("url", "Отчёт", {"type": "url", "url": _ADDRESS}),
                ("file", "File", {"type": "file", "sha256": content_hash(_CONTENT)}),
            ]
            for key, title, origin in origins:
                conn.execute(
                    "INSERT INTO materials(id,folder_id,kind,status,title,rel_dir,"
                    "source_file,origin,created_at) "
                    "VALUES (?, 'fld', 'pdf', 'ready', ?, ?, ?, ?, 'now')",
                    (key, title, key, key + ".md", json.dumps(origin)),
                )
            conn.execute(
                "INSERT INTO pages(id,kind,title,rel_path,language,file_sha256,indexed_at) "
                "VALUES ('pg', 'concept', 'Объём', 'path.md', 'ru', 'hash', 'now')"
            )
            conn.execute("INSERT INTO aliases VALUES ('pg', 'Volume', 'volume')")
    finally:
        db.close()


def test_upgrade_backfills_old_profile_once_including_redirect_and_priority(tmp_path: Path) -> None:
    _legacy_database(tmp_path)
    for _ in range(2):  # opening a migrated database must not append more aliases
        kb = KnowledgeService(tmp_path, documents_dir=tmp_path / "docs")
        try:
            assert kb.db.schema_versions()["lookup"] == lookup.VERSION
            assert kb.search("объем").pages[0].id == "pg"
            assert kb.search("olum").pages[0].matched_alias == "Volume"
            assert search_materials(kb.db, "отчет", limit=1)[0][0].id == "url"
            assert find_duplicate(kb, urls=[_ADDRESS, _DOI], content=_CONTENT) == (
                Duplicate("doi", "Article", "doi")
            )
            assert find_duplicate(kb, urls=[_SHORT + "/#skip"]) == Duplicate("doi", "Article", "url")
            assert find_duplicate(kb, urls=[_ADDRESS + "#skip"], content=_CONTENT) == (
                Duplicate("url", "Отчёт", "url")
            )
            assert find_duplicate(kb, urls=[_ADDRESS + "2"]) is None
            assert find_duplicate(kb, digest=content_hash(_CONTENT)) == Duplicate("file", "File", "content")
            with kb.db.read() as conn:
                assert conn.execute("SELECT count(*) FROM search_labels").fetchone()[0] == 5
                assert conn.execute("SELECT count(*) FROM material_keys").fetchone()[0] == 4
        finally:
            kb.close()


def test_interrupted_backfill_rolls_back_and_can_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _legacy_database(tmp_path)
    path = tmp_path / KNOWLEDGE_DB_NAME
    original = lookup.backfill

    def interrupt(conn: sqlite3.Connection) -> None:
        original(conn)
        raise RuntimeError("simulated interruption")

    with monkeypatch.context() as patch:
        patch.setattr(lookup, "backfill", interrupt)
        with pytest.raises(RuntimeError, match="simulated interruption"):
            KnowledgeDatabase(path)
    conn = sqlite3.connect(path)
    try:
        assert not conn.execute("SELECT 1 FROM schema_versions WHERE name='lookup'").fetchone()
        assert not conn.execute("SELECT 1 FROM sqlite_master WHERE name='search_labels'").fetchone()
        assert conn.execute("SELECT count(*) FROM materials").fetchone()[0] == 3
    finally:
        conn.close()
    db = KnowledgeDatabase(path)
    try:
        assert search(db, "volume").pages[0].id == "pg"
    finally:
        db.close()


def test_reindex_and_cascades_drop_obsolete_keys_and_fts_terms(service: KnowledgeService) -> None:
    scan = synthetic_scan(1, 1, 1, blocks=1)
    material, = scan.materials
    material.files.manifest.origin = Origin.model_validate(
        {"type": "url", "url": _ADDRESS, "sha256": content_hash(_CONTENT)}
    )
    page, = scan.pages
    scan.pages[0] = replace(page, meta=replace(page.meta, aliases=("Obsolete",)))
    indexer.replace_index(service.db, scan)
    assert service.search("obsolete").pages
    assert find_duplicate(service, urls=[_ADDRESS]) is not None
    indexer.put_page(service.db, replace(page, title="Modern", meta=replace(page.meta, aliases=("New",))))
    material.files.manifest.origin = Origin.model_validate(
        {"type": "url", "url": _SHORT, "final_url": _TARGET}
    )
    indexer.put_material(service.db, replace(material, files=replace(material.files, title="Today")))
    assert not service.search("obsolete").pages
    assert service.search("modern").pages[0].id == "pg-0"
    assert not search_materials(service.db, "lecture", limit=5)[0]
    assert search_materials(service.db, "today", limit=5)[0][0].id == "mat-0"
    assert find_duplicate(service, urls=[_ADDRESS], digest=content_hash(_CONTENT)) is None
    assert find_duplicate(service, urls=[_DOI]) == Duplicate("mat-0", "Today", "doi")
    with service.db.write() as conn:
        conn.execute("DELETE FROM pages WHERE id='pg-0'")
    indexer.delete_folder(service.db, "fld-inbox")
    assert find_duplicate(service, urls=[_DOI, _SHORT]) is None
    with service.db.write() as conn:
        assert not conn.execute("SELECT 1 FROM search_labels").fetchone()
        assert not conn.execute("SELECT 1 FROM material_keys").fetchone()
        # A SELECT without MATCH on external-content FTS only tests the content table.
        conn.execute("INSERT INTO label_fts(label_fts,rank) VALUES('integrity-check',1)")


def test_exact_title_then_alias_then_prefix_then_substring_before_limit(service: KnowledgeService) -> None:
    scan = synthetic_scan(3, 1, 4, blocks=0)
    titles = ["A объём", "Объём работы", "Volume", "Объём"]
    for i, page in enumerate(scan.pages):
        aliases = ("объём", "объём данных") if i == 2 else ()
        scan.pages[i] = replace(page, title=titles[i], meta=replace(page.meta, aliases=aliases))
    for i, title in enumerate(("Объём", "Объём работы", "A объём")):
        item = scan.materials[i]
        scan.materials[i] = replace(item, files=replace(item.files, title=title))
    indexer.replace_index(service.db, scan)
    hits = service.search("ОБЪЕМ").pages
    assert [hit.id for hit in hits] == ["pg-3", "pg-2", "pg-1", "pg-0"]
    assert hits[1].matched_alias == "объём"
    assert search(service.db, "объём", limit=1, excluded=["pg-3"]).pages == hits[1:2]
    materials, ids = search_materials(service.db, "объем", limit=2)
    assert [hit.id for hit in materials] == ["mat-0", "mat-1"]
    assert "".join(part.text for part in materials[0].snippet if part.match) == "Объём"
    totals = counts(service.db, "объем", material_titles=ids)
    assert (totals.materials, totals.wiki) == (3, 4)


@pytest.mark.parametrize("literal", ["query*abc", "query?abc", "query[x]abc", "query_abc", "C++", "Σx"])
def test_alias_substrings_are_literal_even_for_glob_syntax(service: KnowledgeService, literal: str) -> None:
    scan = synthetic_scan(1, 1, 2, blocks=0)
    for i, alias in enumerate((f"Prefix {literal} suffix", "Prefix queryxabc suffix")):
        page = scan.pages[i]
        scan.pages[i] = replace(page, meta=replace(page.meta, aliases=(alias,)))
    indexer.replace_index(service.db, scan)
    result = service.search(literal)
    assert not result.degraded and [hit.id for hit in result.pages] == ["pg-0"]
    assert counts(service.db, literal, material_titles=set()).wiki == 1


@pytest.mark.parametrize("origin", ["null", "[]", "{bad"])
def test_unreadable_old_origin_does_not_block_migration(tmp_path: Path, origin: str) -> None:
    _legacy_database(tmp_path)
    path = tmp_path / KNOWLEDGE_DB_NAME
    conn = sqlite3.connect(path)
    try:
        conn.execute("UPDATE materials SET origin=? WHERE id='file'", (origin,))
        conn.commit()
    finally:
        conn.close()
    kb = KnowledgeService(tmp_path, documents_dir=tmp_path / "docs")
    try:
        assert search_materials(kb.db, "File", limit=1)[0][0].id == "file"
        assert find_duplicate(kb, digest=content_hash(_CONTENT)) is None
    finally:
        kb.close()
