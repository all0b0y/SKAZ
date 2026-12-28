"""Read the actual source before presenting evidence. No external provider participates."""

from __future__ import annotations

import json
from collections import Counter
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


def _rows(note: str) -> list[dict[str, str]]:
    return [json.loads(line) for line in note.splitlines() if line.startswith("{")]


def _owners(note: str) -> list[str]:
    return [row["ref"].split(":")[1] for row in _rows(note)]


def _text(kb: KnowledgeService, title: str, *paragraphs: str) -> str:
    parts = [FragmentInput(text=text) for text in paragraphs]
    return kb.create_material("fld-inbox", title, "text", parts).manifest.id


def test_long_log_does_not_fill_the_evidence(ready: KnowledgeService) -> None:
    log = _text(ready, "Журнал", *(f"Маяк: запись {i}, проверка узла {i}." for i in range(120)))
    review = _text(ready, "Разбор", "Введение.", "Маяк остановился после переполнения очереди.")
    mail = _text(ready, "Переписка", "Доброе утро.", "По Маяку: обработчиков осталось 2 вместо 12.")
    evidence = collect(ready, plan("Что случилось с Маяком?"), None)
    note = evidence.note()
    assert "переполнения" in note and "2 вместо 12" in note
    counts = Counter(_owners(note))
    assert counts[log] == 3 and counts[review] and counts[mail] and not evidence.weak
    assert "left out" in note
    # The calculator and the reader still have every record.
    assert sum(p.source == log for p in evidence.passages) == 120


def test_log_alone_is_shown_in_full_and_table_rows_are_never_dropped(ready: KnowledgeService) -> None:
    log = _text(ready, "Журнал", *(f"Маяк: запись {i}." for i in range(20)))
    alone = collect(ready, plan("Что случилось с Маяком?"), None).note()
    assert _owners(alone) == [log] * 20 and "left out" not in alone
    table = _text(ready, "Таблица", *(f"Маяк {i} | {i * 3}" for i in range(12)))
    counts = Counter(_owners(collect(ready, plan("Что случилось с Маяком?"), None).note()))
    assert counts[table] == 12 and counts[log] == 3


def test_one_sufficient_source_is_not_buried_under_common_words(ready: KnowledgeService) -> None:
    prices = (4000, "по прайсу клиники"), (5000, "с опытом"), (6200, "медиана выплат"), (9000, "ночью")
    good = _text(ready, "Обзор", *(
        f"Терапевт в Рязани берёт за час {price} рублей, {where}." for price, where in prices))
    filler = "Погода и дорога. " * 30
    for i in range(14):
        _text(ready, f"Лекция {i}", f"Лекция {i} длилась один час. {filler}", "Итоги. " * 80)
    evidence = collect(ready, plan("Сколько берёт терапевт за час в Рязани?"), None)
    owners = _owners(evidence.note())
    assert owners[:4] == [good] * 4 and len(evidence.weak) == 14
    assert len(owners) <= 4 + 3


def test_short_contrary_source_with_the_subject_is_not_weak(ready: KnowledgeService) -> None:
    _text(ready, "Прайс", "Терапевт в Рязани берёт за час 4000 рублей.")
    fund = _text(ready, "Фонд", "Медианная выплата терапевту 6200 рублей.")
    for i in range(20):
        _text(ready, f"Лекция {i}", f"Лекция {i} длилась один час.")
    evidence = collect(ready, plan("Сколько берёт терапевт за час в Рязани?"), None)
    assert fund not in evidence.weak and fund in _owners(evidence.note())[:2]


def test_wiki_page_opens_every_source_it_cites(ready: KnowledgeService) -> None:
    from skaz.knowledge.research.collect import _links

    scan = synthetic_scan(2, 40, 1, blocks=1)
    replace_index(ready.db, scan)
    with ready.db.write() as db:
        db.execute("DELETE FROM citations")
        block = db.execute("SELECT block_id FROM blocks WHERE page_id='pg-0'").fetchone()[0]
        db.executemany(
            "INSERT INTO citations(page_id,block_id,ordinal,material_id,seg) VALUES('pg-0',?,?,?,?)",
            [*((block, seg, "mat-0", seg) for seg in range(1, 41)), (block, 41, "mat-1", 7)],
        )
    rows = _links(ready, {"pg-0": {block}}, None, 15)
    assert {mid for mid, _, _ in rows[:2]} == {"mat-0", "mat-1"} and ("mat-1", 7, "pg-0") in rows
