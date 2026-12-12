"""Concept identity and bounded reads on large libraries."""
from __future__ import annotations

import sqlite3
import threading
from dataclasses import replace

from skaz.knowledge.index import indexer
from skaz.knowledge.ingest.drafts import ConceptDraft
from skaz.knowledge.ingest.matching import ConceptNames, find_candidates
from skaz.knowledge.ingest.writer import WikiWriter
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService
from tests.knowledge.ingest_support import ScriptedWiki, add_material, block, cite, concept, concepts
from tests.knowledge.test_index_scale import synthetic_scan
from tests.knowledge.test_ingest_pipeline import NOTES_OK, run_ingest, service_for


def test_catalog_above_sqlite_limit_preserves_lists_and_order(service: KnowledgeService) -> None:
    scan = synthetic_scan(2, 1, 11, blocks=1)
    for i, page in enumerate(scan.pages):
        scan.pages[i] = replace(page, meta=replace(
            page.meta, aliases=("Z", "A"), sources=("mat-1", "mat-0"), folders=("second", "first"),
        ))
    indexer.replace_index(service.db, scan)
    expected = service.pages(kind="concept")
    requested = ["pg-9", "pg-gone", "pg-2", "pg-7", "pg-1", "pg-2", "pg-0"]
    lookup = {page.id: page for page in expected}
    with service.db.read() as conn:
        old = conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 3)
        try:
            assert service.pages(kind="concept") == expected
            assert service.page_repo.get_many(requested) == [lookup[i] for i in requested if i in lookup]
            assert service.page_repo.get_many([]) == []
        finally:
            conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, old)
    assert len(expected) == 11
    assert all(page.aliases == ("Z", "A") and page.sources == ("mat-1", "mat-0")
               and page.folders == ("second", "first") for page in expected)


def test_index_uses_one_query_per_section_and_the_first_source(ready: KnowledgeService) -> None:
    scan = synthetic_scan(1, 1, 12, blocks=3)
    for i, page in enumerate(scan.pages):
        scan.pages[i] = replace(page, blocks=(
            page.blocks[0],
            replace(page.blocks[1], kind="from_source", text=f"Summary {i} [[citation]]"),
            replace(page.blocks[2], kind="from_source", text="Later statement"),
        ))
    indexer.replace_index(ready.db, scan)
    statements: list[str] = []
    writer = WikiWriter(ready, threading.Lock())
    with ready.db.read() as conn:
        conn.set_trace_callback(statements.append)
        try:
            writer.refresh_index("en")
        finally:
            conn.set_trace_callback(None)
    index = (ready.library_root / "Wiki/index.md").read_text(encoding="utf-8")
    assert index.count(" — Summary ") == 12
    assert "Later statement" not in index and "citation" not in index
    assert len([sql for sql in statements if sql.startswith("SELECT")]) == 4


def test_name_snapshot_prefers_actual_title_to_shared_alias(service: KnowledgeService) -> None:
    scan = synthetic_scan(1, 1, 9, blocks=1)
    for i, page in enumerate(scan.pages):
        scan.pages[i] = replace(page, meta=replace(page.meta, aliases=("Concept 8", "Объём")))
    indexer.replace_index(service.db, scan)
    names = ConceptNames(service)
    hits = find_candidates(service, ConceptDraft("Concept 8", None), names)
    assert len(hits) == 5 and hits[0].page_id == "pg-8"
    assert find_candidates(service, ConceptDraft("объем", None), names)
    assert find_candidates(service, ConceptDraft("Объём памяти", None), names)


async def test_new_homonym_has_distinct_id_and_reimport_keeps_both(ready: KnowledgeService) -> None:
    physics = "Ядро атома состоит из нуклонов."
    systems = "Ядро операционной системы управляет памятью."
    first = add_material(ready, "Физика", "Атом", [FragmentInput(text=physics)], kind="text")
    second = add_material(ready, "ОС", "Процессы", [FragmentInput(text=systems)], kind="text")

    def answer(text: str) -> str:
        return concepts(concept("Ядро", None, [block("from_source", text, cite(1, text))]))

    wiki = ScriptedWiki(concepts=[answer(physics), answer(systems), answer(systems), answer(physics)],
                        matches=[0, 0, 0])
    ingest = service_for(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    await run_ingest(ingest, first)
    await run_ingest(ingest, second)
    pages = ready.pages(kind="concept")
    assert [(page.title, page.sources) for page in pages] == [("Ядро", (first,)), ("Ядро (2)", (second,))]
    assert pages[0].id != pages[1].id
    await run_ingest(ingest, second)
    await run_ingest(ingest, first)
    assert [page.id for page in ready.pages(kind="concept")] == [page.id for page in pages]
    for page, text in zip(pages, (physics, systems), strict=True):
        statements = [b for b in ready.page_repo.blocks(page.id) if b.kind == "from_source"]
        assert len(statements) == 1 and statements[0].text.startswith(text)


async def test_shared_alias_alone_does_not_merge_drafts(ready: KnowledgeService) -> None:
    material = add_material(ready, "Физика", "Лекция")
    first = block("from_source", "Беспорядок системы.", cite(1, "мера беспорядка системы"))
    second = block("from_source", "Энергия частиц.", cite(2, "Температура показывает"))
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[concepts(
        concept("Энтропия", None, [first], aliases=["Состояние"]),
        concept("Температура", None, [second], aliases=["Состояние"]),
    )])
    await run_ingest(service_for(ready, wiki), material)
    assert {p.title for p in ready.pages(kind="concept")} == {"Энтропия", "Температура"}


async def test_explicit_alias_match_keeps_same_page(ready: KnowledgeService) -> None:
    first = add_material(ready, "Физика", "Лекция")
    second = add_material(ready, "Химия", "Учебник")
    definition = block("from_source", "Беспорядок системы.", cite(1, "мера беспорядка системы"))
    wiki = ScriptedWiki(notes=[NOTES_OK] * 2, concepts=[
        concepts(concept("Энтропия", None, [definition], aliases=["Entropy"])),
        concepts(concept("Entropy", None, [definition])),
    ], matches=[1])
    ingest = service_for(ready, wiki)
    await run_ingest(ingest, first)
    page, = ready.pages(kind="concept")
    await run_ingest(ingest, second)
    updated, = ready.pages(kind="concept")
    assert updated.id == page.id and updated.sources == (first, second)


async def test_two_drafts_matched_to_one_id_keep_both_contributions(ready: KnowledgeService) -> None:
    first = add_material(ready, "Физика", "Лекция")
    second = add_material(ready, "Химия", "Учебник")
    definition = block("from_source", "Беспорядок системы.", cite(1, "мера беспорядка системы"))
    example = block("from_source", "Беспорядок газа растёт.", cite(3, "энтропия газа тоже растёт"))
    wiki = ScriptedWiki(notes=[NOTES_OK] * 2, concepts=[
        concepts(concept("Энтропия", None, [definition], aliases=["Entropy", "Мера беспорядка"])),
        concepts(concept("Entropy", None, [definition]), concept("Мера беспорядка", None, [example])),
    ], matches=[1])
    ingest = service_for(ready, wiki)
    await run_ingest(ingest, first)
    await run_ingest(ingest, second)
    updated, = ready.pages(kind="concept")
    segments = [c.seg for b in ready.page_repo.blocks(updated.id) for c in b.citations
                if c.material_id == second]
    assert segments == [1, 3]


async def test_colliding_sanitised_titles_keep_independent_links_on_retry(ready: KnowledgeService) -> None:
    material = add_material(ready, "Физика", "Лекция")
    definition = block("from_source", "Беспорядок системы.", cite(1, "мера беспорядка системы"))
    answer = concepts(concept("A/B", None, [definition]), concept("A:B", None, [definition]))
    wiki = ScriptedWiki(notes=[NOTES_OK] * 2, concepts=[answer, answer], matches=[0])
    ingest = service_for(ready, wiki)
    await run_ingest(ingest, material)
    before = {p.title: p.id for p in ready.pages(kind="concept")}
    assert set(before) == {"A B", "A B (2)"}
    await run_ingest(ingest, material)
    assert {p.title: p.id for p in ready.pages(kind="concept")} == before
    note, = ready.pages(kind="note")
    text = (ready.library_root / note.rel_path).read_text(encoding="utf-8")
    for title in before:
        assert f"[[Wiki/Concepts/{title}|{title}]]" in text
