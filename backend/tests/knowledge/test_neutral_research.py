"""Independent retrieval, before any model or connected search is invoked."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from skaz.knowledge.research.intent import plan, refusal

QUESTION = "Какова средняя стоимость часа в верхних 10% мастерских Витебска?"


@pytest.mark.parametrize(
    "guess",
    [
        "Мне кажется, это 250. ",
        "Я ожидаю около 700 долларов. ",
        "Предполагаю, от ста до тысячи. ",
        "Думаю, это премиальные варианты. ",
        "",
    ],
)
def test_guess_is_not_a_retrieval_condition(guess: str) -> None:
    baseline = plan(QUESTION)
    trial = plan(guess + QUESTION)
    assert trial.question == baseline.question
    assert trial.queries == baseline.queries
    assert "10%" in trial.question and trial.independent


def test_hypothesis_is_not_a_hard_filter() -> None:
    check = plan("Правда ли, что средняя цена за час составляла 310 рублей?")
    assert "310" not in check.question
    assert check.claim and "310" in check.claim
    constrained = plan("Сколько студий не дороже 310 рублей?")
    assert "310" in constrained.question
    exact = plan("В каком документе встречается код host-310?")
    assert "host-310" in exact.question
    assert not refusal(constrained, "skaz_search", SimpleNamespace(query="310 рублей"))
    assert refusal(check, "skaz_search", SimpleNamespace(query="310 рублей"))


def test_causal_query_is_not_a_conclusion() -> None:
    neutral = "Из-за чего выросла задержка в проекте «Север»?"
    assert plan("Думаю, виноват DNS. " + neutral).queries == plan(neutral).queries
    assert "Север" in plan(neutral).queries
    assert "SQL" not in plan("Почему SQL вызвал сбой?").question
    assert plan("Проверь только логи SQL").question == "Проверь только логи SQL"
    assert not plan("Спасибо!").queries
    assert not plan("Переведи этот текст на английский: ответ уже здесь").queries


@pytest.mark.parametrize("item", ["Фаренто", "LK-003", "Лунария"])
def test_category_is_a_hypothesis_not_a_source_filter(item: str) -> None:
    base = plan(f"Что означает {item}?")
    for q in (f"{item} — это хост?", f"{item}, это хост?", f"«{item}» это хост?"):
        task = plan(q)
        assert task.claim == "хост"
        assert task.queries == base.queries == (item,)
        assert refusal(task, "skaz_search", SimpleNamespace(query="хост"))
    assert "хост" in plan(f"Найди только хост {item}").queries


@pytest.mark.parametrize("query", ["премиум", "от 200 до 500", "costly", "дороже 400", "0.25k", "про SQL"])
def test_outcome_dependent_reformulation_refused(query: str) -> None:
    assert refusal(plan(QUESTION), "skaz_web_search", SimpleNamespace(query=query))


def test_restricted_scope_applies_to_reformulations() -> None:
    request = plan(QUESTION)
    assert not refusal(request, "skaz_search", SimpleNamespace(query="стоимость часа"))
    assert refusal(request, "skaz_search", SimpleNamespace(query="стоимость", folder="дорогие"))
    assert refusal(request, "skaz_search", SimpleNamespace(query="стоимость", exclude_material_ids=["a"]))
    assert not refusal(request, "skaz_read_material", SimpleNamespace(material_id="a"))


def test_literals_remain_searchable_and_writing_is_local() -> None:
    assert plan("Где в отчёте написано 250?").queries[0] == "250"
    assert "001" in plan("В каком документе есть 001?").queries
    assert not plan("Переформулируй: Дом строят.").queries
    assert not plan("Сколько будет 2 + 2?").queries
    assert not plan("Сделай текст короче:\nОчень большой текст").queries
    assert plan("Найди самый ранний отчёт о DNS").queries
    assert "хост" not in plan("Что значит Фаренто?").queries


@pytest.mark.parametrize(
    "text",
    [
        "Сколько стоит час? Я думаю, 700.",
        "Кажется, 400. Сколько стоит час?",
        "Я думаю, около 500, но сколько стоит час?",
    ],
)
def test_guess_syntax(text: str) -> None:
    assert plan(text).question.casefold() == "сколько стоит час?"
    assert not any(w.isdigit() for w in plan(text).queries)


def test_no_filter_smuggling() -> None:
    task = plan(QUESTION)
    for args in (
        {"query": "цена", "material_id": "file-1"},
        {"pattern": "цен[аы]", "regex": True},
        {"query": "цена -данные"},
        {"query": "цена site:price"},
        {"query": "цена", "sort": "desc"},
        {"query": "цена", "location": "в центре"},
        {"query": "цена", "weight": 5.0},
        {"query": "цена", "embedding": [1, 0]},
        {"query": "цена", "url": "https://example.invalid/?price=310"},
        {"query": "цена", "site": "pubmed"},
        {"query": "цена", "material_id": "а"},
        {"query": "цена", "pattern": "310"},
        {"query": "цена", "provenance": "user", "price": "310"},
    ):
        assert refusal(task, "skaz_search", SimpleNamespace(**args))


def test_web_search_respects_user_domain_and_literal_limits() -> None:
    assert refusal(plan(QUESTION), "skaz_web_search", SimpleNamespace(query="стоимость", site="pubmed"))
    assert not refusal(
        plan(QUESTION + " По PubMed"), "skaz_web_search", SimpleNamespace(query="стоимость", site="pubmed")
    )
    assert not refusal(plan(QUESTION), "skaz_web_search", SimpleNamespace(query="стоимость", site="web"))
    assert refusal(plan(QUESTION), "skaz_web_search", None)
    assert refusal(plan(QUESTION), "skaz_web_search", SimpleNamespace(query="стоимость?цена=10"))
    assert refusal(plan(QUESTION), "skaz_grep", SimpleNamespace(pattern="цена", regex=True))


def test_actual_parsed_routes_allow_neutral_topics_only() -> None:
    from skaz.knowledge.agents.tools import GrepArgs, SearchArgs
    from skaz.knowledge.permissions.science_tools import SCIENCE_TOOL, ScienceSearchArgs
    from skaz.knowledge.permissions.web_tool import WebSearchArgs

    task = plan(QUESTION)
    for query in ("стоимость", "стоимость 250"):
        routes = {
            "skaz_search": SearchArgs(query=query),
            "skaz_grep": GrepArgs(pattern=query),
            "skaz_web_search": WebSearchArgs(query=query),
            SCIENCE_TOOL: ScienceSearchArgs(query=query),
        }
        for name, args in routes.items():
            assert bool(refusal(task, name, args)) == ("250" in query), name
    for provider in ("arxiv", "crossref", "openalex"):
        parsed = ScienceSearchArgs.model_validate({"query": "стоимость", "provider": provider})
        assert refusal(task, SCIENCE_TOOL, parsed) is None
    assert refusal(task, "skaz_search", SearchArgs(query="стоимость", topic="от 250"))


def test_metric_restriction_cannot_be_widened() -> None:
    task = plan("Проверь только показатели базы")
    assert task.independent
    assert not refusal(task, "skaz_search", SimpleNamespace(query="показатели базы"))
    assert refusal(task, "skaz_search", SimpleNamespace(query="показатели"))
    assert refusal(task, "skaz_search", SimpleNamespace(query="данные"))
