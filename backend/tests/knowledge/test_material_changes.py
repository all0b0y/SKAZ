"""Failure boundaries in a disposable SKAZ library, exercised through SQLite and real files."""

from __future__ import annotations

import shutil
import sqlite3
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest

from skaz.knowledge.agents.freshness import source_metadata
from skaz.knowledge.api.paper_materials import _catalog
from skaz.knowledge.errors import LibraryUnavailable, NameTaken
from skaz.knowledge.freshness.dates import _text_years
from skaz.knowledge.freshness.intake import backfill_local
from skaz.knowledge.freshness.store import FreshnessStore
from skaz.knowledge.index import indexer
from skaz.knowledge.library.changes import FileChange
from skaz.knowledge.library.fsio import rename_exclusive
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.service import SourceService
from skaz.knowledge.wiki import delete, move
from skaz.knowledge.wiki.graph import GraphIndex
from skaz.knowledge.wiki.pages_io import forget_material

from .test_paper_materials import CATALOG, _add
from .test_wiki_edits import lecture_and_textbook, page_file
from .wiki_support import ENTROPY_TITLE


def _rows(kb: KnowledgeService, sql: str, *params: str) -> list[tuple[Any, ...]]:
    with kb.db.read() as conn:
        return [tuple(row) for row in conn.execute(sql, params)]


def _snapshot(folder: Path) -> dict[Path, bytes]:
    return {path.relative_to(folder): path.read_bytes() for path in folder.rglob("*") if path.is_file()}


def _verify(kb: KnowledgeService, mid: str) -> None:
    record = kb.material_repo.get(mid)
    assert record and record.title == "Deep ocean"
    assert kb.require().read_material(mid, hint=record.rel_dir).title == record.title
    assert _rows(kb, "SELECT COUNT(*) FROM fragments_fts WHERE material_id=?", mid) == [(1,)]
    assert _rows(kb, "SELECT * FROM material_changes") == []


def test_colliding_markdown_file_prevents_move_without_interrupting_recovery(ready: KnowledgeService) -> None:
    mid = SourceService(ready).add_text("Deep ocean", INBOX_ID, title="Deep ocean").material_id
    directory = ready.require().locate_material(mid)
    (directory / "Another.md").write_text("Personal note")
    before = _snapshot(directory)
    with pytest.raises(NameTaken):
        move.move_material(ready, mid, title="Another", folder_id=None)
    assert _snapshot(directory) == before
    _verify(ready, mid)
    ready.rescan()
    _verify(ready, mid)


@pytest.mark.parametrize("operation", ["delete", "move"])
@pytest.mark.parametrize("after", [False, True])
def test_index_error_keeps_original(
    ready: KnowledgeService, operation: str, after: bool,
) -> None:
    kb = ready
    mid = SourceService(kb).add_text("Deep ocean", INBOX_ID, title="Deep ocean").material_id
    directory = kb.require().locate_material(mid)
    original = _snapshot(directory)
    func = forget_material if operation == "delete" else indexer.put_material

    def fail(*args: Any, **kwargs: Any) -> None:
        if after:
            func(*args, **kwargs)
        raise sqlite3.OperationalError("simulated storage failure")

    module = delete if operation == "delete" else indexer
    with patch.object(module, func.__name__, side_effect=fail), pytest.raises(LibraryUnavailable):
        if operation == "delete":
            delete.execute_delete(kb, delete.plan_delete(kb, GraphIndex(kb.db), mid))
        else:
            move.move_material(kb, mid, title="Other material", folder_id=None)
    assert _snapshot(directory) == original and not (directory.parent / "Other material").exists()
    _verify(kb, mid)
    kb.rescan()
    _verify(kb, mid)


@pytest.mark.parametrize("committed", [False, True])
def test_startup_recovers_unfinished_deletion(ready: KnowledgeService, committed: bool) -> None:
    kb = ready
    mid = SourceService(kb).add_text("Deep ocean", INBOX_ID, title="Deep ocean").material_id
    library = kb.require()
    directory = library.locate_material(mid)
    change = FileChange(library, kb.db)
    backup = change.remove(directory)
    change.prepare()
    rename_exclusive(directory, backup)
    if committed:
        with change.transaction():
            forget_material(kb.db, mid, library_id=library.library_id)
    assert backup.exists()
    assert kb.open_connected()
    kb.rescan()
    assert not change.area.exists() and not _rows(kb, "SELECT * FROM material_changes")
    if committed:
        assert not directory.exists() and kb.material_repo.get(mid) is None
        assert not _rows(kb, "SELECT * FROM fragments_fts WHERE material_id=?", mid)
    else:
        _verify(kb, mid)


def test_startup_recovers_rename_after_manifest_write(ready: KnowledgeService) -> None:
    kb = ready
    mid = SourceService(kb).add_text("Deep ocean", INBOX_ID, title="Deep ocean").material_id
    library = kb.require()
    directory = library.locate_material(mid)
    original = _snapshot(directory)
    change = FileChange(library, kb.db)
    moved = library.move_material(mid, title="Rename", before=change.before_move)
    assert not directory.exists() and moved.source_path.exists()
    kb.rescan()
    assert _snapshot(directory) == original and not moved.directory.exists()
    _verify(kb, mid)


async def test_delete_rollback_after_reindex(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    case = await lecture_and_textbook(kb_app, kb_client)
    kb = case.kb
    plan = delete.plan_delete(kb, GraphIndex(kb.db), case.lecture)
    original = {p.path: p.original for p in plan.pages}
    assert plan.pages_changed and plan.pages_removed
    failure = sqlite3.OperationalError("disk full")
    with patch.object(delete, "reindex", side_effect=failure), pytest.raises(LibraryUnavailable):
        delete.execute_delete(kb, plan)
    assert all(path.read_bytes() == data for path, data in original.items())
    assert all(kb.page_repo.get(page.ref.id) for page in plan.pages)
    assert kb.require().locate_material(case.lecture).exists() and kb.material_repo.get(case.lecture)
    assert not _rows(kb, "SELECT * FROM material_changes")
    assert not _rows(kb, "SELECT * FROM citation_removals WHERE material_id=?", case.lecture)


async def test_recover_each_delete_write_boundary(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """Interrupt every individual backup, removal and page replacement before and after publication."""
    from skaz.knowledge.library import changes

    case = await lecture_and_textbook(kb_app, kb_client)
    kb = case.kb
    library = kb.require()
    plan = delete.plan_delete(kb, GraphIndex(kb.db), case.lecture)
    originals = {p.path: p.original for p in plan.pages}
    folder = library.locate_material(case.lecture)
    material = _snapshot(folder)
    rewrites = sum(p.text is not None for p in plan.pages)
    moves = len(plan.pages) - rewrites + 1
    assert moves > 1 and rewrites > 0
    for owner, name, count in [
        (changes, "write_atomic", rewrites), (delete, "rename_exclusive", moves),
        (library, "rewrite_page", rewrites),
    ]:
        original = getattr(owner, name)
        for after in [False, True]:
            for step in range(count):
                interrupt = step

                def fail(*args: Any, call: Any = original, published: bool = after, **kwargs: Any) -> Any:
                    nonlocal interrupt
                    interrupt -= 1
                    if interrupt != -1:
                        return call(*args, **kwargs)
                    if published:
                        call(*args, **kwargs)
                    raise OSError("interrupted delete")

                with patch.object(owner, name, side_effect=fail), pytest.raises(OSError, match="interrupted"):
                    delete.execute_delete(kb, plan)
                assert _snapshot(folder) == material
                assert all(path.read_bytes() == data for path, data in originals.items())
                assert kb.material_repo.get(case.lecture)
                assert not _rows(kb, "SELECT * FROM material_changes")
    kb.rescan()
    assert kb.material_repo.get(case.lecture)
    assert all(kb.page_repo.get(p.ref.id) for p in plan.pages)


async def test_shared_source_preview_and_user_notes(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    case = await lecture_and_textbook(kb_app, kb_client)
    pid = case.concept_id(ENTROPY_TITLE)
    original = page_file(case.kb, pid)
    ids = [case.lecture, case.textbook]
    preview = CATALOG + "/delete-preview"
    confirm = CATALOG + "/delete-confirm"
    single = (await kb_client.post(preview, json={"ids": ids[:1]})).raise_for_status().json()
    assert pid in {p["id"] for p in single["pages_changed"]}
    both = (await kb_client.post(preview, json={"ids": ids})).raise_for_status().json()
    assert pid in {p["id"] for p in both["pages_removed"]}
    body = {"ids": ids, "revision": both["revision"]}
    assert (await kb_client.post(confirm, json={**body, "ids": ids[:1]})).status_code == 409
    text = "Проверить на семинаре."
    (await kb_client.post(f"/kb/wiki/pages/{pid}/blocks", json={"text": text})).raise_for_status()
    assert (await kb_client.post(confirm, json=body)).status_code == 409
    assert all(case.kb.material_repo.get(mid) for mid in ids)
    revised = (await kb_client.post(preview, json={"ids": ids})).raise_for_status().json()
    assert revised["user_notes_kept"] >= 1 and pid in {p["id"] for p in revised["pages_changed"]}
    body["revision"] = revised["revision"]
    assert (await kb_client.post(confirm, json=body)).raise_for_status().json() == revised
    assert text in original.read_text()
    assert (await kb_client.post(confirm, json=body)).status_code == 409
    case.kb.rescan()
    assert not any(case.kb.material_repo.get(mid) for mid in ids)
    assert text in original.read_text()


async def test_late_wiki_file_relinks_without_losing_edits(
    kb_app: Any, kb_client: httpx.AsyncClient, tmp_path: Path,
) -> None:
    case = await lecture_and_textbook(kb_app, kb_client)
    pid = case.concept_id(ENTROPY_TITLE)
    path = page_file(case.kb, pid)
    away = tmp_path / "page"
    path.rename(away)
    response = (await kb_client.patch(f"{CATALOG}/{case.lecture}", json={"title": "Лекция 9"}))
    assert response.raise_for_status().json()["warnings"]
    assert _rows(case.kb, "SELECT 1 FROM material_relinks WHERE page_id=?", pid)
    away.write_text(away.read_text() + "\nЗаметка перед синхронизацией.\n")
    away.rename(path)
    (await kb_client.get(f"/kb/wiki/pages/{pid}")).raise_for_status()
    content = path.read_text()
    assert "Заметка перед синхронизацией." in content
    assert "Materials/Физика/Лекция 9/Лекция 9" in content and "Materials/Физика/Лекция 8/" not in content
    assert not _rows(case.kb, "SELECT 1 FROM material_relinks WHERE page_id=?", pid)


async def test_confirm_only_eligible_items_and_reject_stale_editors(
    kb_client: httpx.AsyncClient, kb_app: Any, tmp_path: Path,
) -> None:
    kb = kb_app.state.runtime.kb
    kb.connect(None)
    mid = await _add(kb_client, "Library")
    folder = kb.create_folder("Notes")
    folder_path = "/kb/folders/" + folder.id
    assert (await kb_client.patch(folder_path, params={"expected_name": "Old"},
                                  json={"name": "Renamed"})).status_code == 409
    assert (await kb_client.delete(folder_path, params={"expected_name": "Old"})).status_code == 409
    path = CATALOG + "/" + mid
    edit = await kb_client.patch(path, json={"title": "Replaced", "expected_title": "Old"})
    assert edit.status_code == 409
    assert (await kb_client.patch(path, json={
        "folder_id": folder.id, "expected_folder_id": "stale",
    })).status_code == 409
    body = {"ids": [mid, "mat-missing"]}
    preview = (await kb_client.post(CATALOG + "/delete-preview", json=body)).raise_for_status().json()
    assert preview["items"][0]["title"] == "Library" and preview["items"][1]["error"]
    mark = {"anchor": {"fragment_id": "seg-1", "start": 0, "end": 7, "quote": "Library", "page": None},
            "style": "highlight", "color": "blue"}
    (await kb_client.post(f"/kb/materials/{mid}/annotations", json=mark)).raise_for_status()
    stale = await kb_client.post(CATALOG + "/delete-confirm", json={**body, "revision": preview["revision"]})
    assert stale.status_code == 409
    preview = (await kb_client.post(CATALOG + "/delete-preview", json=body)).raise_for_status().json()
    assert preview["reader_marks_removed"] == 1
    original = kb.require().locate_material(mid)
    backup = tmp_path / "backup"
    shutil.copytree(original, backup)
    (await kb_client.put(f"/kb/materials/{mid}/publication", json={"year": 2017})).raise_for_status()
    (await kb_client.put(path + "/progress", json={"percent": 74, "position": 31})).raise_for_status()
    assert (await kb_client.get(path + "/refs")).json() == {"items": [], "more": False}
    (await kb_client.post(CATALOG + "/delete-confirm", json={
        **body, "revision": preview["revision"],
    })).raise_for_status()
    assert (await kb_client.get(path + "/refs")).status_code == 404
    assert not original.exists()
    shutil.copytree(backup, original)
    kb.rescan()
    restored, = (await kb_client.get(CATALOG, params={"id": mid})).json()["items"]
    assert restored["year"] is None and restored["read"] is None and restored["position"] is None


@pytest.mark.parametrize("example", [
    "Заказано 1999 единиц по 2020 рублей.", "Рейс 1986, ГВ-1945, номер 2025.",
    "Поселение основано в 1923, исследования проводились в 1999–2010.",
    "Опубликовано 31.02.2021.", "Publication: 1000-1500", "On 2020-01-01 the shop opened.",
    "Выпущено 2007 экземпляров.", "Published 2001 copies.", "Выпущено 2300 ₽.",
    "These results appeared in 2019 records.", "Search results appeared in 2019.",
    "Результаты исследования появились в 2019 отчётах.", "Our findings appeared in 2001.50 seconds.",
])
def test_no_invented_date(example: str) -> None:
    assert _text_years([example]).year is None


def test_release_of_findings_is_an_estimate_and_never_overrides_publication() -> None:
    for example in ("Our findings first appeared in 2020.", "Результаты исследования вышли в 2020 году."):
        date = _text_years([example])
        assert date.guess and date.year == 2020 and date.year_end is None
        assert _text_years([example, "Published on 2022-01-06."]).year == 2022


def test_date_checkpointing_move_and_metadata(ready: KnowledgeService) -> None:
    kb = ready
    source = SourceService(kb)
    first = source.add_text("Исследования 2001–2018. Опубликовано 27.05.2022.", INBOX_ID).material_id
    second = source.add_text("Publication date: 2020–2024.", INBOX_ID).material_id
    third = source.add_text("Сумма 2005 рублей.", INBOX_ID).material_id
    author = source.add_text("Published 2018.", INBOX_ID).material_id
    with kb.db.write() as db:
        db.execute("INSERT INTO publication_local_review SELECT id FROM materials")
        db.execute("DELETE FROM material_publications WHERE material_id=?", (first,))
        db.execute("UPDATE material_publications SET year=2005,origin='text',guess=1 WHERE material_id=?",
                   (third,))
        db.execute("UPDATE material_publications SET year=NULL,origin='user' WHERE material_id=?", (author,))
    backfill_local(kb, stop=lambda: True)
    assert len(_rows(kb, "SELECT * FROM publication_local_review")) == 4
    kb.rescan()
    assert not _rows(kb, "SELECT * FROM publication_local_review")
    facts = source_metadata(kb, [first, second, third, author])
    assert facts[first]["published"] == "2022-05-27"
    assert facts[second]["published"] == "2020" and facts[second]["published_end"] == "2024"
    assert facts[second]["publication_confidence"] == "estimate only"
    assert "published" not in facts[third] and "published" not in facts[author]
    move.move_material(kb, first, title="New edition", folder_id=kb.create_folder("Press").id)
    assert source_metadata(kb, [first])[first]["published"] == "2022-05-27"
    item, = _catalog(kb, 10, "all", "date", None, None, "", first, None, None).items
    assert (item.year, item.month, item.day, item.publication_source) == (2022, 5, 27, "text")
    # An external edit changes the file stamp. The rescan alone updates the catalogue.
    path = kb.require().read_material(first).source_path
    path.write_text(path.read_text().replace("27.05.2022", "27.05.2023"))
    kb.rescan()
    publication = FreshnessStore(kb.db).get_publication(first)
    assert publication and publication.year == 2023



def test_catalogue_filters_issues_before_cursor(ready: KnowledgeService) -> None:
    kb = ready
    mids = [SourceService(kb).add_text(title, INBOX_ID).material_id for title in (
        "Архив", "аист", "ветер", "ёль", "Берег", "Ельник", "Тест",
    )]
    with kb.db.write() as db:
        for mid, state in zip(mids[:4], ("interrupted", "failed", "paused", "running"), strict=True):
            db.execute("INSERT INTO jobs VALUES (?,'ingest',?,?,'reading',NULL,'now','now')",
                       ("job-" + mid, mid, state))
        db.execute("""UPDATE materials SET origin=json_set(origin,'$.ocr_issues',json('{"1":"blank"}'))
                      WHERE id=?""", (mids[4],))
        db.execute("""UPDATE materials SET origin=json_set(origin,'$.ocr_issues',json('{"2":"timeout"}'))
                      WHERE id=?""", (mids[5],))
        db.execute("UPDATE materials SET status='failed' WHERE id=?", (mids[6],))
    catalog = _catalog(kb, 20, "all", "title", None, INBOX_ID, "", None, None, None)
    assert [row.id for row in catalog.items] == [mids[i] for i in (1, 0, 4, 2, 3, 5, 6)]
    assert catalog.counts == dict.fromkeys(
        ("ready", "ingest_failed", "paused", "interrupted", "processing", "ocr", "failed"), 1,
    )
    assert catalog.items[2].ocr_issues is None and catalog.items[5].ocr_issues == {"2": "timeout"}
    for issue in ("paused", "ingest_failed", "interrupted", "processing", "failed", "ocr"):
        page = _catalog(kb, 1, "all", "title", issue, INBOX_ID, "", None, None, None)
        assert page.counts == catalog.counts and page.total == 1 and not page.more
        record, = page.items
        if issue in ("paused", "interrupted", "ingest_failed", "processing"):
            assert record.job_id == "job-" + record.id
        assert (record.issue or record.status) == issue
    folder = kb.create_folder("Жёлтые листья")
    assert kb.folder_repo.catalog(4, after=None, user_only=True, query="ЖЕЛТЫЕ")[0].id == folder.id


@pytest.mark.parametrize(("suffix", "title", "expect_fallback"), [
    ("pptx", "SKAZ-186279c249ee4b4b9ba2e3b26d58a9eb", True),
    ("KEY", "SKAZ-186279c249ee4b4b9ba2e3b26d58a9eb.key", True),
    ("pptx", "SKAZ-042. Quarterly overview", False),
    ("pdf", "SKAZ-186279c249ee4b4b9ba2e3b26d58a9eb", False),
])
def test_pdf_export_temp_name_is_not_a_deck_title(suffix: str, title: str, expect_fallback: bool) -> None:
    from skaz.knowledge.markdown.source import Origin
    from skaz.knowledge.sources.intake import Original, prepare_pdf

    from .pdf_fixtures import line, make_pdf

    pdf = make_pdf([line("Presentation with metadata", 700)], title=title)
    prepared = prepare_pdf(pdf, origin=Origin(type="file", file_name=f"Clover.{suffix}"),
                           fallback="Clover", original=Original("original.pdf", data=pdf))
    effective = "Clover" if expect_fallback else title
    assert (prepared.title or prepared.fallback_title) == effective
    assert prepared.original and prepared.original.data
    assert f"<title>{effective}</title>".encode() in prepared.original.data


@pytest.mark.parametrize("pages", [2, 99, 100, 101])
def test_slide_type_is_independent_of_rendered_document_length(ready: KnowledgeService, pages: int) -> None:
    # Exercise the card importer after presentation export. No external office application.
    from skaz.knowledge.markdown.source import Origin
    from skaz.knowledge.sources.intake import Original, prepare_pdf

    from .pdf_fixtures import line, make_pdf

    pdf = make_pdf([line(f"Slide contents for page number {n}", 700) for n in range(1, pages + 1)])
    prepared = prepare_pdf(pdf, origin=Origin(type="file", file_name="Lesson.pptx"),
                           fallback="Lesson", original=Original("original.pdf", data=pdf))
    assert prepared.kind == "pdf"
    assert prepared.origin.model_extra and prepared.origin.model_extra["source_format"] == "slides"
    kb = ready
    kb.create_material(INBOX_ID, "Lesson", prepared.kind, prepared.fragments, origin=prepared.origin)
    slide, = _catalog(kb, 10, "slides", "title", None, INBOX_ID, "", None, None, None).items
    assert slide.pages == pages and slide.source_format == "slides" and slide.display_format == "document"
    assert not _catalog(kb, 10, "pdf", "title", None, INBOX_ID, "", None, None, None).items
    assert not _catalog(kb, 10, "book", "title", None, INBOX_ID, "", None, None, None).items
    if pages > 100:
        book = prepare_pdf(pdf, origin=Origin(type="file", file_name="Book.pdf"),
                           fallback="Book", original=Original("original.pdf", data=pdf))
        assert book.kind == "book"
        kb.create_material(INBOX_ID, "Book", book.kind, book.fragments, origin=book.origin)
        item, = _catalog(kb, 10, "book", "title", None, INBOX_ID, "", None, None, None).items
        assert item.pages == pages and item.source_format == "pdf" and item.size == len(pdf)


@pytest.mark.parametrize("after", [False, True])
def test_manifest_write_error_restores_source_and_metadata(ready: KnowledgeService, after: bool) -> None:
    from skaz.knowledge.library.fsio import write_atomic

    mid = SourceService(ready).add_text("Deep ocean", INBOX_ID, title="Deep ocean").material_id
    original = ready.require().locate_material(mid)
    before = _snapshot(original)

    def fail(path: Path, data: bytes) -> None:
        if after:
            write_atomic(path, data)
        raise OSError("Interrupted manifest write")

    with patch("skaz.knowledge.library.library.write_atomic", side_effect=fail), pytest.raises(OSError):
        move.move_material(ready, mid, title="Other folder", folder_id=None)
    assert before == _snapshot(original)
    _verify(ready, mid)
    ready.rescan()
    _verify(ready, mid)


def test_committed_delete_defers_cleanup_without_reporting_failure(ready: KnowledgeService) -> None:
    mid = SourceService(ready).add_text("Deep ocean", INBOX_ID, title="Deep ocean").material_id
    plan = delete.plan_delete(ready, GraphIndex(ready.db), mid)
    with patch("skaz.knowledge.library.changes.shutil.rmtree", side_effect=OSError("deferred")):
        delete.execute_delete(ready, plan)
    assert _rows(ready, "SELECT committed FROM material_changes") == [(1,)]
    assert ready.material_repo.get(mid) is None
    ready.rescan()
    assert not _rows(ready, "SELECT * FROM material_changes") and ready.material_repo.get(mid) is None


def test_folder_changes_rollback_on_index_failure(ready: KnowledgeService) -> None:
    folder = ready.create_folder("Review")
    old = ready.require().root / folder.rel_path
    with (
        patch.object(indexer, "put_folder", side_effect=sqlite3.OperationalError("full")),
        pytest.raises(LibraryUnavailable),
    ):
        ready.rename_folder(folder.id, "Changed")
    assert old.exists() and ready.folder_repo.get(folder.id) == folder
    with (
        patch.object(indexer, "delete_folder", side_effect=sqlite3.OperationalError("full")),
        pytest.raises(LibraryUnavailable),
    ):
        ready.delete_folder(folder.id)
    assert old.exists() and ready.folder_repo.get(folder.id) == folder
    assert not _rows(ready, "SELECT * FROM material_changes")


async def test_indexed_page_parse_failure_preserves_its_history(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    case = await lecture_and_textbook(kb_app, kb_client)
    pid = case.concept_id(ENTROPY_TITLE)
    kb = case.kb
    path = page_file(kb, pid)
    intact = path.read_bytes()
    versions = "SELECT version, sha FROM wiki_history WHERE page_id=? ORDER BY version"
    before = _rows(kb, versions, pid)
    assert before
    path.write_bytes(b"\xff\xfePartial sync")
    foreign = path.with_name("My unrelated file.md")
    foreign.write_text("Notes unrelated to SKAZ")
    kb.rescan()
    assert kb.require().relative(path) in kb.unreadable
    assert kb.require().relative(foreign) not in kb.unreadable
    assert kb.page_repo.get(pid) and _rows(kb, versions, pid) == before
    assert path.read_bytes() == b"\xff\xfePartial sync" and foreign.read_text() == "Notes unrelated to SKAZ"
    path.write_bytes(intact)
    kb.rescan()
    assert not kb.unreadable and _rows(kb, versions, pid) == before


def test_explicit_period_over_creation_stamp_and_iso_datetime(ready: KnowledgeService) -> None:
    from dataclasses import replace

    from skaz.knowledge.freshness.dates import extract_local_publication

    mid = SourceService(ready).add_text("A publication", INBOX_ID).material_id
    record = ready.material_repo.get(mid)
    assert record
    record = replace(record, origin={"type": "file", "CreationDate": "D:20250104145500Z"})
    declared = extract_local_publication(record, None, ["Date of publication: 2020–2022"])
    assert (declared.year, declared.year_end, declared.guess) == (2020, 2022, True)
    iso = _text_years(["Published 2021-02-24T14:15:19Z"])
    assert iso.date and iso.date.isoformat() == "2021-02-24"
