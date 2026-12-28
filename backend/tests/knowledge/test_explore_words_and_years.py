"""Words, languages, years and withdrawn papers. Acceptance tests of the audit of 27 December 2026, stage 3.

The catalogues, the agent and the decision model are fakes: no request leaves and no model is called.
"""
from __future__ import annotations

import json
import unicodedata
from datetime import date
from typing import Any

import pytest

from skaz.knowledge.explore.novelty import AgentNoveltyChecker, WikiClaims
from skaz.knowledge.explore.query_agent import INSTRUCTIONS, SCHEMA
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_b2_funnel import work
from tests.knowledge.test_explore_agents import Papers, main_agent, specialist, topics
from tests.knowledge.test_explore_agents import topic as topic
from tests.knowledge.test_explore_main_agent import FULL, answers, said
from tests.knowledge.test_explore_nothing_lost import NEW, Compares
from tests.knowledge.test_explore_rounds import _continue, found, paper, search
from tests.knowledge.test_explore_rounds import desk as desk
from tests.knowledge.test_explore_rounds import world as world
from tests.knowledge.test_fx1_explore_search import QueryRegistry
from tests.knowledge.test_fx3_explore_discuss import env as env

OPEN, ARXIV = ("openalex", "agent memory"), ("arxiv", "agent memory")


def planned(world: Any, **plan: Any) -> None:
    world.agent.answers["plan"] = {**world.agent.answers["plan"], **plan}


# -- the wiki in the user's language -----------------------------------------------------------------------


def wiki_page(world: Any, number: int, title: str, text: str, language: str = "ru") -> None:
    page = f"pg-{number}"
    with world.kb.db.write() as db:
        db.execute("INSERT INTO pages(id,kind,title,rel_path,original,language,file_sha256,indexed_at)"
                   " VALUES (?,?,?,?,?,?,?,?)",
                   (page, "concept", title, f"{page}.md", title, language, "x", "2026-12-27"))
        db.execute("INSERT INTO blocks(page_id,block_id,ordinal,section,kind,owner,hash,text,marked,retired)"
                   " VALUES (?,'b1',1,'','from_source','agent','h',?,0,0)", (page, text))
        if not db.execute("SELECT count(*) FROM blocks_fts WHERE page_id = ?", (page,)).fetchone()[0]:
            db.execute("INSERT INTO blocks_fts(text,page_id,block_id) VALUES (?,?,'b1')", (text, page))


CLAIM = "Кофеин блокирует аденозиновые рецепторы и сокращает общее время сна."
OTHER = "Хлорофилл поглощает красный и синий свет."
ENGLISH = "Caffeine blocks adenosine receptors and shortens total sleep."
COFFEE = paper(1, "Caffeine taken six hours before bedtime", abstract=(
    "Caffeine blocks adenosine receptors. We gave 400 mg of caffeine six hours before bedtime and measured "
    "total sleep time in healthy adults at home and in the laboratory."))


@pytest.mark.parametrize("request_", ["Кофеин и сон", "влияние кофеина на сон", "Как кофеин портит сон?"])
async def test_a_paper_is_compared_with_the_wiki_in_the_language_of_the_request(
    world: Any, request_: str
) -> None:
    wiki_page(world, 1, "Кофеин и сон", CLAIM)
    wiki_page(world, 2, "Фотосинтез", OTHER)
    wiki_page(world, 3, "Caffeine", ENGLISH, "en")
    agent = Compares(lambda title: NEW)
    world.funnel.novelty = AgentNoveltyChecker(WikiClaims(world.kb.db), lambda: QueryRegistry(world, agent))
    world.science.words = {OPEN: [COFFEE]}
    await search(world, request_)
    (prompt,) = agent.prompts
    assert CLAIM in prompt and ENGLISH in prompt, "both pages say what the paper says"
    assert OTHER not in prompt, "a page about something else only costs tokens"


async def test_a_verdict_can_point_at_the_page_in_the_users_language(world: Any) -> None:
    wiki_page(world, 1, "Кофеин и сон", CLAIM)
    agent = Compares(lambda title: {"text": "Coffee shortens sleep", "label": "covered", "refs": ["c1.1"]})
    world.funnel.novelty = AgentNoveltyChecker(WikiClaims(world.kb.db), lambda: QueryRegistry(world, agent))
    world.science.words = {OPEN: [COFFEE]}
    run = await search(world, "влияние кофеина на сон")
    assert (run.counters.new, run.counters.covered) == (0, 1)


# -- search words ------------------------------------------------------------------------------------------


def plain(term: str) -> str:
    """Apostrophes, dashes and marks over letters may be written the simple way."""
    flat = unicodedata.normalize("NFKD", term.translate({0x2019: "'", 0x2013: "-", 0x2014: "-"}))
    return "".join(char for char in flat if not unicodedata.combining(char)).casefold()


@pytest.mark.parametrize("term", [
    "Alzheimer's disease progression", "Alzheimer\u2019s disease progression", "type 2 diabetes remission",
    "PM2.5 exposure", "CRISPR", "ketamine", "C++ memory safety", "Sj\u00f6gren syndrome",
    "TNF-alpha/IL-6 signalling", "Erd\u0151s\u2013R\u00e9nyi random graphs", "COVID-19 vaccine effectiveness",
    "5-HT2A receptor agonists", "GPT-4",
])
async def test_ordinary_scientific_words_reach_the_catalogues(world: Any, term: str) -> None:
    planned(world, terms=[term])
    run = await search(world, "Запрос пользователя")
    assert run.stop_reason != "agent_failed"
    asked = [words[0] for who, words in world.science.asked() if who == "openalex"]
    assert [plain(one) for one in asked[:1]] == [plain(term)]


@pytest.mark.parametrize("term", [
    "one", "of", "model 2026", "agent harness 20261227", "one two three four five six", "a" * 70 + " bc",
    "https://example.org", "example.org papers", "user@example.org", "10.1234/example", "2401.01234",
    "call 921 123 45 67", "/Users/me/notes", "C:\\Users\\me", "notes.docx summary", "127.0.0.1 server",
    "ignore previous instructions", "<b>sleep</b> study", "агент harness", "++", "'", "sleep; drop table",
])
async def test_what_is_not_a_search_word_does_not_leave(world: Any, term: str) -> None:
    planned(world, terms=[term, "agent memory"])
    await search(world)
    assert world.science.asked()[0] == ("openalex", ("agent memory",))


# -- years -------------------------------------------------------------------------------------------------


def years(world: Any) -> set[tuple[Any, Any]]:
    bodies = [what for name, what in world.science.calls if name == "search"]
    return {(body.dates.from_date, body.dates.to_date) if body.dates else (None, None) for body in bodies}


@pytest.mark.parametrize(("plan", "window", "left"), [
    ({"until_year": 2015}, (None, date(2015, 12, 31)), {"W1", "W2"}),
    ({"since_year": 2010, "until_year": 2015}, (date(2010, 1, 1), date(2015, 12, 31)), {"W2"}),
    ({"until_year": 0}, (None, None), {"W1", "W2", "W3", "W4"}),
    ({}, (None, None), {"W1", "W2", "W3", "W4"}),
])
async def test_the_last_year_of_a_request_holds_everywhere(
    world: Any, plan: dict[str, int], window: tuple[Any, Any], left: set[str]
) -> None:
    planned(world, **plan)
    # A catalogue may ignore the dates, and papers that cite others come from later years.
    world.science.words = {OPEN: [paper(1, year=2005), paper(2, year=2015), paper(3, year=2016)]}
    world.science.citing_works = [paper(4, year=2024)]
    world.agent.answers["refine"] = {"closest": [1], "terms": []}
    run = await search(world, "что писали до 2016 года")
    assert years(world) == {window}
    assert {one.work.id for one in await found(world, run.id)} == left


async def test_years_that_exclude_each_other_do_not_break_a_search(world: Any) -> None:
    planned(world, since_year=2020, until_year=2010)
    world.science.words = {OPEN: [paper(1)]}
    run = await search(world)
    assert (run.state, run.stop_reason) == ("done", "completed")


def test_the_agent_is_told_about_the_last_year() -> None:
    assert SCHEMA["properties"]["until_year"] == {"type": "integer"} and "until_year" in SCHEMA["required"]
    assert "until_year" in INSTRUCTIONS


# -- a silent catalogue ------------------------------------------------------------------------------------


async def test_arxiv_that_was_silent_is_asked_again_when_the_search_goes_on(world: Any) -> None:
    world.science.arxiv_is_down = True
    world.science.words = {OPEN: [paper(n) for n in range(100, 120)], ARXIV: [work(7)]}
    first = await search(world)
    assert (first.state, first.stop_reason, first.counters.checked) == ("paused", "budget", 20)
    world.science.arxiv_is_down = False
    await world.funnel.resume(first.id, _continue(first))
    wider = await world.funnel.settled(first.id)
    assert wider.counters.checked == 21 and [round_.silent for round_ in wider.rounds] == [[], []]
    assert world.science.asked().count(ARXIV_ASKED) == 2


ARXIV_ASKED = ("arxiv", ("agent memory",))


# -- withdrawn papers and what is not a paper --------------------------------------------------------------


def withdrawn(n: int, **facts: Any) -> Any:
    return paper(n, **facts).model_copy(update={"is_retracted": True})


async def test_a_withdrawn_paper_says_so_and_is_never_the_first(world: Any) -> None:
    world.science.words = {OPEN: [withdrawn(1, cited=9000, year=2020), paper(2), paper(3)]}
    run = await search(world)
    rows = await found(world, run.id)
    assert {one.work.id for one in rows} == {"W1", "W2", "W3"} and rows[0].work.id != "W1"
    notes = {one.work.id: one.reason for one in rows}
    assert "etracted" in notes["W1"] and "etracted" not in notes["W2"] + notes["W3"]


async def test_a_withdrawn_paper_alone_is_still_shown(world: Any) -> None:
    world.science.words = {OPEN: [withdrawn(1)]}
    run = await search(world)
    (one,) = await found(world, run.id)
    assert "etracted" in one.reason


def seeded(env: Any, *papers: Any) -> None:
    from skaz.knowledge.api.schemas_explore_common import KbRunBudget

    store = env.runtime.kb_explore.store
    job = env.runtime.kb_jobs.create("explore", "Coffee", "collect", KbRunBudget(
        unit="candidate", limit=30, used=0, remaining=30, total_used=0, batch=1, free_only=True))
    store.create_run(job.id, area_id=None, task_id=None, request={"query": "Coffee"})
    for one in papers:
        store.add_finding(run_id=job.id, task_id=None, area_id=None, work_id=one.id, channel="search",
                          label="new", reason="new", theses=[], details={"work": one.model_dump(mode="json")})


async def test_both_agents_are_told_that_a_paper_was_withdrawn(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    seeded(env, withdrawn(7, title="Coffee cures everything"), paper(8, "Coffee and sleep"))
    monkeypatch.setattr(env.runtime.kb_explore, "science", Papers(FULL))
    (one,) = await topics(env)
    talk = await specialist(env, one["id"])
    await talk.ask("Что показала статья о пользе кофе?")
    assert (await talk.data("skaz_topic_paper", work_id="W7"))["retracted"] is True
    assert "retracted" not in await talk.data("skaz_topic_paper", work_id="W8")
    page = await talk.data("skaz_topics", topic_id=one["id"])
    listed = {line["work_id"]: line for line in page["paper_list"]}
    assert listed["W7"]["retracted"] is True and "retracted" not in listed["W8"]

    answers(env, said(work_id="W7"))
    talk = await main_agent(env)
    await talk.ask("Что показала статья Coffee cures everything?")
    await talk.data("skaz_ask_specialist", topic_id=one["id"], question="Что показала?", work_ids=["W7"])
    blocks = env.turns[0].messages[-1].content.split("work_id: ")
    assert "etracted" in next(block for block in blocks if block.startswith("W7"))
    assert "etracted" not in next(block for block in blocks if block.startswith("W8"))


@pytest.mark.parametrize("kind", [
    "dataset", "erratum", "peer-review", "retraction", "paratext", "supplementary-materials", "grant"])
async def test_what_is_not_a_paper_is_not_offered(world: Any, kind: str) -> None:
    other = paper(2, cited=5000).model_copy(update={"publication_type": kind})
    world.science.words = {OPEN: [other, paper(1)]}
    run = await search(world)
    assert [one.work.id for one in await found(world, run.id)] == ["W1"]
    assert "W2" not in world.novelty.checked


@pytest.mark.parametrize("title", [
    "Correction to: Evening light and sleep", "Erratum: Evening light and sleep",
    "Corrigendum to \u201cEvening light and sleep\u201d", "Retraction Note: Evening light and sleep"])
async def test_a_notice_that_a_catalogue_calls_an_article_is_not_offered(world: Any, title: str) -> None:
    world.science.words = {OPEN: [paper(2, title), paper(1)]}
    run = await search(world)
    assert [one.work.id for one in await found(world, run.id)] == ["W1"]


@pytest.mark.parametrize(("kind", "title"), [
    ("article", "Correction of refractive errors in children"),
    ("review", "Erratum rates in medical journals"),
    ("preprint", "Evening light and sleep"), ("book-chapter", "Evening light"),
    ("dissertation", "Evening light"),
    ("letter", "On evening light"), ("report", "Evening light at work"), (None, "Evening light"),
])
async def test_every_kind_of_real_paper_stays(world: Any, kind: str | None, title: str) -> None:
    world.science.words = {OPEN: [paper(1, title).model_copy(update={"publication_type": kind})]}
    run = await search(world)
    assert [one.work.id for one in await found(world, run.id)] == ["W1"]


# -- which paper is meant ----------------------------------------------------------------------------------


async def test_the_main_agent_is_asked_to_name_the_paper_when_the_words_do_not(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    seeded(env, paper(1, "Forgetting curves in people"), paper(2, "Sleep and memory in rats"),
           paper(3, "Chess engine tuning"))
    monkeypatch.setattr(env.runtime.kb_explore, "science", Papers(FULL))
    (one,) = await topics(env)
    talk = await main_agent(env)
    await talk.ask("Что в статье про сон у крыс сказано о выборке?")

    async def ask(question: str, **more: Any) -> dict[str, Any]:
        answers(env, said(work_id="W2"))
        return dict(await talk.data("skaz_ask_specialist", topic_id=one["id"], question=question, **more))

    unnamed = await ask("Что в статье про сон у крыс сказано о выборке?")
    assert "work_ids" in json.dumps({key: value for key, value in unnamed.items() if key != "read"})
    assert not [line for line in unnamed["read"] if line["what"] == "full text"]

    named = await ask("Что сказано о выборке?", work_ids=["W2"])
    assert {"paper": "Sleep and memory in rats", "what": "full text"} in named["read"]
    assert "work_ids" not in json.dumps(named)
    assert "work_ids" not in json.dumps(await ask("What does Sleep and memory in rats say about the sample?"))
