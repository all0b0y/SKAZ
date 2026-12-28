"""Only the decision made in SKAZ survives the thirty-day recovery window."""
from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.config import AppConfig
from skaz.knowledge.errors import NotFound
from skaz.knowledge.ingest.prompts import CONCEPTS_SCHEMA_TITLE
from skaz.knowledge.markdown.page import parse_page
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.store.database import KnowledgeDatabase
from skaz.knowledge.store.schema import MODULES
from skaz.knowledge.wiki.history import history
from skaz.knowledge.wiki.pages_io import PageChanging

from .ingest_support import ScriptedWiki, add_material, block, cite, concept, concepts
from .test_b20_page_actions import all_files
from .test_wiki_edits import page_file
from .wiki_support import (
    ENTROPY_TITLE,
    ingest_done,
    settle_wiki,
    two_sources,
    wired,
)


def test_open_library_from_before_page_decisions(tmp_path: Path) -> None:
    path = tmp_path / "older.sqlite"
    old = KnowledgeDatabase(path, modules=tuple(m for m in MODULES if m.NAME != "wiki_choices"))
    with old.write() as conn:
        conn.execute("INSERT INTO wiki_checkpoints VALUES ('mat-a','rev','writer')")
    old.close()
    new = KnowledgeDatabase(path)
    try:
        with new.read() as conn:
            assert tuple(conn.execute("SELECT * FROM wiki_checkpoints").fetchone()) == (
                "mat-a", "rev", "writer")
            for table in ("wiki_deleted", "wiki_suppressed"):
                assert not conn.execute(f"SELECT 1 FROM {table}").fetchall()
    finally:
        new.close()


def _answer(name: str, original: str | None = None) -> str:
    return concepts(concept(name, original, [
        block("from_source", "Факт.", cite(1, "мера беспорядка"))], aliases=["Хаос"] if original else []))


@pytest.mark.parametrize("name", ["Энтропия", "ENTROPY", "Хаос", "Энтропия (entropy)"])
async def test_deleted_names_stay_out_until_undo(ready: KnowledgeService, name: str) -> None:
    wiki = ScriptedWiki(concepts=[_answer("Энтропия", "entropy"), _answer(name), _answer(name)], matches=[1])
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Урок")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    [page] = ready.pages(kind="concept")
    service.add_note(page.id, "Мой текст  с пробелами.", after_block_id=None, section=None)
    path = page_file(ready, page.id)
    original = path.read_bytes()
    before = history(ready, page.id)
    deleted = service.delete_page(page.id)
    job = await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    assert not ready.pages(kind="concept")
    assert any(name in line.message and "deleted" in line.message for line in ingest.job(job).journal)
    assert deleted.undo_id
    assert not service.bring_back(deleted.undo_id)
    assert path.read_bytes() == original
    assert history(ready, page.id) == before
    assert not service.deleted_pages()
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    assert [p.id for p in ready.pages(kind="concept")] == [page.id]


async def test_new_source_ends_suppression_and_keeps_the_new_page(ready: KnowledgeService) -> None:
    wiki = ScriptedWiki(concepts=[_answer("Энтропия")] * 3)
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    first, second = [add_material(ready, "Курс", title) for title in ("Лекция", "Статья")]
    await ingest_done(ingest, first)
    await settle_wiki(service, ingest)
    [old] = ready.pages()
    deleted = service.delete_page(old.id)
    await ingest_done(ingest, second)
    await settle_wiki(service, ingest)
    [new] = ready.pages()
    assert new.id != old.id and new.sources == (second,)
    path = page_file(ready, new.id)
    content = path.read_bytes()
    assert deleted.undo_id
    with pytest.raises(PageChanging, match="name"):
        service.bring_back(deleted.undo_id)
    assert path.read_bytes() == content
    path.unlink()
    ready.rescan()
    await ingest_done(ingest, first)
    await settle_wiki(service, ingest)
    assert [p.title for p in ready.pages()] == ["Энтропия"]


@pytest.mark.parametrize("original,aliases,again,same", [
    (None, ["Энтропия"], "Энтропия", False),
    ("entropy", [], "Энтропия", False),
    ("entropy", [], "Энтропия", True),
    ("entropy", [], "Мера хаоса", True),
])
async def test_deleting_a_duplicate_keeps_it_out_while_the_other_page_grows(
    ready: KnowledgeService, original: str | None, aliases: list[str], again: str, same: bool,
) -> None:
    """The page that stays shares a name. Neither its links nor a later edit may end the decision."""
    def answer(name: str, text: str, quote: str, extra: list[str], related: list[str]) -> str:
        return concepts(concept(name, original, [block("from_source", text, cite(1, quote))],
                                aliases=extra, related=related))

    wiki = ScriptedWiki(concepts=[
        answer("Энтропия", "Факт.", "мера беспорядка", [], []),
        answer("Мера хаоса", "Другой факт.", "Энтропия — это", aliases, [] if same else ["Энтропия"]),
        *[answer(again, "Новый факт.", "мера беспорядка", [], [])] * 2,
    ], matches=[0, *[int(same)] * 2])
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    first, second = [add_material(ready, "Курс", title) for title in ("Лекция", "Статья")]
    for mid in (first, second):
        await ingest_done(ingest, mid)
        await settle_wiki(service, ingest)
    pages = {page.title.split(" (")[0]: page.id for page in ready.pages(kind="concept")}
    service.delete_page(pages["Энтропия"])
    if not same:
        service.add_note(pages["Мера хаоса"], "Моя заметка.", after_block_id=None, section=None)
    for _ in range(2):
        job = await ingest_done(ingest, first)
        await settle_wiki(service, ingest)
        [page] = ready.pages(kind="concept")
        assert page.id == pages["Мера хаоса"]
        assert ("Новый факт." in page_file(ready, page.id).read_text()) is same
        assert any("deleted" in line.message for line in ingest.job(job).journal) is not same


async def test_a_page_that_returned_with_its_file_is_no_longer_listed_as_deleted(
    ready: KnowledgeService,
) -> None:
    """An undo in a chat puts the file back without the recovery copy."""
    ingest, service = wired(ready, ScriptedWiki(concepts=[_answer("Энтропия")] * 2, matches=[1]))
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Лекция")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    [page] = ready.pages()
    path = page_file(ready, page.id)
    text = path.read_bytes()
    service.delete_page(page.id)
    assert [row.title for row in service.deleted_pages()] == ["Энтропия"]
    path.write_bytes(text)
    ready.rescan()
    assert not service.deleted_pages()
    job = await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    assert [p.id for p in ready.pages()] == [page.id]
    assert not any("deleted" in line.message for line in ingest.job(job).journal)


async def test_two_deletions_reverse_their_links_after_restart_and_move(
    ready: KnowledgeService, kb_config: AppConfig,
) -> None:
    case = await two_sources(ready, conflict=False)
    ids = [case.concept_id(title) for title in (ENTROPY_TITLE, "Температура")]
    saved = {p.id: page_file(ready, p.id).read_bytes() for p in ready.pages()}
    versions = history(ready, ids[0])
    keys = [case.service.delete_page(pid).undo_id for pid in ids]
    await case.service.close()
    await case.ingest.close()
    root = ready.library_root
    ready.close()
    moved = root.rename(root.with_name("Moved"))
    kb = KnowledgeService(kb_config.data_dir, documents_dir=kb_config.documents_dir,
                          documents_sandbox=kb_config.documents_sandbox)
    try:
        assert kb.connect(str(moved)).state == "ready"
        ingest, service = wired(kb, ScriptedWiki())
        assert {p.undo_id for p in service.deleted_pages()} == set(keys)
        for key in reversed(keys):
            assert key and not service.bring_back(key)
        assert {p.id: page_file(kb, p.id).read_bytes() for p in kb.pages()} == saved
        assert history(kb, ids[0]) == versions
        await service.close()
        await ingest.close()
    finally:
        kb.close()


async def test_bring_back_skips_deleted_material_exclusion_and_changed_link(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    pid = case.concept_id(ENTROPY_TITLE)
    neighbour = case.concept_id("Температура")
    case.service.add_note(neighbour, f"[[{ENTROPY_TITLE}]]", after_block_id=None, section=None)
    case.service.add_note(pid, "То, что записал я.", after_block_id=None, section=None)
    key = case.service.delete_page(pid).undo_id
    case.service.delete_material(case.textbook)
    files = ready.require().read_material(case.lecture)
    (files.directory / ".skaz" / "excluded.json").write_text("[3]")
    case.service.add_note(neighbour, "Новее.", after_block_id=None, section=None)
    link = page_file(ready, neighbour)
    newer = link.read_bytes()
    assert key
    warnings = case.service.bring_back(key)
    assert any("Температура" in line for line in warnings)
    assert link.read_bytes() == newer
    doc = parse_page(page_file(ready, pid).read_text())
    assert doc.meta.sources == (case.lecture,)
    assert [(c.material_id, c.seg) for b in doc.blocks() for c in b.cites] == [(case.lecture, 1)]
    assert any(b.body == "То, что записал я." for b in doc.blocks())


async def test_only_recovery_expires(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    key = case.service.delete_page(case.concept_id("Температура")).undo_id
    with ready.db.write() as conn:
        conn.execute("UPDATE wiki_deleted SET deleted_at=unixepoch()-29*86400")
    assert case.service.deleted_pages()
    with ready.db.write() as conn:
        conn.execute("UPDATE wiki_deleted SET deleted_at=unixepoch()-30*86400")
    assert not case.service.deleted_pages()
    assert key
    with pytest.raises(NotFound):
        case.service.bring_back(key)
    with ready.db.read() as conn:
        assert not conn.execute("SELECT * FROM wiki_deleted").fetchall()
    case.ingest.update_settings(write_notes_automatically=False)
    case.wiki.queues[CONCEPTS_SCHEMA_TITLE].append(_answer("Температура"))
    await ingest_done(case.ingest, case.lecture)
    await settle_wiki(case.service, case.ingest)
    assert [p.title for p in ready.pages(kind="concept")] == [ENTROPY_TITLE]


async def test_failed_delete_or_restore_leaves_the_files_and_decision_together(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = await two_sources(ready, conflict=False)
    pid = case.concept_id(ENTROPY_TITLE)
    before = all_files(case)
    with ready.db.write() as db:
        db.execute("CREATE TRIGGER fail_delete BEFORE DELETE ON pages "
                   "BEGIN SELECT RAISE(ABORT,'write failed'); END")
    import sqlite3

    with pytest.raises(sqlite3.IntegrityError):
        case.service.delete_page(pid)
    assert all_files(case) == before
    assert not case.service.deleted_pages()
    with ready.db.write() as db:
        db.execute("DROP TRIGGER fail_delete")
    key = case.service.delete_page(pid).undo_id
    deleted = all_files(case)
    assert key
    original = ready.require().rewrite_page
    calls = 0

    def fail_second(path: Path, expected: bytes, text: str) -> bool:
        nonlocal calls
        calls += 1
        if calls == 2:
            raise OSError("write failed")
        return original(path, expected, text)

    monkeypatch.setattr(ready.require(), "rewrite_page", fail_second)
    with pytest.raises(OSError):
        case.service.bring_back(key)
    assert all_files(case) == deleted
    assert [p.undo_id for p in case.service.deleted_pages()] == [key]


async def test_delete_and_bring_back_over_http(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    case = await two_sources(runtime.kb, conflict=False, runtime=runtime)
    pid = case.concept_id("Температура")
    base = "/kb/wiki/recently-deleted"
    key = (await kb_client.delete(f"/kb/wiki/pages/{pid}")).json()["undo_id"]
    [row] = (await kb_client.get(base)).json()["pages"]
    assert row["undo_id"] == key and row["title"] == "Температура"
    assert (await kb_client.post(f"{base}/{key}/restore")).json() == {"warnings": []}
    assert (await kb_client.get(f"/kb/wiki/pages/{pid}")).status_code == 200
    assert (await kb_client.post(f"{base}/{key}/restore")).status_code == 404


async def test_restored_history_cannot_return_an_excluded_fragment(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    pid = case.concept_id(ENTROPY_TITLE)
    version = history(ready, pid)[0]["version"]
    key = case.service.delete_page(pid).undo_id
    assert key
    files = ready.require().read_material(case.lecture)
    (files.directory / ".skaz" / "excluded.json").write_text("[3]")
    assert case.service.bring_back(key)
    path = page_file(ready, pid)
    current = path.read_bytes()
    with pytest.raises(PageChanging, match="excluded"):
        case.service.restore_page(pid, version)
    assert path.read_bytes() == current


async def test_no_publication_before_the_backup_is_ready(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from skaz.knowledge.library import changes

    case = await two_sources(ready, conflict=False)
    pid = case.concept_id("Температура")
    path = page_file(ready, pid)
    saved = path.read_bytes()
    key = case.service.delete_page(pid).undo_id
    assert key

    def failed_staging(*args: object) -> None:
        # Sync brought an identical file back, even before we could finish staging our own.
        path.write_bytes(saved)
        raise OSError("No space")

    monkeypatch.setattr(changes, "write_atomic", failed_staging)
    with pytest.raises(OSError, match="No space"):
        case.service.bring_back(key)
    assert path.read_bytes() == saved
    assert [row.undo_id for row in case.service.deleted_pages()] == [key]


async def test_a_link_cannot_bring_hidden_evidence_back_to_a_neighbour(ready: KnowledgeService) -> None:
    from skaz.knowledge.markdown.page import Block, Cite, PageDocument, PageMeta

    case = await two_sources(ready, conflict=False)
    pid = case.concept_id("Температура")
    only = Block.create("c-only", "from_source", "[[Температура]]", cites=(Cite(case.lecture, 2),))
    ready.create_page(PageDocument(PageMeta("pg-handout", "analysis", "Handout"), [only]))
    key = case.service.delete_page(pid).undo_id
    assert key
    path = page_file(ready, "pg-handout")
    before = path.read_bytes()
    assert not parse_page(before.decode()).block(only.id)
    files = ready.require().read_material(case.lecture)
    (files.directory / ".skaz" / "excluded.json").write_text("[2]")
    warnings = case.service.bring_back(key)
    assert path.read_bytes() == before
    assert any("Handout" in warning for warning in warnings)


async def test_a_material_renamed_while_deleted_uses_its_new_citation_path(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    pid = case.concept_id("Температура")
    key = case.service.delete_page(pid).undo_id
    assert key
    case.service.move_material(case.lecture, title="Лекция новая", folder_id=None)
    case.service.bring_back(key)
    text = page_file(ready, pid).read_text()
    assert "Лекция новая#^seg-2" in text and "Лекция 8#^seg-" not in text
