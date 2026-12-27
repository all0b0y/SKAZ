"""Explore, part 6: rounds of a search, the order of its papers, repeats, portions and corrections.

The catalogues, the agent and the decision model are fakes: no request leaves and no model is called.
"""
from __future__ import annotations

import asyncio
import json
from collections.abc import Mapping, Sequence
from datetime import date
from types import SimpleNamespace
from typing import Any

import pytest

from skaz.knowledge.api.schemas_explore import KbFinding, KbFunnelStart, KbSearchCorrection
from skaz.knowledge.api.schemas_science import KbScienceLocation, KbScienceSearch, KbScienceWork
from skaz.knowledge.api.schemas_topics import KbTopicNoteCreate
from skaz.knowledge.decisions.local import LOCAL_MODELS
from skaz.knowledge.decisions.policy import apply_thresholds
from skaz.knowledge.decisions.protocol import ChoiceAnswer, Undecided
from skaz.knowledge.decisions.service import CLOUD_THRESHOLDS
from skaz.knowledge.decisions.subscription import prompt, read_answer
from skaz.knowledge.errors import KnowledgeError
from skaz.knowledge.explore.order import Liked, taste, weight, why_here
from skaz.knowledge.explore.service import _fit_of, _fit_question
from skaz.knowledge.explore.topics import TopicDesk
from skaz.knowledge.science.protocols import ScienceConsentRequired, ScienceDailyLimit, ScienceUnavailable
from tests.knowledge.test_b2_funnel import REAL_ABSTRACT, FakeScience, results, run_to_end, work
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_fx1_explore_search import QueryRegistry

TODAY = date(2026, 11, 10)


def paper(n: int, title: str | None = None, **facts: Any) -> KbScienceWork:
    """An OpenAlex work with a real id: citations are followed only for those."""
    made = work(n, title=title or f"A paper about subject number {n}", **{"abstract": REAL_ABSTRACT, **facts})
    return made.model_copy(update={"id": f"W{n}", "provider_id": f"W{n}"})


class Catalogues(FakeScience):
    """Answers by the words, the ids or the citations it is asked for."""

    def __init__(self) -> None:
        super().__init__()
        self.words: dict[tuple[str, str], list[KbScienceWork]] = {}
        self.by_id: dict[str, KbScienceWork] = {}
        self.arxiv_is_down = False
        #: What OpenAlex says instead of an answer, to words, ids and citations alike.
        self.refusal: Exception | None = None
        self.saved: list[KbScienceWork] = []
        self.store = SimpleNamespace(
            enabled=lambda: True, save_works=lambda works, now: self.saved.extend(works))

    async def search(self, body: KbScienceSearch, *, run_id: str | None = None) -> Any:
        self._check("search", body)
        if body.provider == "arxiv" and self.arxiv_is_down:
            raise ScienceUnavailable()
        if body.provider == "openalex" and self.refusal:
            raise self.refusal
        if body.payload.ids:
            return results([self.by_id[one] for one in body.payload.ids if one in self.by_id])
        return results(self.words.get((body.provider, body.payload.topics[0]), []))

    def asked(self) -> list[tuple[str, tuple[str, ...]]]:
        """Everything that left, in order: whom, and which words or ids."""
        out: list[tuple[str, tuple[str, ...]]] = []
        for name, what in self.calls:
            if name == "search":
                out.append((what.provider, tuple(what.payload.topics or what.payload.ids)))
            elif name == "citing":
                out.append(("citing", tuple(what[0])))
        return out


class Agent:
    """The user's chat agent: one answer for each kind of question."""

    id = "codex"

    def __init__(self, **answers: Mapping[str, Any]) -> None:
        self.answers = dict(answers)
        self.turns: list[Any] = []

    def prompts(self, name: str) -> list[str]:
        return [turn.messages[0].content for turn in self.turns if turn.run_id.startswith(name)]

    async def run(self, turn: Any) -> Any:
        from skaz.knowledge.agents.engine import Completed, TextDelta

        self.turns.append(turn)
        name = turn.run_id.rsplit("-", 1)[0].removeprefix("query-").removeprefix("same-")
        yield TextDelta(turn.run_id, json.dumps(self.answers[name]))
        yield Completed(turn.run_id)


PLAN = {"title": "Agent memory", "terms": ["agent memory"], "newest": False, "since_year": 0}
STAY = {"closest": [], "terms": []}


@pytest.fixture
def world(parts: SimpleNamespace) -> SimpleNamespace:
    parts.science = parts.funnel.science = Catalogues()
    parts.agent = Agent(plan=PLAN, refine=STAY, ideas={"same": []})
    parts.funnel.agents = lambda: QueryRegistry(parts, parts.agent)
    return parts


async def search(world: SimpleNamespace, query: str = "память агентов", **more: Any) -> Any:
    return await run_to_end(world, KbFunnelStart(query=query, channels=["search"], **more))


async def found(world: SimpleNamespace, run_id: str) -> list[KbFinding]:
    page = await world.funnel.findings(run_id=run_id, limit=100)
    return [finding for group in page.groups for finding in group.findings]


# -- rounds ------------------------------------------------------------------------------------------------


async def test_three_rounds_words_what_they_missed_and_citations(world: SimpleNamespace) -> None:
    broad = [paper(1, refs=["W90", "W91"]), paper(2, refs=["W90"]), paper(3)]
    world.science.words = {
        ("openalex", "agent memory"): broad,
        ("arxiv", "agent memory"): [paper(4)],
        ("openalex", "episodic storage agents"): [paper(5)],
    }
    world.science.by_id = {"W90": paper(90, "What the found papers rest on")}
    world.science.citing_works = [paper(50, "What came after")]
    world.agent.answers["refine"] = {"closest": [1], "terms": ["episodic storage agents", "Agent memory"]}

    run = await search(world)

    assert (run.state, run.stop_reason) == ("done", "completed")
    assert world.science.asked() == [
        ("openalex", ("agent memory",)), ("arxiv", ("agent memory",)),
        # The word that was used already is not asked again.
        ("openalex", ("episodic storage agents",)), ("arxiv", ("episodic storage agents",)),
        # W90 stands behind two papers, one of them the closest. W91 behind one.
        ("openalex", ("W90",)), ("citing", ("W1",)),
    ]
    assert run.counters.checked == 7
    (listed,) = world.agent.prompts("query-refine")
    assert "1. A paper about subject number 1 (2026)" in listed and "agent memory" in listed


async def test_only_words_and_public_ids_leave(world: SimpleNamespace) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(1)]}
    await search(world, "Моя личная заметка о памяти агентов")
    sent = json.dumps(world.science.asked(), ensure_ascii=False)
    assert "заметка" not in sent and world.science.asked()[0] == ("openalex", ("agent memory",))


@pytest.mark.parametrize(("asked", "since"), [
    ({}, None), ({"newest": True}, date(2025, 11, 10)), ({"since_year": 2023}, date(2023, 1, 1))])
async def test_all_years_unless_the_request_asks_for_a_period(
    world: SimpleNamespace, asked: dict[str, Any], since: date | None
) -> None:
    world.agent.answers["plan"] = {**PLAN, **asked}
    world.science.words = {("openalex", "agent memory"): [paper(1, year=1999), paper(2, year=2026)]}
    run = await search(world)
    (body, *_) = [what for name, what in world.science.calls if name == "search"]
    assert (body.dates.from_date if body.dates else None) == since
    # A catalogue may ignore the limit. The rule in code does not.
    assert run.counters.after_rules == (2 if since is None else 1)


async def test_the_search_goes_on_when_arxiv_does_not_answer(world: SimpleNamespace) -> None:
    world.science.arxiv_is_down = True
    world.science.words = {("openalex", "agent memory"): [paper(1)]}
    run = await search(world)
    assert (run.state, run.counters.checked) == ("done", 1)
    assert [round_.silent for round_ in run.rounds] == [["arxiv"], []]


@pytest.mark.parametrize("refusal", [ScienceUnavailable(), ScienceDailyLimit()])
async def test_the_search_goes_on_with_arxiv_alone_when_openalex_refuses(
    world: SimpleNamespace, refusal: Exception
) -> None:
    world.science.refusal = refusal
    world.science.words = {("openalex", "agent memory"): [paper(1)], ("arxiv", "agent memory"): [work(7)]}
    run = await search(world)
    assert (run.state, run.counters.checked) == ("done", 1)
    # The citations are known to OpenAlex only, and arXiv papers have none there: nobody is asked for them.
    assert [round_.silent for round_ in run.rounds] == [["openalex"], []]


async def test_openalex_is_asked_again_when_the_search_goes_wider(world: SimpleNamespace) -> None:
    many = [work(n) for n in range(100, 120)]
    world.science.refusal = ScienceUnavailable()
    world.science.words = {("openalex", "agent memory"): [paper(1)], ("arxiv", "agent memory"): many}
    first = await search(world)
    assert (first.state, first.stop_reason, first.counters.checked) == ("paused", "budget", 20)
    world.science.refusal = None
    await world.funnel.resume(first.id, _continue(first))
    wider = await world.funnel.settled(first.id)
    assert (wider.state, wider.counters.checked) == ("done", 21)
    assert [round_.silent for round_ in wider.rounds] == [[], []]
    # arXiv had answered: it is not asked twice.
    assert [who for who, _ in world.science.asked()].count("arxiv") == 1


async def test_a_search_with_no_paper_at_all_stops_and_says_who_refused(world: SimpleNamespace) -> None:
    world.science.refusal = ScienceUnavailable()
    paused = await search(world)
    assert (paused.state, paused.stop_reason) == ("paused", "provider_unavailable")
    world.science.refusal = None
    world.science.words = {("openalex", "agent memory"): [paper(1)]}
    await world.funnel.resume(paused.id, _continue(paused))
    run = await world.funnel.settled(paused.id)
    assert (run.state, run.counters.checked) == ("done", 1)


async def test_start_does_not_wait_for_a_busy_catalogue(world: SimpleNamespace) -> None:
    real, answered = world.science.search, asyncio.Event()

    async def slow(body: KbScienceSearch, *, run_id: str | None = None) -> Any:
        await answered.wait()
        return await real(body, run_id=run_id)

    world.science.search = slow
    async with asyncio.timeout(5):
        run = await world.funnel.start(KbFunnelStart(query="память агентов", channels=["search"]))
    assert run.state == "running"
    answered.set()
    assert (await world.funnel.settled(run.id)).state == "done"


async def test_one_paper_from_two_catalogues_is_one_record_with_the_free_copy(world: SimpleNamespace) -> None:
    title = "Reflective memory for long running language agents"
    journal = paper(1, title, doi="10.1000/journal", cited=40)
    copy = KbScienceLocation(url="https://arxiv.org/html/2401.01234", kind="arxiv_html", open_access=True)
    preprint = work(7, title=title, abstract=REAL_ABSTRACT, locations=[copy]).model_copy(
        update={"id": "arxiv-2401_01234", "provider": "arxiv", "arxiv_id": "2401.01234"})
    world.science.words = {("openalex", "agent memory"): [journal], ("arxiv", "agent memory"): [preprint]}
    run = await search(world)
    assert run.counters.checked == 1
    (one,) = await found(world, run.id)
    assert (one.work.id, one.work.arxiv_id, one.work.cited_by_count) == ("W1", "2401.01234", 40)
    assert [saved.id for saved in world.science.saved] == ["W1"]  # the reader looks a paper up by its id


async def test_a_search_goes_on_from_the_round_it_stopped_in(world: SimpleNamespace) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(1)]}
    world.agent.answers["refine"] = {"closest": [1], "terms": ["episodic storage agents"]}
    real = world.science.search

    async def limited(body: KbScienceSearch, *, run_id: str | None = None) -> Any:
        if body.payload.topics == ["episodic storage agents"]:
            raise ScienceConsentRequired()
        return await real(body, run_id=run_id)

    world.science.search = limited
    paused = await search(world)
    assert (paused.state, paused.stop_reason) == ("paused", "science_consent_required")
    world.science.search = real
    await world.funnel.resume(paused.id, _continue(paused))
    done = await world.funnel.settled(paused.id)
    assert done.state == "done"
    asked = world.science.asked()
    assert asked.count(("openalex", ("agent memory",))) == 1
    assert asked[-1] == ("citing", ("W1",))
    assert len(world.agent.prompts("query-plan")) == len(world.agent.prompts("query-refine")) == 1


def _continue(run: Any) -> Any:
    from skaz.knowledge.api.schemas_explore_common import KbContinue

    return KbContinue(checkpoint_id=run.checkpoint.id, revision=run.checkpoint.revision)


async def test_searching_the_same_request_again_takes_other_words(world: SimpleNamespace) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(1), paper(2)]}
    first = await search(world)
    kept, aside = await found(world, first.id)
    await world.funnel.dismiss(aside.id)
    again = await search(world, "Память  агентов")
    assert again.topic_id == first.topic_id
    prompt = world.agent.prompts("query-plan")[-1]
    assert "agent memory" in prompt and aside.work.title in prompt
    assert kept.work.title not in prompt  # seen, but not added: it says nothing yet


# -- the order ---------------------------------------------------------------------------------------------


class Layer:
    """Fit by title."""

    id = "local"

    def __init__(self, fits: Mapping[str, str]) -> None:
        self.fits = fits
        self.asked: list[Any] = []

    async def ask_many(self, questions: Sequence[Any]) -> list[Any]:
        from skaz.knowledge.decisions.protocol import ChoiceAnswer

        self.asked += questions
        answers = []
        for question in questions:
            title = question.state.split("Title: ", 1)[1].split("\n", 1)[0]
            option = next((fit for name, fit in self.fits.items() if name in title), "5")
            answers.append(ChoiceAnswer(option=option, probabilities={option: 0.9}, confidence=0.9))
        return answers


async def test_fit_comes_before_novelty_and_novelty_before_weight(world: SimpleNamespace) -> None:
    world.deciders._layer = Layer({"Near": "4", "Loose": "3"})
    world.novelty.labels = {"Exact and known subject": "extends"}
    world.science.words = {("openalex", "agent memory"): [
        paper(1, "Loose but famous", cited=9000, year=2020), paper(2, "Near and quiet"),
        paper(3, "Near and well cited", cited=500, year=2024), paper(4, "Exact and known subject"),
        paper(5, "Exact and new subject")]}
    run = await search(world)
    assert [one.work.title for one in await found(world, run.id)] == [
        "Exact and new subject", "Exact and known subject", "Near and well cited", "Near and quiet",
        "Loose but famous"]


class Spread(Layer):
    """A model on this computer or in the cloud: every mark has its probability, and close marks share it."""

    def __init__(self, fits: Mapping[str, Sequence[float]], thresholds: Any) -> None:
        super().__init__({})
        self.shares, self.thresholds = fits, thresholds

    async def ask_many(self, questions: Sequence[Any]) -> list[Any]:
        answers = []
        for question in questions:
            title = question.state.split("Title: ", 1)[1].split("\n", 1)[0]
            shares = dict(zip("12345", next(p for name, p in self.shares.items() if name in title),
                              strict=True))
            best = max(shares, key=lambda mark: shares[mark])
            answers.append(apply_thresholds(question, ChoiceAnswer(best, shares, shares[best]),
                                            self.thresholds))
        return answers


#: Real answers of T-Decision-1 2B, rounded: no mark of a fitting paper comes near the limit of the wiki.
SHARES = {"Survey": (.01, .01, .13, .34, .51), "Benchmark": (.02, .04, .15, .42, .37),
          "Memory": (.08, .19, .37, .26, .10), "Tokens": (.27, .36, .22, .11, .04),
          "Textiles": (.99, .01, 0, 0, 0)}


@pytest.mark.parametrize("thresholds", [LOCAL_MODELS[0].thresholds, CLOUD_THRESHOLDS])
async def test_a_paper_fits_when_the_model_is_sure_of_that_and_not_of_the_exact_mark(
    world: SimpleNamespace, thresholds: Any
) -> None:
    world.deciders._layer = Spread(SHARES, thresholds)
    world.science.words = {("openalex", "agent memory"): [
        paper(n, f"{name} of something") for n, name in enumerate(SHARES, 1)]}
    run = await search(world)
    assert [one.work.title.split()[0] for one in await found(world, run.id)] == [
        "Survey", "Benchmark", "Memory"]
    assert (run.counters.on_topic, run.counters.decided, run.counters.undecided) == (3, 5, 0)


def test_the_mark_is_read_from_the_side_the_model_is_surer_of() -> None:
    def mark(shares: Mapping[str, float], option: str = "2") -> int:
        return _fit_of(ChoiceAnswer(option, shares, 0.0))

    # The likeliest single mark is 2, yet together 3, 4 and 5 are likelier than 1 and 2.
    assert mark({"1": .1, "2": .32, "3": .3, "4": .2, "5": .08}) == 3
    assert mark({"1": .3, "2": .31, "3": .39, "4": 0, "5": 0}, "3") == 2
    # A cloud model may give one number for its choice, or none.
    assert mark({"4": .3}, "4") == 4 and mark({"4": 0.0}, "4") == 4


async def test_searches_that_lost_papers_to_the_limit_can_be_judged_again(
    world: SimpleNamespace, desk: TopicDesk
) -> None:
    class Unsure(Layer):
        async def ask_many(self, questions: Sequence[Any]) -> list[Any]:
            return [Undecided("Not confident enough (51% < 70%).")] * len(questions)

    world.science.words = {("openalex", "agent memory"): [paper(1), paper(2)]}
    world.deciders._layer = Unsure({})
    first = await search(world)
    second = await search(world, topic_id=first.topic_id)
    assert (first.state, first.counters.on_topic, first.counters.undecided) == ("done", 0, 2)
    world.deciders._layer, asked = Layer({}), len(world.science.asked())

    assert await world.funnel.on_start() == []  # nothing goes on by itself: comparing costs the user's limit
    waiting = [await world.funnel.run(run.id) for run in (first, second)]
    assert [(run.state, run.stop_reason, run.counters.undecided) for run in waiting] == [
        ("paused", "needs_check", 0)] * 2
    for run in waiting:
        await world.funnel.resume(run.id, _continue(run))
        assert (await world.funnel.settled(run.id)).state == "done"
    # The papers are here once, though both searches had found them, and no catalogue was asked again.
    assert sorted(await shown(desk, first.topic_id)) == ["W1", "W2"]
    assert len(world.science.asked()) == asked

    # Once. What a model cannot say later stays as it is.
    world.deciders._layer = Unsure({})
    world.science.words = {("openalex", "agent memory"): [paper(3)]}
    later = await search(world)
    await world.funnel.on_start()
    assert (await world.funnel.run(later.id)).state == "done"


async def test_the_fifteen_best_are_compared_and_wider_adds_fifteen(world: SimpleNamespace) -> None:
    world.deciders._layer = Layer({"Loose": "3"})
    loose = [paper(n, f"Loose match number {n}", cited=1000) for n in range(1, 21)]
    exact = [paper(n, f"Exact match number {n}") for n in range(30, 40)]
    world.science.words = {("openalex", "agent memory"): [*loose, *exact]}
    run = await search(world)
    assert (run.stop_reason, run.budget.used) == ("budget", 15)
    assert set(world.novelty.checked[:10]) == {one.id for one in exact}
    await world.funnel.resume(run.id, _continue(run))
    done = await world.funnel.settled(run.id)
    assert (done.state, done.budget.total_used) == ("done", 30)


def test_citations_are_weighed_by_the_age_of_the_paper() -> None:
    old, fresh = paper(1, cited=100, year=2016), paper(2, cited=20, year=2026)
    dump = {one.id: one.model_dump(mode="json") for one in (old, fresh)}
    assert weight(dump["W2"], TODAY) > weight(dump["W1"], TODAY)


def test_what_was_added_pulls_and_what_was_put_aside_pushes() -> None:
    kept, aside = (paper(n, title).model_dump(mode="json") for n, title in
                   ((1, "Episodic memory storage"), (2, "Chess engine tuning")))
    liked = Liked(kept=[kept], set_aside=[aside])
    builds = paper(3, "Something else entirely", refs=["W1"]).model_dump(mode="json")
    near = paper(4, "Episodic memory replay").model_dump(mode="json")
    far = paper(5, "Chess engine benchmarks").model_dump(mode="json")
    assert taste(builds, liked) == 1.0 > taste(near, liked) > 0 > taste(far, liked)


def test_why_here_says_only_what_is_known() -> None:
    kept = paper(1, "Generative agents").model_dump(mode="json")
    builds = paper(2, refs=["W1"], cited=3).model_dump(mode="json")
    assert why_here(builds, fit=5, label="new", refs=[], liked=Liked(kept=[kept]), today=TODAY) == (
        "Exactly on your question. New compared with your wiki. "
        "Builds on «Generative agents», which you added.")
    famous = paper(3, cited=1240, year=2023).model_dump(mode="json")
    assert why_here(famous, fit=4, label="extends", refs=[], liked=Liked(), today=TODAY) == (
        "Close to your question. Extends what your wiki has. Cited 1,240 times since 2023.")
    quiet = paper(4, year=2019, cited=3).model_dump(mode="json")
    assert why_here(quiet, fit=None, label="new", refs=[], liked=Liked(), today=TODAY) == (
        "New compared with your wiki.")


# -- portions ----------------------------------------------------------------------------------------------


@pytest.fixture
def desk(world: SimpleNamespace) -> TopicDesk:
    async def engine() -> Any:
        return "codex"

    return TopicDesk(world.funnel, engine=engine)


async def shown(desk: TopicDesk, topic_id: str) -> list[str]:
    return [one.work.id for one in (await desk.papers(topic_id, limit=100)).items]


async def test_a_search_shows_four_papers_and_the_next_ones_on_request(
    world: SimpleNamespace, desk: TopicDesk
) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(n) for n in range(1, 8)]}
    run = await search(world)
    assert await shown(desk, run.topic_id) == ["W1", "W2", "W3", "W4"]
    (view,) = (await desk.topic(run.topic_id)).searches
    assert (view.waiting, view.unseen) == (3, 4)
    assert (await desk.topic(run.topic_id)).topic.counts.papers == 4

    asked = len(world.science.asked())
    went = await desk.next(run.topic_id)
    assert (went.did, went.run_id, went.portion) == ("papers", run.id, 2)
    assert len(await shown(desk, run.topic_id)) == 7 and len(world.science.asked()) == asked
    portions = {one.work.id: one.portion for one in (await desk.papers(run.topic_id)).items}
    assert (portions["W1"], portions["W5"]) == (1, 2)

    # Nothing waits: the same request is searched again.
    went = await desk.next(run.topic_id)
    assert went.did == "search" and went.run_id != run.id
    again = await world.funnel.settled(went.run_id)
    assert (again.query, again.topic_id) == (run.query, run.topic_id)


async def test_next_takes_what_waits_before_it_searches_wider(
    world: SimpleNamespace, desk: TopicDesk
) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(n) for n in range(1, 21)]}
    run = await search(world)
    assert run.stop_reason == "budget"
    # For the user this search is over, it does not look like one that was stopped halfway.
    assert (await desk.topic(run.topic_id)).topic.state == "idle"
    did = [(await desk.next(run.topic_id)).did for _ in range(3)]
    assert did == ["papers", "papers", "papers"] and len(await shown(desk, run.topic_id)) == 15
    assert (await desk.next(run.topic_id)).did == "wider"
    done = await world.funnel.settled(run.id)
    assert (done.state, len(await shown(desk, run.topic_id))) == ("done", 19)  # the wider part brings four


async def test_a_portion_can_be_taken_back(world: SimpleNamespace, desk: TopicDesk) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(n) for n in range(1, 7)]}
    run = await search(world)
    before = await shown(desk, run.topic_id)
    went = await desk.next(run.topic_id)
    world.funnel.portions.withdraw(run.id, went.portion)
    assert await shown(desk, run.topic_id) == before


# -- repeats -----------------------------------------------------------------------------------------------


async def test_a_paper_with_the_same_idea_is_folded_under_the_first(
    world: SimpleNamespace, desk: TopicDesk
) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(n, cited=100 - n) for n in range(1, 7)]}
    world.agent.answers["ideas"] = {
        "same": [{"paper": 5, "as": 2}, {"paper": 5, "as": 6}, {"paper": 99, "as": 1}]}
    run = await search(world)
    folded = {one.work.id: one.same_as for one in await found(world, run.id) if one.same_as}
    assert folded == {"W5": "W2", "W6": "W2"}
    # They come with their paper and take no place of the four.
    assert await shown(desk, run.topic_id) == ["W1", "W2", "W3", "W4", "W5", "W6"]
    assert (await desk.topic(run.topic_id)).searches[0].waiting == 0
    # A line of the dossier says what else backs it up, and its sources stay what the user or the agent named.
    note = await desk.add_note(
        run.topic_id, KbTopicNoteCreate(kind="known", text="Память помогает", work_ids=["W2"]))
    (kept,) = (await desk.topic(run.topic_id)).notes
    assert kept.id == note.id and [one.work_id for one in kept.papers] == ["W2"]
    assert [one.work_id for one in kept.also] == ["W5", "W6"]


async def test_a_later_search_folds_under_a_paper_that_is_shown(
    world: SimpleNamespace, desk: TopicDesk
) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(1)]}
    first = await search(world)
    world.science.words = {("openalex", "agent memory"): [paper(2)]}
    world.agent.answers["ideas"] = {"same": [{"paper": 2, "as": 1}]}
    again = await search(world)
    assert again.topic_id == first.topic_id
    papers = {one.work.id: one.same_as for one in (await desk.papers(first.topic_id)).items}
    assert papers == {"W1": None, "W2": "W1"}


async def test_without_an_answer_every_paper_stands_on_its_own(
    world: SimpleNamespace, desk: TopicDesk
) -> None:
    world.agent.answers["ideas"] = {"no": "json"}
    world.science.words = {("openalex", "agent memory"): [paper(1), paper(2)]}
    run = await search(world)
    assert run.state == "done" and len(await shown(desk, run.topic_id)) == 2


async def test_a_paper_of_another_topic_is_a_link(world: SimpleNamespace, desk: TopicDesk) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(1), paper(2)]}
    first = await search(world)
    checked = len(world.novelty.checked)
    world.science.words = {("openalex", "agent memory"): [paper(2), paper(3)]}
    other = await search(world, "Совсем другой вопрос")
    assert other.topic_id != first.topic_id
    assert await shown(desk, other.topic_id) == ["W3"]
    (view,) = (await desk.topic(other.topic_id)).searches
    (link,) = view.elsewhere
    assert (link.work_id, link.topic_id) == ("W2", first.topic_id)
    assert len(world.novelty.checked) == checked + 1  # not compared for a second time


# -- corrections -------------------------------------------------------------------------------------------


async def test_a_correction_judges_again_what_was_not_compared(world: SimpleNamespace) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(1), paper(2, "A survey of agent memory")]}
    gate, reached = asyncio.Event(), asyncio.Event()
    real = world.deciders._layer.ask_many
    seen: list[str] = []

    async def ask_many(questions: Any) -> Any:
        seen.extend(f"{one.question}\n{one.state}" for one in questions)
        reached.set()
        if not gate.is_set():
            await gate.wait()
        return await real(questions)

    world.deciders._layer.ask_many = ask_many
    started = await world.funnel.start(KbFunnelStart(query="память агентов", channels=["search"]))
    await reached.wait()
    corrected = await world.funnel.correct(started.id, KbSearchCorrection(text="обзоры не бери"))
    assert [note.text for note in corrected.notes] == ["обзоры не бери"]
    gate.set()
    done = await world.funnel.settled(started.id)
    assert done.state == "done"
    assert any("обзоры не бери" in one for one in seen)
    assert "обзоры не бери" in world.agent.prompts("query-refine")[-1]
    # The first words are not asked again.
    assert world.science.asked().count(("openalex", ("agent memory",))) == 1
    with pytest.raises(KnowledgeError) as over:
        await world.funnel.correct(started.id, KbSearchCorrection(text="ещё одно"))
    assert over.value.status_code == 409


async def test_a_correction_of_a_paused_search_waits_with_it(world: SimpleNamespace) -> None:
    world.science.words = {("openalex", "agent memory"): [paper(n) for n in range(1, 21)]}
    run = await search(world)
    corrected = await world.funnel.correct(run.id, KbSearchCorrection(text="только с кодом"))
    assert corrected.state == "paused"
    dropped = await world.funnel.drop_note(run.id, corrected.notes[0].id)
    assert dropped.notes == [] and dropped.budget.used == 15


def test_an_agent_that_answers_with_the_mark_or_with_its_number_says_the_same() -> None:
    """Until 24 December 2026 the options went from 5 to 1: "5" was read as the fifth one, off topic."""
    question = _fit_question({"in_rounds": True, "query": "evening light", "plan": []}, work(1))
    for mark in question.options:
        answer = read_answer(question, mark)
        assert isinstance(answer, ChoiceAnswer) and answer.option == mark
        assert f"{mark}: {mark}" in prompt([question])
