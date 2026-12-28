"""Statements that say more than their source and concepts that deserve no page (stage 3 of the wiki audit).

The engine and the decision layer are scripted: these tests prove what SKAZ does with their answers. How
good the answers are is measured by ``scripts/wiki_quality.py`` and ``scripts/decisions_benchmark.py``.
"""
from __future__ import annotations

import json
import re
from collections.abc import Callable
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.engine import AgentTurn, ModelOption
from skaz.knowledge.decisions.protocol import (
    Answer,
    ChoiceAnswer,
    ChoiceQuestion,
    Question,
    Undecided,
    YesNoAnswer,
    YesNoQuestion,
)
from skaz.knowledge.errors import NameRejected
from skaz.knowledge.ingest.checks import CheckedBlock, without_numbers
from skaz.knowledge.ingest.drafts import ConceptDraft, file_name, page_name
from skaz.knowledge.ingest.pages import match_key
from skaz.knowledge.ingest.selection import (
    OPTIONS,
    SELECTION_INSTRUCTIONS,
    SELECTION_SCHEMA_TITLE,
    Placed,
    place_concepts,
    selection_prompt,
)
from skaz.knowledge.ingest.support import (
    MAX_FRAGMENT_CHARS,
    SUPPORT_SCHEMA_TITLE,
    Claim,
    Passages,
    judge,
    support_prompt,
)
from skaz.knowledge.markdown.source import Fragment
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.wiki.quality import wiki_quality
from tests.knowledge.ingest_support import (
    FakeDecisions,
    PatternDetector,
    ScriptedWiki,
    add_material,
    block,
    cite,
    concept,
    concepts,
    settle,
)
from tests.knowledge.test_ingest_pipeline import NOTES_OK, run_ingest, service_for


def fragment(seg: int, text: str) -> Fragment:
    return Fragment(seg=seg, start_ms=None, end_ms=None, page=None, text=text)


def said(text: str, *quotes: tuple[int, str]) -> CheckedBlock:
    return CheckedBlock("from_source", text, tuple(seg for seg, _quote in quotes), quotes=quotes)


def draft(title: str, *texts: str, related: list[str] | None = None, seg: int = 1) -> ConceptDraft:
    return ConceptDraft(title, None, blocks=[said(text, (seg, "quote")) for text in texts],
                        related=related or [])


def asking(answer: Callable[[str], dict[str, Any]]) -> tuple[Any, list[str]]:
    prompts: list[str] = []

    async def ask(_instructions: str, prompt: str, _schema: dict[str, Any]) -> str:
        prompts.append(prompt)
        return json.dumps(answer(prompt))

    return ask, prompts


# -- support ---------------------------------------------------------------------


def test_a_passage_has_the_neighbours_of_a_short_fragment() -> None:
    fragments = [fragment(number, f"Мысль номер {number}.") for number in range(1, 8)]
    passage = Passages(fragments).of(said("x", (4, "Мысль номер 4.")))
    assert passage.splitlines() == [f"Мысль номер {number}." for number in range(2, 7)]
    far = Passages(fragments).of(said("x", (1, "Мысль номер 1."), (7, "Мысль номер 7.")))
    assert far.splitlines() == ["Мысль номер 1.", "Мысль номер 2.", "Мысль номер 3.", "…",
                                "Мысль номер 5.", "Мысль номер 6.", "Мысль номер 7."]


def test_a_long_neighbour_gives_the_side_next_to_the_cited_fragment() -> None:
    long = "начало " + "x" * MAX_FRAGMENT_CHARS + " конец"
    passage = Passages([fragment(1, long), fragment(2, "Он растёт."), fragment(3, long)]).of(
        said("x", (2, "Он растёт.")))
    before, after = passage.split("Он растёт.")
    assert "конец" in before and "начало" not in before and "начало" in after and "конец" not in after


def test_a_long_fragment_is_cut_around_every_quote() -> None:
    text = "a" * 3000 + " первая цитата " + "b" * 3000 + " вторая цитата " + "c" * 3000
    passage = Passages([fragment(1, text)]).of(
        said("x", (1, "первая цитата"), (1, "вторая цитата"), (1, "Цитата  с другими пробелами")))
    assert all(quote in passage
               for quote in ("первая цитата", "вторая цитата", "Цитата  с другими пробелами"))
    assert len(passage) < 2 * MAX_FRAGMENT_CHARS


async def test_only_the_agent_can_reject_a_statement() -> None:
    """The layer accepts by itself; what it refuses or doubts is read again by the writing agent."""
    claims = [Claim("p", name) for name in ("yes", "no", "doubt", "wrong no")]

    def layer(question: Question) -> Answer:
        assert isinstance(question, YesNoQuestion)
        if "\nyes\n" in question.state:
            return YesNoAnswer(0.98)
        return Undecided("unsure") if "\ndoubt\n" in question.state else YesNoAnswer(0.05)

    ask, prompts = asking(lambda _prompt: {"statements": [
        {"item": 1, "supported": False}, {"item": 2, "supported": False}, {"item": 3, "supported": True}]})
    assert await judge(claims, FakeDecisions(layer), ask) == [True, False, False, True]
    assert len(prompts) == 1 and "1. no\n2. doubt\n3. wrong no" in prompts[0]


async def test_the_journal_says_why_questions_went_to_the_wiki_model() -> None:
    def layer(question: Question) -> Answer:
        return YesNoAnswer(0.99) if "\nyes\n" in question.state else Undecided(
            "Not confident enough (53% < 70%); the writing model decides.")

    lines: list[str] = []

    async def log(line: str) -> None:
        lines.append(line)

    ask, _ = asking(lambda _prompt: {"statements": []})
    await judge([Claim("p", name) for name in ("yes", "a", "b")], FakeDecisions(layer), ask, log)
    assert len(lines) == 1 and "2 of 3 questions" in lines[0] and "Not confident enough" in lines[0]
    await place_concepts("m", [draft("A", "one"), draft("B", "two")], set(), choosing({}), ask, log)
    assert len(lines) == 2 and lines[1].startswith("Choosing pages: ") and "2 of 2" in lines[1]
    await judge([Claim("p", "yes")], FakeDecisions(layer), ask, log)
    await judge([Claim("p", "a")], None, ask, log)  # no decision model chosen: nothing to explain
    assert len(lines) == 2


async def test_without_any_usable_answer_a_statement_stays_unchecked() -> None:
    ask, prompts = asking(lambda _prompt: {"something": "else"})
    assert await judge([Claim("p", "one")], None, ask) == [None]
    refusing = FakeDecisions(lambda _question: YesNoAnswer(0.01))
    assert await judge([Claim("p", "one")], refusing, ask) == [None]
    assert await judge([], None, ask) == [] and len(prompts) == 2


def test_a_passage_is_sent_once_for_all_its_statements() -> None:
    prompt = support_prompt([
        Claim("the passage", "one"), Claim("other", "two"), Claim("the passage", "three")])
    assert prompt.count("the passage") == 1 and "1. one\n3. three" in prompt


# -- selection -------------------------------------------------------------------


def choosing(answers: dict[str, str], parent: str | None = None) -> FakeDecisions:
    """The layer's place per concept title; ``parent`` answers which page a detail belongs to."""
    def answer(question: Question) -> Answer:
        assert isinstance(question, ChoiceQuestion)
        if tuple(question.options) != tuple(OPTIONS.values()):
            chosen = next((option for option in question.options if parent and parent in option), None)
            return ChoiceAnswer(chosen, {chosen: 1.0}, 1.0) if chosen else Undecided("unsure")
        title = re.findall(r"says about it\">\n(.+)", question.state)[0]
        place = answers.get(title)
        return Undecided("unsure") if place is None else ChoiceAnswer(
            OPTIONS[place], {OPTIONS[place]: 0.9}, 0.9)  # type: ignore[index]
    return FakeDecisions(answer)


async def test_the_layer_places_pages_and_details_and_the_agent_confirms_mentions() -> None:
    drafts = [draft("Кросс-валидация", "a", "b", "c"), draft("Размер k", "k = 5"), draft("Лес", "d", "e"),
              draft("Kaggle", "Назван как сайт.")]
    layer = choosing({"Размер k": "detail", "Лес": "page", "Kaggle": "mention"}, parent="Кросс-валидация")
    ask, prompts = asking(lambda _prompt: {"concepts": [{"item": 4, "choice": "mention", "of": 0}]})
    placed = await place_concepts("Лекция", drafts, set(), layer, ask)
    assert placed == [Placed("page"), Placed("detail", 0), Placed("page"), Placed("mention")]
    # Three statements are an explained concept: nobody is asked about it.
    assert not any("says about it\">\nКросс-валидация" in question.state for question in layer.questions)
    assert len(prompts) == 1 and "4. Kaggle" in prompts[0] and "\n2. Размер k" in prompts[0]


async def test_details_end_on_a_real_page_and_something_always_stays() -> None:
    drafts = [draft("A", "one"), draft("B", "two two"), draft("C", "three")]
    chain, _ = asking(lambda _prompt: {"concepts": [
        {"item": 1, "choice": "detail", "of": 2}, {"item": 2, "choice": "detail", "of": 3},
        {"item": 3, "choice": "page", "of": 0}]})
    assert await place_concepts("m", drafts, set(), None, chain) == [
        Placed("detail", 2), Placed("detail", 2), Placed("page")]
    circle, _ = asking(lambda _prompt: {"concepts": [
        {"item": 1, "choice": "detail", "of": 2}, {"item": 2, "choice": "detail", "of": 1},
        {"item": 3, "choice": "mention", "of": 0}]})
    assert "page" in {item.place for item in await place_concepts("m", drafts, set(), None, circle)}
    nothing, _ = asking(lambda _prompt: {"concepts": [
        {"item": item, "choice": "mention", "of": 0} for item in (1, 2, 3)]})
    placed = await place_concepts("m", drafts, set(), None, nothing)
    assert [item.place for item in placed] == ["mention", "page", "mention"]  # the fullest one


def test_the_agent_is_told_that_it_sees_only_the_title() -> None:
    """With the title labelled "material", a model called every concept of a lecture "only named" in one
    run of three (gpt-6-luna medium, 2026-12-23): the text it was shown explained nothing indeed."""
    prompt = selection_prompt("Лекция 4", [draft("Кросс-валидация", "Данные делят на k частей.")], [0])
    assert 'label="title of the material"' in prompt and 'label="material"' not in prompt
    assert "Of the material itself you see only the title" in " ".join(SELECTION_INSTRUCTIONS.split())


async def test_one_bad_answer_cannot_empty_a_material() -> None:
    """Measured with a real model: the same lecture was once judged well and once "all mentions"."""
    explained = "Данные делят на k частей, и каждая часть один раз служит проверочной. " * 3
    drafts = [draft("Кросс-валидация", explained), draft("Утечка данных", "Коротко.", "И ещё раз."),
              draft("Титаник", "Набор данных для домашней работы."), draft("Регуляризация", explained)]
    ask, _ = asking(lambda _prompt: {"concepts": [
        {"item": item, "choice": "mention", "of": 0} for item in (1, 2, 3, 4)]})
    placed = await place_concepts("m", drafts, set(), None, ask)
    assert [item.place for item in placed] == ["page", "page", "mention", "page"]


async def test_a_concept_that_has_a_page_already_is_not_asked_about() -> None:
    ask, prompts = asking(lambda _prompt: {"concepts": []})
    placed = await place_concepts("m", [draft("A", "one"), draft("B", "two")], {0, 1}, None, ask)
    assert placed == [Placed("page"), Placed("page")] and prompts == []


# -- drafts ----------------------------------------------------------------------


def test_the_original_is_not_repeated_in_the_title() -> None:
    written = ConceptDraft("Intrapersonal intelligence (внутриличностный интеллект)",
                           "Внутриличностный интеллект")
    assert written.title == "Intrapersonal intelligence"
    assert written.display_title == "Intrapersonal intelligence (Внутриличностный интеллект)"
    assert ConceptDraft("Функция (f(x))", "f(x)").display_title == "Функция (f(x))"
    assert ConceptDraft("Attention (NLP)", None).title == "Attention (NLP)"
    assert ConceptDraft("(entropy)", "entropy").title == "(entropy)"


def test_a_detail_keeps_its_name_only_where_the_statement_lacks_it() -> None:
    page = draft("Quality filter", "Removes weak documents.")
    detail = draft("Word length filter", "Removes 4.3% of tokens.", "The word length filter helps a little.",
                   related=["Quality filter", "Tokenisation"])
    detail.aliases.append("WLF")
    sized = draft("L2 regularisation", "It shrinks the weights by regularisation of their size.",
                  "L2-regularisation keeps the weights small.", "SGD with L2 regularisations.")
    other = draft("Regularisation", "Keeps a model simple.")
    other.take_detail(sized)
    assert [item.text for item in other.blocks[1:]] == [
        "L2 regularisation: It shrinks the weights by regularisation of their size.",
        "L2-regularisation keeps the weights small.", "SGD with L2 regularisations."]
    russian = draft("Метод", "Есть.")
    russian.take_detail(draft("Градиентный спуск", "Шаг градиентного спуска подбирают.", "Спуск идёт вниз."))
    assert [item.text for item in russian.blocks[1:]] == [
        "Шаг градиентного спуска подбирают.", "Градиентный спуск: Спуск идёт вниз."]
    assert page.take_detail(detail) == 0
    assert [item.text for item in page.blocks] == [
        "Removes weak documents.", "Word length filter: Removes 4.3% of tokens.",
        "The word length filter helps a little."]
    assert page.aliases == [] and page.related == ["Tokenisation"]


# -- the whole job ------------------------------------------------------------------


LECTURE = concepts(
    concept("Энтропия", "entropy", [
        block("from_source", "Мера беспорядка системы.", cite(1, "Энтропия — это мера беспорядка системы.")),
        block("from_source", "Всегда убывает.", cite(1, "Энтропия — это мера беспорядка системы.")),
    ]),
    concept("Температура", None, [
        block("from_source", "Показывает среднюю кинетическую энергию частиц.",
              cite(2, "Температура показывает среднюю кинетическую энергию частиц.")),
    ]),
    concept("Газ", None, [
        block("from_source", "Газ упомянут в примере.", cite(3, "энтропия газа тоже растёт")),
    ]),
)


def _supported(turn: AgentTurn) -> str:
    listed = re.findall(r"^(\d+)\. (.+)$", turn.messages[0].content, re.M)
    return json.dumps({"statements": [
        {"item": int(number), "supported": "убывает" not in text} for number, text in listed]})


def _placed(turn: AgentTurn) -> str:
    listed = re.findall(r"^(\d+)\. (.+)$", turn.messages[0].content, re.M)
    place = {"Температура": ("detail", 1), "Газ": ("mention", 0)}
    answers = [(int(number), *place.get(title, ("page", 0))) for number, title in listed]
    return json.dumps({"concepts": [{"item": item, "choice": choice, "of": of}
                                    for item, choice, of in answers]})


async def test_a_material_brings_only_supported_statements_and_explained_concepts(
        ready: KnowledgeService) -> None:
    material = add_material(ready, "Физика", "Лекция 8")
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[LECTURE],
                        answers={SUPPORT_SCHEMA_TITLE: [_supported], SELECTION_SCHEMA_TITLE: [_placed]})
    ingest = service_for(ready, wiki)
    job = ingest.job(await run_ingest(ingest, material))
    [page] = ready.pages(kind="concept")
    assert page.title == "Энтропия (entropy)"
    texts = [item.text for item in ready.page_repo.blocks(page.id) if item.kind == "from_source"]
    assert len(texts) == 2 and not any("убывает" in text for text in texts)
    assert any(text.startswith("Температура: Показывает среднюю") for text in texts)
    counted = {key: job.counters[key] for key in (
        "statements_checked", "statements_unsupported", "concepts_joined", "concepts_not_explained")}
    assert counted == {"statements_checked": 4, "statements_unsupported": 1, "concepts_joined": 1,
                       "concepts_not_explained": 1}
    journal = "\n".join(entry.message for entry in job.journal)
    assert "“Температура” → “Энтропия (entropy)”" in journal and "so no page: “Газ”" in journal
    assert "not supported 1" in journal
    assert "The source doesn't say this, so it was left out: “Энтропия (entropy): " in journal


async def test_a_detail_brings_only_what_its_new_page_does_not_say_yet(ready: KnowledgeService) -> None:
    def answer(question: Question) -> Answer:
        if isinstance(question, YesNoQuestion):
            return YesNoAnswer(0.01 if "убывает" in question.state else 0.99)
        return Undecided("not sure")

    material = add_material(ready, "Физика", "Лекция 8")
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[LECTURE],
                        answers={SUPPORT_SCHEMA_TITLE: [_supported], SELECTION_SCHEMA_TITLE: [_placed]})
    layer = FakeDecisions(answer)
    ingest = service_for(ready, wiki, decisions=layer)
    job = ingest.job(await run_ingest(ingest, material))
    assert "Мера беспорядка системы." in layer.questions[-1].state  # the page is what it is compared with
    assert "About “Температура”: Показывает среднюю" in layer.questions[-1].state
    [page] = ready.pages(kind="concept")
    texts = [item.text for item in ready.page_repo.blocks(page.id) if item.kind == "from_source"]
    assert len(texts) == 1 and "среднюю" not in texts[0]
    journal = "\n".join(entry.message for entry in job.journal)
    assert "“Температура” → “Энтропия (entropy)” (already said there)" in journal
    assert "already says this, so it wasn't added again: “Температура: Показывает среднюю" in journal


async def test_an_unusable_check_is_asked_again_on_retry_and_a_lost_concept_is_named(
        ready: KnowledgeService) -> None:
    def nothing_holds(turn: AgentTurn) -> str:
        listed = re.findall(r"^(\d+)\. (.+)$", turn.messages[0].content, re.M)
        return json.dumps({"statements": [{"item": int(number), "supported": "Газ" not in text}
                                          for number, text in listed]})

    material = add_material(ready, "Физика", "Лекция 8")
    wiki = ScriptedWiki(notes=[NOTES_OK] * 2, concepts=[LECTURE] * 2,
                        answers={SUPPORT_SCHEMA_TITLE: [lambda _turn: '{"answers": []}', nothing_holds],
                                 SELECTION_SCHEMA_TITLE: [_placed]})
    ingest = service_for(ready, wiki)
    first = ingest.job(await run_ingest(ingest, material))
    assert first.counters["statements_unchecked"] == 4
    second = ingest.job(await run_ingest(ingest, material))
    assert second.counters["statements_checked"] == 4
    journal = "\n".join(entry.message for entry in second.journal)
    assert "nothing written about them could be confirmed in the source: “Газ”." in journal
    assert second.counters["blocks_dropped"] == 1  # the statement, not its concept once more
    assert wiki_quality(ready).statements_checked == 4  # the same material again is not more material


def test_an_original_in_other_words_of_the_same_language_is_only_another_name() -> None:
    """DeepSeek gave the form a word has in the sentence as the source's own term (measured 2026-12-23)."""
    same = ConceptDraft("Скидка на второй заказ", "скидку на второй")
    assert (same.display_title, same.aliases) == ("Скидка на второй заказ", ["скидку на второй"])
    assert ConceptDraft("A/B-тестирование", "A/B-тест").original is None
    broad = ConceptDraft("Ядро клетки", "Ядро")
    names = broad.keys()
    assert match_key("Ядро") in names - broad.primary_keys()
    for title, original in (("Ранняя остановка", "early stopping"), ("L2-регуляризация", "L2"),
                            ("Мировоззрение", "Weltanschauung")):
        assert ConceptDraft(title, original).display_title == f"{title} ({original})"


def test_a_page_name_that_a_file_cannot_hold_is_made_to_fit() -> None:
    title = "Правило выбора скорости обучения для очень больших моделей при малом числе примеров"
    long = ConceptDraft(title, "learning rate selection rule for very large models with few examples")
    assert page_name(long) == title and long.original in long.all_aliases()
    longer = page_name(ConceptDraft(title + " и" + " очень" * 30, None))
    assert title.startswith(longer[:60]) and len(longer.encode()) <= 200
    assert (page_name(ConceptDraft("C#", None)), page_name(ConceptDraft("C", None))) == ("C♯", "C")
    assert file_name("# Заголовок") == "Заголовок"
    with pytest.raises(NameRejected):
        page_name(ConceptDraft("???", None))


def test_statement_numbers_of_the_prompt_do_not_reach_the_wiki() -> None:
    text = "Аугментацию добавляют первой [4], а затухание весов после неё [8, 15]."
    assert without_numbers(text, {4, 8, 15}) == "Аугментацию добавляют первой, а затухание весов после неё."
    interval = "Вероятность лежит в отрезке [0, 1], шаг [3]."
    assert without_numbers(interval, {1, 4}) == interval
    assert without_numbers("Шаг назад[4][8].", {4, 8}) == "Шаг назад."


@pytest.mark.parametrize("text", ["The loss uses x[1] and W2[1][2].", "Выход f[1] сети растёт.",
                                  "Порог $a [1]$ задан.", "Берут `row [2]` таблицы.", "(a + b)[1] is last."])
def test_an_index_in_a_formula_is_not_a_statement_number(text: str) -> None:
    assert without_numbers(text, {1, 2}) == text


def test_a_slash_in_a_name_becomes_a_hyphen() -> None:
    assert [file_name(title) for title in ("A/B-тест", "TCP/IP", "Что это?", "a / b")] == [
        "A-B-тест", "TCP-IP", "Что это", "a b"]


async def test_a_repeated_run_does_not_ask_the_same_checks_again(ready: KnowledgeService) -> None:
    """The checks are kept with the concepts, so Continue after a stop doesn't pay for them twice."""
    material = add_material(ready, "Физика", "Лекция 8")
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[LECTURE],
                        models=[ModelOption("gpt-test", "Test", ("low",), "low")],
                        answers={SUPPORT_SCHEMA_TITLE: [_supported], SELECTION_SCHEMA_TITLE: [_placed]})
    ingest = service_for(ready, wiki)
    ingest.update_settings(engine="codex", model="gpt-test")
    for _run in range(2):
        await run_ingest(ingest, material)
        assert len(wiki.turns(SUPPORT_SCHEMA_TITLE)) == len(wiki.turns(SELECTION_SCHEMA_TITLE)) == 1
        assert [page.title for page in ready.pages(kind="concept")] == ["Энтропия (entropy)"]


async def test_the_app_counts_what_the_checks_left_out_and_what_the_user_corrected(
        kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    empty = (await kb_client.get("/kb/wiki/paper/quality")).json()
    assert set(empty.values()) == {0}
    material = add_material(runtime.kb, "Физика", "Лекция 8")
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[LECTURE], answers={
        SUPPORT_SCHEMA_TITLE: [_supported],
        SELECTION_SCHEMA_TITLE: [json.dumps({"concepts": [{"item": 3, "choice": "mention", "of": 0}]})]})
    runtime.kb_ingest.engines = lambda _engine: wiki.engine
    runtime.kb_ingest.detector = PatternDetector()
    await run_ingest(runtime.kb_ingest, material)
    await settle(lambda: not runtime.kb_wiki.busy and not runtime.kb_ingest.active_jobs())
    first, second = runtime.kb.pages(kind="concept")
    own = next(item for item in runtime.kb.page_repo.blocks(first.id) if item.kind == "from_source")
    await kb_client.put(f"/kb/wiki/pages/{first.id}/blocks/{own.block_id}", json={"text": "Моими словами."})
    counted = (await kb_client.get("/kb/wiki/paper/quality")).json()
    assert counted == {
        "statements_checked": 4, "statements_unsupported": 1, "concepts_joined": 0,
        "concepts_not_explained": 1, "concepts": 2, "concepts_one_statement": 2, "concepts_edited": 1,
        "concepts_deleted": 0}
    await kb_client.delete(f"/kb/wiki/pages/{second.id}")
    after = (await kb_client.get("/kb/wiki/paper/quality")).json()
    assert (after["concepts"], after["concepts_deleted"]) == (1, 1)


@pytest.mark.parametrize("repeat", [False, True])
async def test_the_check_sees_negation_before_a_normalised_quote(
    ready: KnowledgeService, repeat: bool,
) -> None:
    from skaz.knowledge.markdown.source import FragmentInput

    quote = "вес зачёта составляет 70 процентов"
    gap = "фон " * 650
    prefix = gap + (quote + ". " + gap if repeat else "")
    text = prefix + "Неверно, что вес зачёта\n  составляет 70 процентов."
    mid = add_material(ready, "Курс", "Лекция", [FragmentInput(text=text)], "text")
    answer = concepts(concept("Зачёт", None, [block("from_source", "Вес 70 процентов.", cite(1, quote))]))
    wiki = ScriptedWiki(concepts=[answer])
    ingest = service_for(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    await run_ingest(ingest, mid)
    [check] = wiki.turns(SUPPORT_SCHEMA_TITLE)
    passage = check.messages[0].content
    assert "Неверно, что" in passage
    assert passage.count("процентов") == 2 + int(repeat)
    assert len(passage) < len(text)


@pytest.mark.parametrize("votes", [[False, True], [True, False, True]])
async def test_conflicting_support_is_unchecked_without_another_call(
    ready: KnowledgeService, votes: list[bool],
) -> None:
    mid = add_material(ready, "Курс", "Лекция", kind="text")
    replies = [{"item": 1, "supported": value} for value in votes]
    replies.extend([{"item": 2, "supported": True}] * 2)
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[LECTURE],
                        answers={SUPPORT_SCHEMA_TITLE: [json.dumps({"statements": replies})]})
    ingest = service_for(ready, wiki)
    job = ingest.job(await run_ingest(ingest, mid))
    assert job.counters["statements_checked"] == 1 and job.counters["statements_unchecked"] == 3
    assert job.counters["statements_unsupported"] == 0
    assert len(wiki.turns(SUPPORT_SCHEMA_TITLE)) == 1


@pytest.mark.parametrize("first", [True, False])
@pytest.mark.parametrize("reason", ["quote", "support"])
async def test_a_rejected_draft_cannot_donate_its_names(
    ready: KnowledgeService, first: bool, reason: str,
) -> None:
    mid = add_material(ready, "Курс", "Лекция", kind="text")
    good = concept("Энтропия", None, [block("from_source", "Мера беспорядка.", cite(1, "мера беспорядка"))])
    quote = "этого в лекции нет" if reason == "quote" else "мера беспорядка системы"
    bad = concept("Ошибка", None, [block("from_source", "Всегда убывает.", cite(1, quote)),
                                   block("explanation", "Лишнее пояснение.")],
                  aliases=["Энтропия", "Чужое имя"])
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[concepts(bad, good) if first else concepts(good, bad)],
                        answers={SUPPORT_SCHEMA_TITLE: [_supported]})
    ingest = service_for(ready, wiki)
    await run_ingest(ingest, mid)
    [page] = ready.pages(kind="concept")
    assert page.title == "Энтропия"
    assert not {"Чужое имя", "Ошибка"}.intersection(page.aliases)
    assert "Лишнее пояснение." not in (ready.library_root / page.rel_path).read_text()


async def test_notes_do_not_replace_the_last_full_quality_counters(ready: KnowledgeService) -> None:
    from .ingest_support import wait_finished

    mid = add_material(ready, "Курс", "Лекция", kind="text")
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[LECTURE, LECTURE], matches=[1] * 4,
                        answers={SUPPORT_SCHEMA_TITLE: ['{"statements":[]}', _supported]})
    ingest = service_for(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    await run_ingest(ingest, mid)
    refresh = await ingest.request_ingest(mid, kind="refresh")
    assert (await wait_finished(ingest, refresh.id)).state == "done"
    before = wiki_quality(ready)
    assert (before.statements_checked, before.statements_unsupported) == (4, 1)
    job = await ingest.request_notes(mid)
    assert (await wait_finished(ingest, job.id)).state == "done"
    assert wiki_quality(ready) == before


def test_an_empty_donor_cannot_change_the_name_of_a_matched_page() -> None:
    kept = ConceptDraft("Энтропия", None, blocks=[CheckedBlock("from_source", "Мера беспорядка.", (1,))])
    empty = ConceptDraft("Ошибка", "error", aliases=["Чужое имя"],
                         blocks=[CheckedBlock("explanation", "Лишнее пояснение.", ())])
    kept.absorb(empty)
    assert kept.all_aliases() == ["Энтропия"]
    assert len(kept.blocks) == 1
