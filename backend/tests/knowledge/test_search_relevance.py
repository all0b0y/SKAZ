"""Retrieval regressions from the synthetic SKAZ growth audit."""
from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from dataclasses import replace

import pytest

from skaz.knowledge.index import indexer
from skaz.knowledge.index.search import search
from skaz.knowledge.sources.material_search import counts, search_materials
from skaz.knowledge.store.database import KnowledgeDatabase
from tests.knowledge.test_index_scale import synthetic_scan


@pytest.fixture
def search_db() -> Iterator[KnowledgeDatabase]:
    db = KnowledgeDatabase(":memory:")
    try:
        scan = synthetic_scan(4, 40, 4, blocks=40)
        texts = [
            ["Энтропия"] * 40,
            ["Энтропия и теория информации.", "Кодирование данных."],
            ["Ядро операционной системы.", "Ядро атома.", "Объём отчёта о продажах."],
            ["Обучение с подкреплением.", "Вознаграждение определяет цель агента."],
        ]
        for i, (m, rows) in enumerate(zip(scan.materials, texts, strict=True)):
            fs = m.files.fragments
            fs[:] = [replace(f, text=t) for f, t in zip(fs[:len(rows)], rows, strict=True)]
            page = scan.pages[i]
            scan.pages[i] = replace(page, blocks=tuple(
                replace(b, text=t) for b, t in zip(page.blocks[:len(rows)], rows, strict=True)
            ))
        indexer.replace_index(db, scan)
        yield db
    finally:
        db.close()


@pytest.mark.parametrize("query", ["энтропия", "что такое энтропия", "энтропии"])
def test_diversity_and_counts_use_the_same_terms(search_db: KnowledgeDatabase, query: str) -> None:
    result = search(search_db, query, limit=2)
    assert {hit.material_id for hit in result.fragments} == {"mat-0", "mat-1"}
    assert {hit.page_id for hit in result.blocks} == {"pg-0", "pg-1"}
    totals = counts(search_db, query, material_titles=set())
    assert totals.materials == totals.wiki == 2


def test_relevance_and_verbatim_snippets(search_db: KnowledgeDatabase) -> None:
    for evidence in (False, True):
        assert not search(search_db, "ядро планеты", evidence=evidence).fragments
        hit, = search(search_db, "объем отчета", evidence=evidence).fragments
        assert "Объём" in "".join(part.text for part in hit.snippet)
        assert hit.seg == 3
        assert not search(search_db, '" OR ( - : *)', evidence=evidence).degraded


def test_neighbouring_evidence_respects_both_passages_and_scope(search_db: KnowledgeDatabase) -> None:
    q = "обучение вознаграждение"
    hit, = search(search_db, q, evidence=True).fragments
    assert (hit.material_id, hit.seg) == ("mat-3", 1)
    assert not search(search_db, q, evidence=True, only={"mat-2"}).fragments
    for seg in (1, 2):
        result = search(search_db, q, evidence=True, hidden=lambda _mid, s, skip=seg: s == skip)
        assert not result.degraded and not result.fragments


def test_permission_filters_under_low_variable_limit(search_db: KnowledgeDatabase) -> None:
    with search_db.read() as conn:
        conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 16)
    other = {f"unselected-{i}" for i in range(100)}
    result = search(search_db, "энтропия", only=other | {"mat-1", "pg-1"}, excluded=other)
    assert not result.degraded
    assert [row.material_id for row in result.fragments] == ["mat-1"]
    assert [row.page_id for row in result.blocks] == ["pg-1"]
    assert not search(search_db, "энтропия", only=set()).fragments


def test_many_neighbours_use_ordinal_probes_and_unique_anchors(search_db: KnowledgeDatabase) -> None:
    scan = synthetic_scan(1, 1000, 0)
    fs = scan.materials[0].files.fragments
    fs[:] = [replace(f, text="alpha" if i % 2 else "beta") for i, f in enumerate(fs)]
    indexer.replace_index(search_db, scan)
    with search_db.read() as conn:
        # Exhausting the VM budget also catches a quadratic nested rowid probe, without timing CI.
        conn.set_progress_handler(lambda: 1, 1_000_000)
        try:
            for material in ("mat-0", None):
                result = search(search_db, "alpha beta", limit=20, material=material, evidence=True)
                assert not result.degraded
                assert len({f.seg for f in result.fragments}) == 20
        finally:
            conn.set_progress_handler(None, 0)


def test_exact_unicode_and_identifier_phrases(search_db: KnowledgeDatabase) -> None:
    scan = synthetic_scan(1, 1, 0)
    fs = scan.materials[0].files.fragments
    fs[0] = replace(fs[0], text="Straße alpha middle beta. Плато Аляски. Нейронная сеть.")
    indexer.replace_index(search_db, scan)
    assert search(search_db, "Straße").fragments
    for q in ("плата", "alpha_beta", "не сеть"):
        assert not search(search_db, q).fragments


def test_short_nouns_match_declensions_without_bare_root_prefixes(search_db: KnowledgeDatabase) -> None:
    scan = synthetic_scan(3, 1, 0)
    for m, text in zip(scan.materials, ("Список баз данных", "Виды грибов", "Грибница"), strict=True):
        fs = m.files.fragments
        fs[0] = replace(fs[0], text=text)
    indexer.replace_index(search_db, scan)
    for query, expected in (("база данных", "mat-0"), ("грибы", "mat-1")):
        assert [h.material_id for h in search(search_db, query).fragments] == [expected]


def test_missing_trigrams_preserve_titles_and_text(search_db: KnowledgeDatabase) -> None:
    with search_db.write() as conn:
        conn.execute("DROP TABLE label_fts")
    assert search(search_db, "концепт").degraded is False
    assert search(search_db, "Concept 1").pages[0].id == "pg-1"
    assert search(search_db, "энтропия").fragments
    hits, ids = search_materials(search_db, "Lecture 1", limit=5)
    assert hits[0].id == "mat-1"
    assert counts(search_db, "Lecture 1", material_titles=ids).materials == 1


def test_chat_totals_use_real_index_and_skip_wiki_study(search_db: KnowledgeDatabase) -> None:
    with search_db.write() as conn:
        for cid in ("chat-wiki-study", "one", "two"):
            conn.execute(
                "INSERT INTO chat_threads(id,title,engine,created_at,updated_at) "
                "VALUES (?,'Example','codex','now','now')", (cid,)
            )
            for msg in ("a", "b"):
                conn.execute("INSERT INTO chat_fts(text,chat_id,message_id) VALUES ('Example',?,?)",
                             (cid, msg))
    assert counts(search_db, "examp", material_titles=set()).chats == 2


def test_title_alias_and_counts_retry_forms_only_on_literal_miss(search_db: KnowledgeDatabase) -> None:
    scan = synthetic_scan(1, 1, 2, blocks=1)
    material = scan.materials[0]
    scan.materials[0] = replace(material, files=replace(material.files, title="Лекция про энтропию"))
    page = scan.pages[0]
    scan.pages[0] = replace(page, meta=replace(page.meta, aliases=("Энтропия",)))
    indexer.replace_index(search_db, scan)
    for query in ("энтропии", "что такое энтропия"):
        assert search(search_db, query).pages[0].matched_alias == "Энтропия"
        hits, ids = search_materials(search_db, query, limit=5)
        assert [h.id for h in hits] == ["mat-0"]
        assert any(p.match for p in hits[0].snippet)
        total = counts(search_db, query, material_titles=ids)
        assert total.materials == total.wiki == 1
    assert not search(search_db, "энтропии", only={"pg-1"}).pages
    page = scan.pages[1]
    scan.pages[1] = replace(page, title="Энтропии", meta=replace(page.meta, title="Энтропии"))
    indexer.replace_index(search_db, scan)
    assert [p.id for p in search(search_db, "энтропии").pages] == ["pg-1"]


def test_page_query_can_span_title_and_alias_but_requires_all_terms(search_db: KnowledgeDatabase) -> None:
    scan = synthetic_scan(1, 1, 2, blocks=0)
    page = scan.pages[0]
    scan.pages[0] = replace(page, title="Энтропия", meta=replace(page.meta, aliases=("Entropy",)))
    indexer.replace_index(search_db, scan)
    query = "What is entropy, энтропия?"
    assert [p.id for p in search(search_db, query).pages] == ["pg-0"]
    assert counts(search_db, query, material_titles=set()).wiki == 1
    assert not search(search_db, query + " missing").pages


def test_page_questions_keep_literal_identifiers(search_db: KnowledgeDatabase) -> None:
    scan = synthetic_scan(1, 1, 2, blocks=0)
    for n, title in enumerate(["C++", "C"]):
        scan.pages[n] = replace(scan.pages[n], title=title)
    indexer.replace_index(search_db, scan)
    for query in ("Что такое C++?", "What is C++?"):
        assert [p.id for p in search(search_db, query).pages] == ["pg-0"]
        assert counts(search_db, query, material_titles=set()).wiki == 1
