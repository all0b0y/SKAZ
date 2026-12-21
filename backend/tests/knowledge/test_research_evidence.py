"""Public material records, disposable library, actual search and isolated calculation."""

from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path

import pytest

from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.permissions.source_scope import SourceScope
from skaz.knowledge.research.collect import Evidence, Passage, collect
from skaz.knowledge.research.intent import plan
from skaz.knowledge.research.tables import survey, verify
from skaz.knowledge.service import KnowledgeService


@pytest.fixture
def kb(tmp_path: Path) -> Iterator[KnowledgeService]:
    docs = tmp_path / "Documents"
    docs.mkdir()
    service = KnowledgeService(tmp_path / "data", documents_dir=docs, documents_sandbox=docs)
    try:
        service.connect(None)
        yield service
    finally:
        service.close()


def note(kb: KnowledgeService, title: str, paragraphs: list[str]) -> str:
    return kb.create_material("fld-inbox", title, "text", [FragmentInput(t) for t in paragraphs]).manifest.id


def test_category_hypothesis_cannot_change_order_or_restrict_scope(kb: KnowledgeService) -> None:
    p = note(kb, "Выставки", ["Фаренто — проект о культуре."])
    q = plan("Фаренто — это хост?")
    assert collect(kb, q, None).read == (p,)
    h = note(kb, "Серверы", ["Фаренто — узел тестового стенда."])
    distractor = note(kb, "Инфраструктура", ["Хост с другим названием."])
    e = collect(kb, q, None)
    assert e.candidates == collect(kb, plan("Что означает Фаренто?"), None).candidates
    assert set(e.read) == {p, h} and distractor not in e.read
    assert collect(kb, q, SourceScope(None, frozenset({h}))).read == (p,)


def test_explicit_observation_channel_keeps_the_named_subject(kb: KnowledgeService) -> None:
    db = note(kb, "Показатели базы", ["Отклик за 12 ноября."])
    note(kb, "Показатели сети", ["Измерения задержек DNS."])
    note(kb, "Копия базы", ["Проверь сроки хранения."])
    assert collect(kb, plan("Проверь только показатели базы"), None).read == (db,)
    assert collect(kb, plan("Проверь только показатели сети"), None).read != (db,)


async def test_independent_stages_are_reversible(
    kb: KnowledgeService, monkeypatch: pytest.MonkeyPatch
) -> None:
    from skaz.knowledge.mcp.bb_research import Preparation

    task = plan("Мне кажется, 999. Какова средняя цена Яркана?")
    body = "ID|Валюта|Цена\na|USD|40\nb|USD|50"
    mid = note(kb, "Цены Яркана", [body])
    evidence = collect(kb, task, None)
    assert evidence.read == (mid,)
    calc = survey(task, evidence)
    assert calc and calc.value == "45"
    research = Preparation(task, evidence, "v1", calc, False)
    instructions, receipt = await research.render()
    assert '"independent":true' in receipt and '"value":"45"' in receipt
    assert "999" not in (research.question() or "")
    comparison = replace(research, task=plan("Правда ли, что средняя цена Яркана была 987 долларов?"))
    comparison_text, private = await comparison.render()
    assert "987" not in comparison_text and "987" not in (comparison.question() or "")
    assert "987" not in private and '"compare":true' in private
    monkeypatch.setenv("SKAZ_RESEARCH_VERIFY", "0")
    instructions, receipt = await research.render()
    assert '"value":"45"' not in receipt and "unverified" in instructions
    monkeypatch.setenv("SKAZ_RESEARCH_VERIFY", "1")
    monkeypatch.setenv("SKAZ_RESEARCH_DEEP", "0")
    basic = collect(kb, task, None)
    assert basic.partial and survey(task, basic) is None
    monkeypatch.setenv("SKAZ_RESEARCH_BALANCE", "0")
    monkeypatch.setenv("SKAZ_RESEARCH_RETRY", "0")
    assert collect(kb, task, None).probes == 1
    assert not collect(kb, task, SourceScope(frozenset(), frozenset())).read
    monkeypatch.setenv("SKAZ_RESEARCH_PRESEARCH", "0")
    assert not collect(kb, task, None).probes
    monkeypatch.setenv("SKAZ_RESEARCH_PRESEARCH", "1")
    monkeypatch.setenv("SKAZ_RESEARCH_DEEP", "1")
    monkeypatch.setenv("SKAZ_RESEARCH_RETRY", "1")
    assert collect(kb, task, None).read == (mid,)
    assert not collect(kb, task, SourceScope(None, frozenset({mid}))).read


def test_source_scope_and_disparate_evidence(kb: KnowledgeService) -> None:
    a = note(kb, "Нагрузка", ["Сеть Меридиан: вероятная причина в DNS."] * 18)
    b = note(kb, "Анализ", ["Меридиан: время DNS без изменений.", "Ожидание в очереди выросло."])
    c = note(kb, "Данные", ["Меридиан — число обработчиков изменилось с 22 до 3."])
    query = plan("Из-за чего замедлился «Меридиан»?")
    evidence = collect(kb, query, None)
    assert {a, b, c}.issubset(evidence.read)
    assert "очереди" in evidence.note() and "22 до 3" in evidence.note()
    scoped = collect(kb, query, SourceScope(frozenset({a, b}), frozenset({a})))
    assert scoped.read == (b,)
    assert not collect(kb, query, SourceScope(frozenset(), frozenset())).read


@pytest.mark.parametrize(("change", "expected"), [(False, "450"), (True, "525")])
async def test_repeated_tables(kb: KnowledgeService, change: bool, expected: str) -> None:
    from skaz.knowledge.mcp.bb_research import Preparation

    for i in range(4):
        prices = [120, 200, 240, 310, 330, 380, 400, 500]
        if change:
            prices[0] = 550
        start = 2 * i
        note(
            kb,
            f"Расценки {i}",
            [
                "Коворкинги города Омск.",
                "Код | Город | Валюта | Цена",
                *[f"S{j} | Омск | RUB | {prices[j]}" for j in (start, start + 1)],
                "Q1 | Казань | RUB | 1300",
                "S1 | Омск | RUB | 200",
            ],
        )
    question = plan("Мне кажется, около 200. Какова средняя цена в 25% самых дорогих коворкингов Омска?")
    evidence = collect(kb, question, None)
    result = survey(question, evidence)
    assert result is not None and result.count == 8
    assert await verify(result)
    prepared = Preparation(question, evidence, "r1", result, False)
    receipt = json.loads(prepared.metadata(True).removeprefix("SKAZ local evidence v1 "))
    support = receipt["aggregate"]["sources"]
    assert set(support) == {p.ref for p in evidence.passages}
    assert set(result.refs) < set(support)
    too_long = replace(evidence, passages=(replace(evidence.passages[0], ref="x"*100_001),))
    _, safe = await replace(prepared, evidence=too_long).render()
    assert '"verified":true' not in safe and len(safe) < 100_000
    assert result.value == expected and result.omitted == 0


@pytest.mark.parametrize(
    ("task", "value"),
    [
        ("Сколько студий не дороже 50 долларов?", "3"),
        ("Сколько студий дешевле 50 долларов?", "1"),
        ("Сравни, сколько студий ровно за 50 и ровно за 100 долларов?", "2, 0"),
        ("С какого тарифа начинаются 50% самых дорогих студий?", "50"),
        ("Какова средняя цена 50% самых дорогих студий?", "60"),
        ("Какова средняя цена 50% самых дорогих студий включая равные?", "56.67"),
        ("Какова средняя цена 50% самых дорогих студий, включая равные порогу?", "56.67"),
        ("Каков порог для 50% самых дорогих студий, включая равные порогу?", "50"),
    ],
)
async def test_distinct_statistics(task: str, value: str) -> None:
    body = "ID|Валюта|Цена\na|USD|40\nb|USD|50\nb|USD|50\nc|USD|50\nd|USD|70"
    evidence = Evidence(passages=(Passage("d", "r", body, "Rates"),))
    answer = survey(plan(task), evidence)
    assert answer and answer.value == value and answer.duplicates == 1
    assert await verify(answer)
    assert not await verify(replace(answer, value="999"))
    assert survey(plan(task), replace(evidence, partial=True)) is None


async def test_currency_cannot_be_inferred_by_majority() -> None:
    body = "ID|Валюта|Цена\na|USD|40\nb|USD|50\nc|USD|50\nd|EUR|70"
    evidence = Evidence(passages=(Passage("d", "r", body, "Rates"),))
    question = "Какова средняя цена?"
    assert survey(plan(question), evidence) is None
    usd = survey(plan("Какова средняя цена в долларах?"), evidence)
    assert usd and usd.count == 3 and usd.unit == "USD"
    conflict = body.replace("d|EUR", "a|EUR")
    ambiguous = Evidence(passages=(Passage("d", "r", conflict, "Rates"),))
    assert survey(plan(question), ambiguous) is None


async def test_interpolated_percentile_and_failed_verification(monkeypatch: pytest.MonkeyPatch) -> None:
    from skaz.knowledge.mcp.bb_research import Preparation
    from skaz.knowledge.research import tables

    rows = "ID|Валюта|Цена\na|EUR|100\nb|EUR|200\nc|EUR|300\nd|EUR|600"
    evidence = Evidence(passages=(Passage("d", "r", rows, "Rates"),))
    task = plan("Чему равен 75-й процентиль стоимости по методу линейной интерполяции?")
    answer = survey(task, evidence)
    assert answer and answer.value == "375" and await verify(answer)

    async def broken(source: str) -> dict[str, object]:
        raise TimeoutError()

    monkeypatch.setattr(tables, "calculate", broken)
    instructions, marker = await Preparation(task, evidence, "v1", answer, False).render()
    assert "375" not in marker and "unverified" in instructions
    assert "375" not in instructions
