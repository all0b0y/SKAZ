"""Read the actual source before presenting evidence. No external provider participates."""

from __future__ import annotations

from dataclasses import replace

import pytest

from skaz.knowledge.index.indexer import replace_index
from skaz.knowledge.library.layout import SERVICE_DIR
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.permissions.source_scope import SourceScope
from skaz.knowledge.research.collect import Evidence, Passage, collect
from skaz.knowledge.research.intent import plan
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.guard.exclusions import EXCLUDED_FILE

from .test_index_scale import synthetic_scan


def test_repeated_sentences_have_provenance_without_extra_votes() -> None:
    items = tuple(Passage(f"mat-{i}", f"reference-{i}", "Общая часть.", "Паспорт") for i in range(3))
    revisions = (Passage("mat-0", "r1", "Рейсов 73.", "А"), Passage("mat-1", "r2", "Рейсов 74.", "Б"))
    note = Evidence(passages=items + revisions).note()
    assert note.count("Общая часть.") == 1 and all(p.ref in note for p in items)
    assert "Рейсов 73." in note and "Рейсов 74." in note


def test_wiki_link_is_read_once_and_only_with_access(ready: KnowledgeService) -> None:
    scan = synthetic_scan(1, 1, 1, blocks=1)
    fs = scan.materials[0].files.fragments
    fs[0] = replace(fs[0], text="Оригинал: причал номер пять.")
    page = scan.pages[0]
    scan.pages[0] = replace(page, blocks=(replace(page.blocks[0], text="Фаренто — прогулочный катер."),))
    replace_index(ready.db, scan)
    task = plan("Фаренто")
    library = collect(ready, task, None)
    assert "причал" in library.note() and library.note().count("катер") == 1
    assert "**Фаренто**" not in library.note()
    wiki = collect(ready, task, SourceScope(frozenset({"pg-0"}), frozenset()))
    assert wiki.read == ("pg-0",) and "причал" not in wiki.note() and "mat-0" not in wiki.note()
    agent = collect(ready, task, SourceScope(frozenset(), frozenset()))
    assert not agent.read and not agent.probes


def test_exclusion_file_failure_is_not_an_empty_result(ready: KnowledgeService) -> None:
    material = ready.create_material("fld-inbox", "Отчёт", "text", [FragmentInput(text="Фаренто")])
    path = material.directory / SERVICE_DIR / EXCLUDED_FILE
    path.parent.mkdir(exist_ok=True)
    path.write_text("{", encoding="utf-8")
    evidence = collect(ready, plan("Фаренто"), None)
    assert evidence.failed and not evidence.read and not evidence.note()


def test_ranking_rollback_does_not_reuse_selection_after_revocation(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    first, second, near = (
        ready.create_material("fld-inbox", title, "text", [FragmentInput(text=body)]).manifest.id
        for title, body in (
            ("Скрыть", "РК-014. Причал."), ("Оставить", "РК-014. Депо."), ("Другой", "РК-0140. Такси.")
        )
    )
    task = plan("РК-014")
    allowed = frozenset({first, second, near})
    monkeypatch.delenv("SKAZ_MATERIAL_RANKING", raising=False)
    full = collect(ready, task, SourceScope(allowed, frozenset()))
    assert set(full.read) == {first, second} and "Причал" in full.note()

    restricted = SourceScope(allowed, frozenset({first}))
    for rank in ("rounds-v2", "legacy"):
        monkeypatch.setenv("SKAZ_MATERIAL_RANKING", rank)
        current = collect(ready, task, restricted, selected=full.read)
        assert current.candidates == current.read == (second,) and "Депо" in current.note()
        assert all(value not in current.note() for value in ("Причал", "Такси", first, near))
        denied = collect(ready, task, SourceScope(frozenset(), frozenset()), selected=full.read)
        assert not denied.candidates and not denied.note() and not denied.probes


def test_late_detail_in_one_file_after_repeated_headers(ready: KnowledgeService) -> None:
    material = ready.create_material(
        "fld-inbox",
        "Кинофонд",
        "text",
        [
            *[FragmentInput(text="Кинофонд. Утверждено.") for _ in range(99)],
            FragmentInput(text="Кинофонд. Куратор Валерия."),
        ],
    )
    evidence = collect(ready, plan("Кинофонд"), SourceScope(frozenset({material.manifest.id}), frozenset()))
    assert "Валерия" in evidence.note() and evidence.note().count("Утверждено") == 1
    assert len(evidence.read) == 1 and not evidence.partial


def test_terminal_match_inside_single_long_segment_and_note_budget(ready: KnowledgeService) -> None:
    ready.create_material(
        "fld-inbox", "Длинный текст", "text", [FragmentInput(text="пример текста " * 2400 + "КОНЕЦСТРОКИ")]
    )
    evidence = collect(ready, plan("КОНЕЦСТРОКИ"), None)
    assert "КОНЕЦСТРОКИ" in evidence.note()
    assert "КОНЕЦСТРОКИ" in evidence.note(1000)
    for budget in (0, 450, 750, 1000, 11500):
        assert len(evidence.note(budget)) <= budget


def test_explicit_inventory_reads_past_the_initial_window(ready: KnowledgeService) -> None:
    scan = synthetic_scan(43, 1, 0)
    replace_index(ready.db, scan)
    task = plan("Просмотри все материалы. entropy")
    evidence = collect(ready, task, None)
    assert len(evidence.read) == 43 and not evidence.partial
    assert len(evidence.read) + evidence.probes <= 100
    assert evidence.read == collect(ready, task, None).read
    limited = collect(ready, task, SourceScope(None, frozenset({"mat-1", "mat-2"})))
    assert len(limited.read) == 41 and "mat-1" not in limited.read
    inventory = collect(ready, plan("Просмотри все материалы."), None)
    assert len(inventory.read) == 43 and not inventory.partial


def test_late_hit_before_a_large_unrelated_preface(ready: KnowledgeService) -> None:
    ready.create_material(
        "fld-inbox",
        "Справочник",
        "text",
        [FragmentInput(text="Лист " * 50000), FragmentInput(text="Фаренто — катер.")],
    )
    evidence = collect(ready, plan("Фаренто"), None)
    assert "катер" in evidence.note() and evidence.partial


def test_exact_reference_reads_its_window_and_a_popular_term_keeps_both_streams(
    ready: KnowledgeService,
) -> None:
    replace_index(ready.db, synthetic_scan(18, 100, 18, blocks=1))
    exact = collect(ready, plan("m7f88"), None)
    assert exact.read == ("mat-7",)
    assert 1 <= len(exact.passages) <= 3 and "m7f88" in exact.note()
    overview = collect(ready, plan("entropy"), None)
    assert overview.partial and len(overview.read) <= 15
    assert any(mid.startswith("pg-") for mid in overview.read)
    assert any(mid.startswith("mat-") for mid in overview.read)
