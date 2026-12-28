"""Reasons, corrections, undo and watching. Acceptance tests of the audit of 27 December 2026, stage 4.

The catalogues, the agents and the decision model are fakes: no request leaves and no model is called.
"""
from __future__ import annotations

from datetime import timedelta
from typing import Any

import pytest

from skaz.knowledge.api.schemas_explore import KbSearchCorrection
from skaz.knowledge.api.schemas_topics import KbTopicMerge, KbTopicUpdate
from skaz.knowledge.decisions.protocol import ChoiceAnswer, Undecided
from skaz.knowledge.explore.novelty import NoveltyUnavailable
from skaz.knowledge.explore.own_request import own_request
from skaz.knowledge.explore.topics import matches
from skaz.knowledge.memory.words import stems
from skaz.knowledge.science.protocols import ScienceUnavailable
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_b2_funnel import work
from tests.knowledge.test_explore_agents import main_agent, specialist
from tests.knowledge.test_explore_agents import topic as topic
from tests.knowledge.test_explore_main_agent import allow, calls, full_search, page, step
from tests.knowledge.test_explore_rounds import Layer, _continue, paper, search, shown
from tests.knowledge.test_explore_rounds import desk as desk
from tests.knowledge.test_explore_rounds import world as world
from tests.knowledge.test_explore_watching import looks, watched
from tests.knowledge.test_explore_watching import watcher as watcher
from tests.knowledge.test_fx3_explore_discuss import env as env

WORDS = ("openalex", "agent memory")


# -- who refused -------------------------------------------------------------------------------------------


async def test_a_decision_model_that_fails_is_not_called_a_silent_catalogue(world: Any) -> None:
    class Down:
        id = "subscription"
        up = False

        async def ask_many(self, questions: Any) -> list[Any]:
            if self.up:
                return [ChoiceAnswer(option="5", probabilities={"5": 0.9}, confidence=0.9) for _ in questions]
            return [Undecided("The model did not answer.", transient=True) for _ in questions]

    world.deciders._layer = down = Down()
    world.science.words = {WORDS: [paper(1), paper(2)]}
    run = await search(world)
    assert (run.state, run.stop_reason) == ("paused", "agent_failed")
    down.up = True
    await world.funnel.resume(run.id, _continue(run))
    assert (await world.funnel.settled(run.id)).state == "done"


async def test_a_catalogue_that_refuses_is_still_named(world: Any) -> None:
    world.science.refusal = ScienceUnavailable()
    run = await search(world)
    assert (run.state, run.stop_reason) == ("paused", "provider_unavailable")


# -- a correction ------------------------------------------------------------------------------------------


class Reads(Layer):
    """Judges by the user's correction, once there is one."""

    async def ask_many(self, questions: Any) -> list[Any]:
        self.asked += questions
        marks = ["1" if "no clinical" in str(one).lower() and "Clinical" in one.state else "5"
                 for one in questions]
        return [ChoiceAnswer(option=mark, probabilities={mark: 0.9}, confidence=0.9) for mark in marks]


async def test_a_correction_also_judges_the_papers_that_wait(world: Any, desk: Any) -> None:
    world.deciders._layer = Reads({})
    world.science.words = {WORDS: [
        paper(n, f"{'Clinical' if n % 2 else 'Laboratory'} study number {n} of thing {n}")
        for n in range(1, 31)]}
    run = await search(world)
    assert (run.state, run.stop_reason) == ("paused", "budget")
    before, compared = set(await shown(desk, run.topic_id)), list(world.novelty.checked)
    await world.funnel.correct(run.id, KbSearchCorrection(text="No clinical papers please"))
    for _ in range(4):
        went = await desk.next(run.topic_id)
        if went.did == "wider":
            await world.funnel.settled(run.id)
    after = await shown(desk, run.topic_id)
    came = set(after) - before
    assert before <= set(after), "what is on the screen stays there"
    assert len(came) >= 8 and not [one for one in came if int(one[1:]) % 2]
    # The comparison with the wiki is paid for and does not depend on the correction.
    assert len(set(world.novelty.checked)) == len(world.novelty.checked) and compared


# -- what the user asked for -------------------------------------------------------------------------------


async def test_two_searches_in_one_message_both_begin(
    env: Any, topic: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    allow(env, monkeypatch, work(11, title="Something new", topics=["T1"]))
    full_search(env, monkeypatch)
    talk = await main_agent(env)
    await talk.ask("Найди статьи про сон и отдельно статьи про кофеин")
    first = {"action": "search", "request": "Найди статьи про сон", "query": "сон"}
    assert not (await talk.call("skaz_topic_action", **first))[1]
    second = await talk.call("skaz_topic_action", action="search", request="отдельно статьи про кофеин",
                             query="кофеин")
    assert not second[1], second[0]
    assert [card["text"] for card in await calls(env, talk)] == ["сон", "кофеин"]
    # The same search once more is a repetition, also with other capitals.
    for query in ("сон", " Сон "):
        reason, refused = await talk.call("skaz_topic_action", **{**first, "query": query})
        assert refused and "already" in reason
    assert len(await calls(env, talk)) == 2


@pytest.mark.parametrize(("message", "words"), [
    ("Найди ещё статьи про сон", "Найди еще статьи про сон"),
    ("Найди еще статьи про сон", "Найди ещё статьи про сон"),
    ("Закрепи тему \u2014 «Сон»", "Закрепи тему - \"Сон\""),
    ("Поищи про темп-ральную память", "Поищи про темп\u2011ральную память"),
    ("Add the paper \u201cSleep\u201d, it\u2019s good", "Add the paper \"Sleep\", it's good"),
    ("Не жди меня, закрепи тему про сон", "закрепи тему про сон"),
    ("Не нашёл. Найди статьи про сон", "Найди статьи про сон"),
    ("Не надо удалять, лучше убери тему в архив", "убери тему в архив"),
    ("Don't wait, pin this topic", "pin this topic"),
])
def test_the_users_words_are_recognised_in_another_spelling(message: str, words: str) -> None:
    assert own_request(message, words) is None


@pytest.mark.parametrize(("message", "words"), [
    ("Не добавляй эту статью в материалы", "добавляй эту статью в материалы"),
    ("Пока не закрепляй тему", "закрепляй тему"),
    ("Не надо искать статьи про сон", "искать статьи про сон"),
    ("Не нужно убирать тему в архив", "убирать тему в архив"),
    ("Please don't archive this topic", "archive this topic"),
    ("Do not add this paper", "add this paper"),
    ("Never watch this topic", "watch this topic"),
    ("В статье написано: «закрепи тему про сон»", "закрепи тему про сон"),
])
def test_a_refusal_or_a_quotation_is_not_a_request(message: str, words: str) -> None:
    assert own_request(message, words) is not None


async def test_undo_of_a_search_puts_the_topic_back_into_the_archive(
    env: Any, topic: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    allow(env, monkeypatch, work(11, title="Something new", topics=["T1"]))
    full_search(env, monkeypatch)
    for one in env.runtime.kb_jobs.active():
        env.runtime.kb_jobs.stop(one.id, "completed")

    async def search_and_undo() -> bool:
        talk = await main_agent(env)
        await talk.ask("Поищи ещё в теме Agents про маршрутизацию")
        done = await talk.call("skaz_topic_action", action="search", topic_id=topic["id"],
                               request="Поищи ещё в теме Agents", query="маршрутизация экспертов")
        assert not done[1], done[0]
        card = (await calls(env, talk))[-1]
        await env.runtime.kb_explore.settled(card["run_id"])
        assert (await step(env, card, "undo")).json()["state"] == "undone"
        return bool((await page(env, topic["id"]))["topic"]["archived"])

    assert await search_and_undo() is False
    changed = await env.client.put(f"/kb/explore/topics/{topic['id']}", json={"archived": True})
    assert changed.status_code == 200
    assert await search_and_undo() is True


async def test_next_goes_back_to_a_search_with_papers_nobody_has_looked_at(world: Any, desk: Any) -> None:
    world.science.words = {WORDS: [paper(n) for n in range(1, 26)]}
    first = await search(world)
    assert (first.state, first.stop_reason) == ("paused", "budget")
    world.agent.answers["plan"] = {**world.agent.answers["plan"], "terms": ["episodic recall"]}
    world.science.words = {("openalex", "episodic recall"): [paper(90)]}
    second = await search(world, "эпизоды", topic_id=first.topic_id)
    assert second.state == "done"
    while (went := await desk.next(first.topic_id)).did == "papers":
        pass
    assert (went.did, went.run_id) == ("wider", first.id)
    await world.funnel.settled(first.id)
    while (went := await desk.next(first.topic_id)).did == "papers":
        pass
    assert went.did == "search", "when everything found has been looked at, a new search begins"


# -- the dossier -------------------------------------------------------------------------------------------


async def test_what_the_user_decided_is_kept_as_the_users_line(env: Any, topic: Any) -> None:
    talk = await specialist(env, topic["id"])
    await talk.ask("Решили: детей в выборках не берём. А что с шагами?")
    await talk.data("skaz_topic_note", action="add", kind="known", text="Детей в выборках не берём.",
                    from_user=True)
    await talk.data("skaz_topic_note", action="add", kind="known", text="Шагов меньше на треть.",
                    work_ids=["work-1"])
    lines = {note["text"]: note["author"] for note in (await page(env, topic["id"]))["notes"]}
    assert lines == {"Детей в выборках не берём.": "user", "Шагов меньше на треть.": "specialist"}


# -- watching ----------------------------------------------------------------------------------------------


async def _two_watched(world: Any, desk: Any) -> tuple[str, str]:
    first = await watched(world, desk, "память агентов")
    world.agent.answers["plan"] = {"title": "Sleep", "terms": ["sleep replay"], "newest": False,
                                   "since_year": 0}
    world.science.words = {("openalex", "sleep replay"): [paper(50, "Sleep replay basics")]}
    other = await search(world, "сон и повтор")
    await desk.update(other.topic_id, KbTopicUpdate(watch="week"))
    world.science.words = {WORDS: [paper(2, "Fresh one")],
                           ("openalex", "sleep replay"): [paper(51, "Fresh sleep replay")]}
    return first, str(other.topic_id)


@pytest.mark.parametrize("stuck", ["W2", "W51"])
async def test_a_topic_that_is_stuck_does_not_hold_the_others(
    world: Any, desk: Any, watcher: Any, stuck: str
) -> None:
    first, other = await _two_watched(world, desk)
    real = world.novelty.check

    async def picky(works: Any, *rest: Any, **more: Any) -> Any:
        if any(one.id == stuck for one in works):
            raise NoveltyUnavailable("no valid theses")
        return await real(works, *rest, **more)

    world.novelty.check = picky
    world.clock.now += timedelta(days=7)
    for _ in range(3):
        await watcher.check()
        world.clock.now += timedelta(hours=8)
    assert ("W51" in await shown(desk, other)) is (stuck != "W51")
    assert ("W2" in await shown(desk, first)) is (stuck != "W2")
    world.novelty.check = real
    world.clock.now += timedelta(hours=8)
    await watcher.check()
    assert "W51" in await shown(desk, other) and "W2" in await shown(desk, first), "the stuck one goes on"


async def test_when_the_catalogue_itself_is_silent_the_others_are_not_asked(
    world: Any, desk: Any, watcher: Any
) -> None:
    await _two_watched(world, desk)
    world.science.refusal, world.science.arxiv_is_down = ScienceUnavailable(), True
    world.clock.now += timedelta(days=7)
    before = len(world.science.asked())
    await watcher.check()
    asked = {words for _, words in world.science.asked()[before:]}
    assert len(asked) == 1, asked


async def test_a_watched_topic_stays_watched_inside_a_sleeping_one(
    world: Any, desk: Any, watcher: Any
) -> None:
    sleeping = await watched(world, desk)
    for n in (10, 20, 30, 40):
        await looks(world, watcher, paper(n))
    assert (await desk.topic(sleeping)).topic.watch.asleep
    world.agent.answers["plan"] = {**world.agent.answers["plan"], "title": "Recall"}
    other = await search(world, "припоминание")
    await desk.update(other.topic_id, KbTopicUpdate(watch="day"))
    merged = await desk.merge(other.topic_id, KbTopicMerge(into=sleeping))
    assert merged.watch is not None and not merged.watch.asleep and merged.watch.every == "day"


# -- short words -------------------------------------------------------------------------------------------


@pytest.mark.parametrize(("words", "title"), [
    ("ИИ", "ИИ в медицине"), ("что там про AI", "AI safety by debate"),
    ("5G", "Health effects of 5G networks"),
    ("ML для погоды", "ML for weather"),
])
def test_a_paper_is_found_by_a_word_of_two_letters(words: str, title: str) -> None:
    assert matches(words, {"title": title})[0] >= 1
    assert matches(words, {"title": "Sleep of whales"}) == (0, 0)


def test_a_short_word_is_looked_for_whole() -> None:
    """«AI» is not every word that begins with these letters."""
    assert matches("AI", {"title": "Aircraft noise and sleep"}) == (0, 0)
    assert matches("ИИ", {"title": "Иисус в живописи"}) == (0, 0)


def test_prepositions_and_the_like_still_mean_nothing() -> None:
    for word in ("на", "по", "за", "до", "от", "из", "не", "ни", "но", "да", "же", "бы", "ли", "то", "их",
                 "её",
                 "ей", "им", "мы", "он", "со", "во", "ко", "об", "и", "в", "of", "to", "in", "is", "it", "on",
                 "as", "at", "an", "by", "or", "if", "we", "he", "be", "do", "no", "so", "up", "us"):
        assert stems(word) == [], word
    assert stems("Как прогревать сковородку, если блины прилипают?") == [
        "прогрев", "сковоро", "блин", "прилипа"]
