"""Repeat a real material build. Only the model replies are scripted."""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from skaz.knowledge.ingest.prompts import CONCEPTS_SCHEMA_TITLE, MATCH_SCHEMA_TITLE, NOTES_SCHEMA_TITLE
from skaz.knowledge.markdown.page import Block, parse_page
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.wiki.context import Verdict

from .ingest_support import (
    ScriptedWiki,
    add_material,
    block,
    cite,
    concept,
    concepts,
    match_answer,
    wait_finished,
)
from .test_f3_orphan_concepts import ONLY_ENTROPY
from .test_wiki_edits import page_file
from .wiki_support import (
    CONFLICT,
    DISCREPANCIES,
    ENTROPY_TITLE,
    LECTURE_CONCEPTS,
    LECTURE_NOTES,
    TEXTBOOK_CONCEPTS,
    TEXTBOOK_NOTES,
    TwoSources,
    ingest_done,
    settle_wiki,
    two_sources,
    wired,
)


def _blocks(case: TwoSources, name: str = ENTROPY_TITLE) -> list[Block]:
    return list(parse_page(page_file(case.kb, case.concept_id(name)).read_text()).blocks())


async def _again(case: TwoSources, material: str, answer: str, *, refresh: bool = True) -> None:
    case.wiki.queues[NOTES_SCHEMA_TITLE].append(LECTURE_NOTES if material == case.lecture else TEXTBOOK_NOTES)
    case.wiki.queues[CONCEPTS_SCHEMA_TITLE].append(answer)
    case.wiki.queues[MATCH_SCHEMA_TITLE].append(match_answer(1))
    job = await case.ingest.request_ingest(material, kind="refresh" if refresh else "ingest")
    result = await wait_finished(case.ingest, job.id)
    await settle_wiki(case.service, case.ingest)
    assert result.state == "done", result.error


@pytest.mark.parametrize("refresh", [True, False])
async def test_empty_answer_preserves_the_concept_pages(ready: KnowledgeService, refresh: bool) -> None:
    case = await two_sources(ready, conflict=False)
    before = {page.id: page_file(ready, page.id).read_bytes() for page in ready.pages(kind="concept")}
    await _again(case, case.lecture, concepts(), refresh=refresh)
    assert {page.id: page_file(ready, page.id).read_bytes() for page in ready.pages(kind="concept")} == before


async def test_partial_refresh_keeps_other_passages_but_not_a_moved_one(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    await _again(case, case.lecture, ONLY_ENTROPY)
    assert any("газа растёт" in b.body for b in _blocks(case))
    moved = concepts(
        concept("Энтропия", "entropy", [block("from_source", "Мера беспорядка.",
                                             cite(1, "мера беспорядка системы"))]),
        concept("Физика газа", None, [block("from_source", "Рост с температурой.",
                                            cite(3, "температура растёт, энтропия газа тоже растёт"))]),
    )
    await _again(case, case.lecture, moved)
    assert not any("газа растёт" in b.body or "Мера беспорядка системы." in b.body for b in _blocks(case))
    assert any("Рост с температурой." in b.body for b in _blocks(case, "Физика газа"))
    assert any("Мера беспорядка." in b.body for b in _blocks(case))


async def test_excluding_one_of_two_citations_invalidates_the_whole_statement(
    ready: KnowledgeService,
) -> None:
    first = concepts(concept("Связь", None, [
        block("from_source", "Оба фрагмента.", cite(1, "мера беспорядка"), cite(2, "энергию частиц")),
        block("from_source", "Только первый.", cite(1, "мера беспорядка")),
    ]))
    wiki = ScriptedWiki(notes=[LECTURE_NOTES] * 2, concepts=[first, concepts()])
    ingest, service = wired(ready, wiki)
    mid = add_material(ready, "Курс", "Лекция")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    files = ready.require().read_material(mid)
    (files.directory / ".skaz" / "excluded.json").write_text("[2]")
    job = await ingest.request_ingest(mid, kind="refresh")
    assert (await wait_finished(ingest, job.id)).state == "done"
    await settle_wiki(service, ingest)
    [page] = ready.pages(kind="concept")
    text = page_file(ready, page.id).read_text()
    assert "Оба фрагмента." not in text and "Только первый." in text


async def test_cited_connection_survives_an_omission_until_its_quote_is_excluded(
    ready: KnowledgeService,
) -> None:
    first = concepts(concept("Связь", None, [
        block("from_source", "Первый тезис.", cite(1, "мера беспорядка")),
        block("connection", "Рост температуры и энтропии.", cite(2, "Температура показывает"),
              cite(3, "энтропия газа тоже растёт")),
    ]))
    wiki = ScriptedWiki(notes=[LECTURE_NOTES] * 3, concepts=[first, concepts(), concepts()])
    ingest, service = wired(ready, wiki)
    mid = add_material(ready, "Курс", "Лекция")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    [page] = ready.pages(kind="concept")
    path = page_file(ready, page.id)
    assert "Рост температуры и энтропии." in path.read_text()
    for excluded in (False, True):
        if excluded:
            files = ready.require().read_material(mid)
            (files.directory / ".skaz" / "excluded.json").write_text("[2]")
        job = await ingest.request_ingest(mid, kind="refresh")
        assert (await wait_finished(ingest, job.id)).state == "done"
        await settle_wiki(service, ingest)
        assert ("Рост температуры и энтропии." in path.read_text()) != excluded


async def test_failed_destination_write_does_not_erase_the_original(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = await two_sources(ready, conflict=False)
    library = ready.require()
    create = library.create_page

    def fail(*args: object, **kwargs: object) -> Path:
        raise OSError("destination write failed")

    monkeypatch.setattr(library, "create_page", fail)
    moved = concepts(
        concept("Энтропия", "entropy", [block("from_source", "Мера беспорядка.",
                                             cite(1, "мера беспорядка системы"))]),
        concept("Газ", None, [block("from_source", "Рост с температурой.",
                                    cite(3, "энтропия газа тоже растёт"))]),
    )
    case.wiki.queues[NOTES_SCHEMA_TITLE].append(LECTURE_NOTES)
    case.wiki.queues[CONCEPTS_SCHEMA_TITLE].append(moved)
    job = await case.ingest.request_ingest(case.lecture, kind="refresh")
    assert (await wait_finished(case.ingest, job.id)).state == "failed"
    assert any("газа растёт" in b.body for b in _blocks(case))
    monkeypatch.setattr(library, "create_page", create)
    await _again(case, case.lecture, moved)
    assert not any("газа растёт" in b.body for b in _blocks(case))
    assert any("Рост с температурой." in b.body for b in _blocks(case, "Газ"))


@pytest.mark.parametrize("action", [None, "keep_both", "prefer_0"])
@pytest.mark.parametrize("refresh", [True, False])
async def test_same_disagreement_is_not_billed_or_announced_twice(
    ready: KnowledgeService, action: str | None, refresh: bool,
) -> None:
    case = await two_sources(ready)
    [notice] = [item for item in ready.notifications() if item.kind == "discrepancy"]
    if action:
        await case.service.feed.resolve(notice.id, action, None)
    before = {b.id for b in _blocks(case)}
    calls = len(case.wiki.turns(DISCREPANCIES))
    for _ in range(2):
        case.wiki.queues[DISCREPANCIES].append(CONFLICT)
        await _again(case, case.textbook, TEXTBOOK_CONCEPTS, refresh=refresh)
        assert len(case.wiki.turns(DISCREPANCIES)) == calls
        assert {b.id for b in _blocks(case)} == before
        assert [n.id for n in ready.notifications(include_dismissed=True)
                if n.kind == "discrepancy"] == [notice.id]
    if not action:
        await case.service.feed.resolve(notice.id, "prefer_0", None)
    copies = [b for b in _blocks(case) if "изолированной системы убывает" in b.body]
    assert len(copies) == 1 and copies[0].retired == (action != "keep_both")


async def test_changed_statement_closes_the_old_notice_and_removes_its_mark(ready: KnowledgeService) -> None:
    case = await two_sources(ready)
    [notice] = [item for item in ready.notifications() if item.kind == "discrepancy"]
    changed = TEXTBOOK_CONCEPTS.replace("системы убывает.", "системы уменьшается.")
    await _again(case, case.textbook, changed)
    assert not any(b.id == notice.payload["explanation_block_id"] for b in _blocks(case))
    assert not any(n.id == notice.id for n in ready.notifications())
    assert any("системы уменьшается." in b.body for b in _blocks(case))


async def test_overlapping_checks_publish_a_disagreement_once(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = await two_sources(ready, conflict=False)
    both = asyncio.Barrier(2)

    async def confirm(state: str, question: str) -> Verdict:
        await asyncio.wait_for(both.wait(), 3)
        return Verdict(True, 1.0, "")

    monkeypatch.setattr(case.service.ctx, "confirm", confirm)
    case.wiki.queues[DISCREPANCIES].extend([CONFLICT, CONFLICT])
    new = [b.id for b in _blocks(case) if any(c.material_id == case.textbook for c in b.cites)]
    await asyncio.gather(*(case.service.on_concepts_updated({case.concept_id(ENTROPY_TITLE): new})
                           for _ in range(2)))
    assert sum(b.id.startswith("c-disc-") for b in _blocks(case)) == 1
    assert sum(n.kind == "discrepancy" for n in ready.notifications()) == 1


async def test_edited_passage_stays_once_and_a_second_fact_in_that_fragment_is_written(
    ready: KnowledgeService,
) -> None:
    case = await two_sources(ready, conflict=False)
    target = next(b for b in _blocks(case) if "джоуль на кельвин" in b.body)
    case.service.update_block(case.concept_id(ENTROPY_TITLE), target.id, "Измеряется в Дж/К (моё).")
    edited = next(b for b in _blocks(case) if b.id == target.id)
    source = ready.require().read_material(case.textbook).source_path
    source.write_text(source.read_text().replace("на кельвин.", "на кельвин. Другая величина — теплота."))
    addition = concepts(concept("Энтропия", "entropy", [
        block("from_source", "Снова Дж/К.", cite(2, "измеряется в джоулях на кельвин")),
        block("from_source", "Другая величина.", cite(2, "Другая величина — теплота")),
    ]))
    for _ in range(2):
        await _again(case, case.textbook, addition)
        assert next(b for b in _blocks(case) if b.id == target.id).raw == edited.raw
        assert not any("Снова Дж/К." in b.body for b in _blocks(case))
        assert sum("Другая величина." in b.body for b in _blocks(case)) == 1


async def test_empty_refresh_without_notes_rechecks_the_citations(ready: KnowledgeService) -> None:
    wiki = ScriptedWiki(concepts=[LECTURE_CONCEPTS, concepts()])
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Лекция")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    files = ready.require().read_material(mid)
    (files.directory / ".skaz" / "excluded.json").write_text("[2]")
    job = await ingest.request_ingest(mid, kind="refresh")
    result = await wait_finished(ingest, job.id)
    await settle_wiki(service, ingest)
    assert [p.title for p in ready.pages(kind="concept")] == [ENTROPY_TITLE], result.error
    assert not ready.pages(kind="note")


async def test_no_visible_text_withdraws_the_last_source_without_a_call(ready: KnowledgeService) -> None:
    wiki = ScriptedWiki(concepts=[LECTURE_CONCEPTS])
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Лекция")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    assert ready.pages(kind="concept")
    files = ready.require().read_material(mid)
    (files.directory / ".skaz" / "excluded.json").write_text("[1,2,3,4]")
    job = await ingest.request_ingest(mid, kind="refresh")
    await wait_finished(ingest, job.id)
    await settle_wiki(service, ingest)
    assert not ready.pages(kind="concept")
    assert len(wiki.turns(CONCEPTS_SCHEMA_TITLE)) == 1


async def test_readding_one_source_preserves_unchanged_statement_ids(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    before = [b.id for b in _blocks(case, "Температура")]
    await _again(case, case.lecture, LECTURE_CONCEPTS, refresh=False)
    assert [b.id for b in _blocks(case, "Температура")] == before


async def test_a_different_page_in_a_partial_readd_does_not_undo_a_disagreement(
    ready: KnowledgeService,
) -> None:
    case = await two_sources(ready)
    [notice] = [n for n in ready.notifications() if n.kind == "discrepancy"]
    other = concepts(concept("Джоуль", None, [
        block("from_source", "Дж/К.", cite(2, "измеряется в джоулях на кельвин"))]))
    await _again(case, case.textbook, other, refresh=False)
    assert any(b.id == notice.payload["explanation_block_id"] for b in _blocks(case))
    assert not any("джоуль на кельвин" in b.body for b in _blocks(case))
    await case.service.feed.resolve(notice.id, "prefer_0", None)


async def test_edited_notes_do_not_get_the_original_wording_again(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    note_id = case.note_id(case.lecture)
    path = page_file(ready, note_id)
    target = next(b for b in parse_page(path.read_text()).blocks() if b.kind == "from_source")
    case.service.update_block(note_id, target.id, "Моя запись об энтропии.")
    before = parse_page(path.read_text()).block(target.id)
    await _again(case, case.lecture, ONLY_ENTROPY)
    after = parse_page(path.read_text())
    assert after.block(target.id) == before
    assert sum(any(c.seg == 1 for c in b.cites) for b in after.blocks()) == 1


async def test_a_quote_prefix_ending_inside_a_number_is_a_distinct_fact(ready: KnowledgeService) -> None:
    from skaz.knowledge.markdown.source import FragmentInput

    first = block("from_source", "В первой группе 10.", cite(1, "число участников 10"))
    second = block("from_source", "Во второй группе 100.", cite(1, "число участников 100"))
    wiki = ScriptedWiki(concepts=[concepts(concept("Группы", None, [first])),
                                  concepts(concept("Группы", None, [first, second]))], matches=[1])
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Лекция", [FragmentInput(
        text="В первой группе число участников 10, во второй число участников 100.")], "text")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    [page] = ready.pages(kind="concept")
    path = page_file(ready, page.id)
    target = next(b for b in parse_page(path.read_text()).blocks() if b.kind == "from_source")
    service.update_block(page.id, target.id, "Первая группа, 10 человек.")
    job = await ingest.request_ingest(mid, kind="refresh")
    assert (await wait_finished(ingest, job.id)).state == "done"
    await settle_wiki(service, ingest)
    assert "Во второй группе 100." in path.read_text()
    assert "В первой группе 10." not in path.read_text()


_AXON = "Аксон — это длинный отросток нейрона, который проводит импульс от тела клетки к другим клеткам."
_CUTS = [
    ("Аксон проводит импульс от тела клетки.", "проводит импульс от тела клетки"),
    ("Аксон несёт импульс от тела клетки.", "который проводит импульс от тела"),
    ("Аксон передаёт импульс к другим клеткам.", "импульс от тела клетки к другим клеткам"),
]


def _axon(text: str, quote: str) -> str:
    return concepts(concept("Аксон", None, [block("from_source", text, cite(1, quote))]))


@pytest.mark.parametrize("edited", [False, True])
async def test_shifted_excerpts_do_not_multiply_a_fact(ready: KnowledgeService, edited: bool) -> None:
    from skaz.knowledge.markdown.source import FragmentInput

    cuts = _CUTS[1:] if edited else _CUTS[1:] + _CUTS * 2
    wiki = ScriptedWiki(concepts=[_axon(*_CUTS[0]), *(_axon(*cut) for cut in cuts)], matches=[1] * len(cuts))
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Лекция", [FragmentInput(text=_AXON)], "text")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    [page] = ready.pages(kind="concept")
    path = page_file(ready, page.id)
    if edited:
        target = next(b for b in parse_page(path.read_text()).blocks() if b.kind == "from_source")
        service.update_block(page.id, target.id, "Мой текст об аксоне.")
    before = path.read_bytes()
    for text, quote in cuts:
        job = await ingest.request_ingest(mid, kind="refresh")
        assert (await wait_finished(ingest, job.id)).state == "done"
        await settle_wiki(service, ingest)
        [current] = [b for b in parse_page(path.read_text()).blocks() if b.kind == "from_source"]
        if edited:
            assert path.read_bytes() == before
        else:
            assert current.body.startswith(text) and current.cites[0].quote == quote


_PAIRS = [
    ("фотон несёт заряд", "заряд влияет на силу"),
    ("проводит импульс от тела", "от тела зависит форма"),
    ("первая группа получила результат", "вторая группа получила результат"),
    ("средний результат составил 30 процентов", "средний результат составил"),
    ("средний результат составил 30 кг", "средний результат составил 30"),
    ("скорость указана в метрах", "скорость указана"),
    ("не проходит через мембрану клетки", "проходит через мембрану клетки"),
    ("через мембрану клетки проходит натрий", "калий через мембрану клетки"),
    ("Иван измерил скорость распространения волны", "измерил скорость распространения волны"),
    ("скорость измерил Иван", "скорость измерил"),
    ("мощность измеряется в ваттах", "мощность измеряется"),
    ("неверно, что ток проходит через мембрану", "ток проходит через мембрану"),
    ("it is wrong that light travels in waves", "light travels in waves"),
    ("газ остывает. давление падает", "давление падает"),
    ("рост замедлился и", "и ускорился распад"),
]


@pytest.mark.parametrize("title,source,old,left,new,right", [
    *(("Аксон", "", "Первый факт.", a, "Второй факт.", b) for a, b in _PAIRS),
    ("Нейрон",
     "Аксон — это длинный отросток нейрона, который проводит импульс от тела клетки к другим клеткам.",
     "Аксон передаёт импульс к другим клеткам.", "импульс от тела клетки к другим клеткам",
     "Импульс идёт по аксону от тела клетки.", "отросток нейрона, который проводит импульс"),
    ("Гемоглобин",
     "Гемоглобин связывает кислород в лёгких и отдаёт углекислый газ, который образуется в тканях.",
     "Углекислый газ образуется в тканях.", "углекислый газ, который образуется в тканях",
     "Гемоглобин отдаёт углекислый газ, который образуется.",
     "связывает кислород в лёгких и отдаёт углекислый"),
    ("Кэш",
     "Кэш хранит результаты запросов, поэтому сервер отвечает быстрее и реже обращается к базе данных.",
     "Сервер реже обращается к базе данных.", "отвечает быстрее и реже обращается к базе данных",
     "Благодаря кэшу сервер отвечает быстрее и реже.", "хранит результаты запросов, поэтому сервер отвечает"),
    ("Договор",
     "Стороны подписывают договор после проверки, а оплата поступает в течение месяца после подписания.",
     "Оплата поступает в течение месяца.", "оплата поступает в течение месяца",
     "Договор подписывают после проверки.", "Стороны подписывают договор после проверки"),
    ("Cache",
     "The cache stores query results, so the server answers faster and rarely reads the main database again.",
     "The server rarely reads the main database.", "answers faster and rarely reads the main database",
     "The server answers faster and rarely waits.", "stores query results, so the server answers"),
])
async def test_independent_evidence_in_one_fragment(
    ready: KnowledgeService, title: str, source: str, old: str, left: str, new: str, right: str,
) -> None:
    from skaz.knowledge.markdown.source import FragmentInput

    answers = [concepts(concept(title, None, [block("from_source", text, cite(1, quote))]))
               for text, quote in ((old, left), (new, right))]
    wiki = ScriptedWiki(concepts=answers * 2, matches=[1] * 3)
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    if not source:
        if left.endswith(" и") and right.startswith("и "):
            source = left + right[1:]
        else:
            source = left if right in left else left + ". Затем " + right
    mid = add_material(ready, "Курс", "Лекция", [FragmentInput(text=source)], "text")
    for step in range(4):
        await ingest_done(ingest, mid)
        await settle_wiki(service, ingest)
        if step:
            [page] = ready.pages(kind="concept")
            blocks = parse_page(page_file(ready, page.id).read_text()).blocks()
            quotes = [b.cites[0].quote for b in blocks if b.kind == "from_source"]
            assert len(quotes) == 2 and set(quotes) == {left, right}


@pytest.mark.parametrize("kind", ["ingest", "refresh"])
async def test_explanation_follows_its_page(ready: KnowledgeService, kind: str) -> None:
    def subject(explanation: str) -> dict[str, object]:
        return concept("Энтропия", None, [
            block("from_source", "Мера беспорядка.", cite(1, "мера беспорядка системы")),
            block("explanation", explanation),
        ])

    other = concept("Температура", None, [block("from_source", "Энергия.", cite(2, "энергию частиц"))])
    wiki = ScriptedWiki(concepts=[concepts(subject("Старое пояснение."), other), concepts(other),
                                  concepts(subject("Новое пояснение.")), concepts(other)], matches=[1] * 3)
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Лекция")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    page = next(p for p in ready.pages(kind="concept") if p.title == "Энтропия")
    path = page_file(ready, page.id)
    before = path.read_bytes()
    for step in range(3):
        if step == 2:
            (ready.require().read_material(mid).directory / ".skaz" / "excluded.json").write_text("[1]")
        job = await ingest.request_ingest(mid, kind=kind)  # type: ignore[arg-type]
        assert (await wait_finished(ingest, job.id)).state == "done"
        await settle_wiki(service, ingest)
        if step == 0:
            assert path.read_bytes() == before
        elif step == 1:
            assert "Новое пояснение." in path.read_text() and "Старое пояснение." not in path.read_text()
        else:
            assert not path.exists()


async def test_an_omitted_page_keeps_its_explanation_after_an_edit(ready: KnowledgeService) -> None:
    first = concept("Энтропия", None, [
        block("from_source", "Мера беспорядка.", cite(1, "мера беспорядка системы")),
        block("explanation", "Пример пояснения."),
    ])
    other = concept("Температура", None, [block("from_source", "Энергия.", cite(2, "энергию частиц"))])
    wiki = ScriptedWiki(concepts=[concepts(first, other), concepts(other)], matches=[1])
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Лекция")
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    page = next(p for p in ready.pages(kind="concept") if p.title == "Энтропия")
    path = page_file(ready, page.id)
    target = next(b for b in parse_page(path.read_text()).blocks() if b.kind == "from_source")
    service.update_block(page.id, target.id, "Моя правка.")
    before = path.read_bytes()
    await ingest_done(ingest, mid)
    await settle_wiki(service, ingest)
    assert path.read_bytes() == before


async def test_recut_quote_does_not_revive_a_rejected_claim(ready: KnowledgeService) -> None:
    case = await two_sources(ready)
    [notice] = [n for n in ready.notifications() if n.kind == "discrepancy"]
    await case.service.feed.resolve(notice.id, "prefer_0", None)
    retired = next(b for b in _blocks(case) if b.retired)
    answer = concepts(concept("Энтропия", "entropy", [
        block("from_source", "Снова убывает.", cite(1, "изолированной системы со временем убывает")),
    ]))
    await _again(case, case.textbook, answer, refresh=False)
    assert next(b for b in _blocks(case) if b.retired).raw == retired.raw
    assert not any("Снова убывает." in b.body for b in _blocks(case))
