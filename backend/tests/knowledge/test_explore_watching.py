"""Watching a topic for new papers: when it looks, what it costs, what it shows and when it stops by itself.

The catalogues, the agent and the decision model are fakes: no request leaves and no model is called.
"""
from __future__ import annotations

import asyncio
from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest

from skaz.knowledge.api.schemas_explore import KbFunnelStart
from skaz.knowledge.api.schemas_topics import KbTopicMerge, KbTopicUpdate
from skaz.knowledge.explore import service
from skaz.knowledge.explore.topics import TopicDesk
from skaz.knowledge.explore.watch_store import next_check
from skaz.knowledge.explore.watching import AGAIN_S, FIRST_S, TICK_S, Watcher
from skaz.knowledge.science.protocols import ScienceDailyLimit, ScienceUnavailable
from tests.knowledge.test_b2_funnel import FakeLayer, add_material, run_to_end, work
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_explore_rounds import Layer, paper, shown
from tests.knowledge.test_explore_rounds import desk as desk
from tests.knowledge.test_explore_rounds import world as world

WORDS = ("openalex", "agent memory")


class Clock:
    def __init__(self) -> None:
        self.now = datetime.now(UTC)

    def __call__(self) -> datetime:
        return self.now


@pytest.fixture
def watcher(world: SimpleNamespace, desk: TopicDesk) -> Any:
    clock = Clock()
    found = Watcher(desk, clock=clock)
    world.clock = clock
    return found


async def watched(world: SimpleNamespace, desk: TopicDesk, query: str = "память агентов",
                  every: str = "week") -> str:
    """A topic after its first search, opened by the user and watched from now on."""
    world.science.words = {WORDS: [paper(1)]}
    run = await run_to_end(world, KbFunnelStart(query=query, channels=["search"]))
    assert run.topic_id is not None
    await desk.update(run.topic_id, KbTopicUpdate(watch=every))  # type: ignore[arg-type]
    return str(run.topic_id)


def told(world: SimpleNamespace) -> list[Any]:
    """The newest first."""
    return [one for one in world.kb.notifications() if one.kind == "explore_watch"]


async def looks(world: SimpleNamespace, watcher: Watcher, *papers: Any, after: int = 7) -> Any:
    """The next time comes, and the catalogues have these papers."""
    world.science.words = {WORDS: list(papers)}
    world.clock.now += timedelta(days=after)
    return await watcher.check()


async def opened(world: SimpleNamespace, desk: TopicDesk, topic_id: str) -> None:
    for one in (await desk.papers(topic_id, limit=100)).items:
        await world.funnel.mark_seen(one.id)


# -- when --------------------------------------------------------------------------------------------------


def test_every_topic_is_looked_at_on_the_same_morning() -> None:
    thursday = datetime(2026, 12, 24, 15, 30).astimezone()
    monday = next_check("week", thursday)
    assert (monday.date(), monday.hour) == (date(2026, 12, 28), 8)
    assert next_check("week", datetime(2026, 12, 27, 23).astimezone()) == monday
    assert next_check("week", monday).date() == date(2027, 1, 4)
    assert next_check("week", datetime(2026, 12, 28, 7, 59).astimezone()) == monday
    assert next_check("day", thursday).date() == date(2026, 12, 25)
    assert next_check("day", datetime(2026, 12, 24, 6).astimezone()).date() == date(2026, 12, 24)


async def test_nothing_is_watched_until_the_user_asks(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    await desk.update(topic_id, KbTopicUpdate(watch="off"))
    assert (await desk.topic(topic_id)).topic.watch is None
    asked = len(world.science.calls)
    assert await looks(world, watcher, paper(2)) is None
    assert len(world.science.calls) == asked and await shown(desk, topic_id) == ["W1"]


async def test_it_waits_for_its_time_and_says_when(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    watch = (await desk.topic(topic_id)).topic.watch
    assert watch is not None and watch.next_at == next_check("week", datetime.now(UTC))
    asked = len(world.science.calls)
    assert await watcher.check() is None and len(world.science.calls) == asked
    # Another rhythm does not begin anew.
    changed = await desk.update(topic_id, KbTopicUpdate(watch="day"))
    assert changed.watch is not None and changed.watch.every == "day"
    assert await looks(world, watcher, paper(2), after=1) is not None


# -- what it costs -----------------------------------------------------------------------------------------


async def test_new_papers_come_with_one_message_and_no_question_about_words(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    await opened(world, desk, topic_id)
    asked, turns = len(world.science.asked()), len(world.agent.turns)
    report = await looks(world, watcher, paper(1), paper(2), paper(3))
    assert report is not None and world.novelty.checked == ["W1", "W2", "W3"]
    asked_now = world.science.asked()[asked:]
    assert asked_now == [("openalex", ("agent memory",)), ("arxiv", ("agent memory",))]
    # Only the question about repeats: the words of the topic are known.
    assert {turn.run_id.split("-")[0] for turn in world.agent.turns[turns:]} == {"same"}
    (since,) = {what.dates.from_date for name, what in world.science.calls if name == "search" and what.dates}
    assert since == (datetime.now(UTC) - timedelta(days=30)).date()  # a catalogue lists a paper late

    (note,) = told(world)
    assert (note.title, note.body) == ("New papers in 1 topic", "Agent memory: 2")
    assert [one for one in world.kb.notifications() if one.kind == "explore_finished"][1:] == []
    page = await desk.topic(topic_id)
    assert page.topic.counts.new == 2 and [search.watch for search in page.searches] == [True, False]


async def test_nothing_new_costs_no_model_and_says_nothing(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    before = await desk.topic(topic_id)
    turns, checked = len(world.agent.turns), list(world.novelty.checked)
    world.deciders._layer = FakeLayer("local", set())
    assert await looks(world, watcher, paper(1)) is None
    assert (len(world.agent.turns), world.novelty.checked, world.deciders._layer.asked) == (turns, checked, 0)
    after = await desk.topic(topic_id)
    # The topic looks as if nothing had happened, only the next time has moved.
    assert told(world) == [] and after.searches == before.searches
    assert after.topic.model_copy(update={"watch": before.topic.watch}) == before.topic


async def test_what_was_off_topic_last_week_is_not_judged_again(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    await watched(world, desk)
    world.deciders._layer = Layer({"Bees": "1"})
    assert await looks(world, watcher, paper(2, "Bees and their dances")) is None
    assert len(world.deciders._layer.asked) == 1
    assert await looks(world, watcher, paper(2, "Bees and their dances")) is None
    assert len(world.deciders._layer.asked) == 1


async def test_it_also_looks_at_what_cites_the_papers_the_user_kept(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    (kept,) = (await desk.papers(topic_id)).items
    material = add_material(world.kb, "A paper about subject number 1", "https://example.com/1")
    world.funnel.store.set_material(kept.id, material)
    world.science.citing_works = [paper(50, "What builds on it")]
    assert await looks(world, watcher) is not None
    assert world.science.asked()[-1] == ("citing", ("W1",)) and "W50" in await shown(desk, topic_id)


async def test_a_correction_of_the_users_search_holds_for_watching(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    (run_id,) = desk.store.run_ids(topic_id)
    world.funnel.store.update_run_request(run_id, {"notes": [{"id": "n1", "text": "без обзоров"}]})
    world.deciders._layer = Layer({})
    await looks(world, watcher, paper(2))
    (question,) = world.deciders._layer.asked
    assert "без обзоров" in question.state


# -- how much waits ----------------------------------------------------------------------------------------


async def test_at_most_five_wait_and_a_stronger_paper_takes_the_place_of_a_weaker(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    await opened(world, desk, topic_id)
    world.deciders._layer = Layer({"Loose": "3"})
    await looks(world, watcher, *(paper(n, f"Loose match number {n}", cited=n) for n in range(10, 18)))
    assert set(await shown(desk, topic_id)) == {"W1", "W17", "W16", "W15", "W14", "W13"}
    checked = len(world.novelty.checked)
    report = await looks(world, watcher, paper(30, "Exactly this"), paper(31, "Loose and never cited"))
    # Two places would be needed, one paper is worth it.
    assert len(world.novelty.checked) == checked + 2
    assert set(await shown(desk, topic_id)) == {"W1", "W17", "W16", "W15", "W14", "W30"}
    assert [topic["work_ids"] for topic in report.body["topics"]] == [["W30"]]
    # The one that gave up its place is not lost.
    assert [(await desk.next(topic_id)).did for _ in range(2)] == ["papers", "papers"]
    assert {"W31", "W13"} < set(await shown(desk, topic_id))


async def test_papers_the_user_has_opened_take_no_place(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    await looks(world, watcher, *(paper(n) for n in range(10, 15)))
    await opened(world, desk, topic_id)
    await looks(world, watcher, *(paper(n) for n in range(20, 25)))
    assert len(await shown(desk, topic_id)) == 11


async def test_after_three_unopened_portions_it_falls_asleep_and_says_so(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    for n in (2, 3, 4):
        assert await looks(world, watcher, paper(n)) is not None
    asked = len(world.science.calls)
    report = await looks(world, watcher, paper(5))
    assert report.body["topics"] == [] and [one["topic_id"] for one in report.body["asleep"]] == [topic_id]
    assert len(world.science.calls) == asked and told(world)[0].title == "Stopped watching 1 topic"
    watch = (await desk.topic(topic_id)).topic.watch
    assert watch is not None and (watch.asleep, watch.next_at) == (True, None)
    assert await looks(world, watcher, paper(5)) is None  # it says so once
    # The user wakes it up, and it counts from the beginning.
    await desk.update(topic_id, KbTopicUpdate(watch="week"))
    assert await looks(world, watcher, paper(5)) is not None


async def test_an_opened_portion_keeps_it_awake(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    for n in range(2, 8):
        assert await looks(world, watcher, paper(n)) is not None
        if n % 3 == 0:
            await opened(world, desk, topic_id)
    assert (await desk.topic(topic_id)).topic.watch.asleep is False  # type: ignore[union-attr]


# -- one message -------------------------------------------------------------------------------------------


async def test_one_message_about_all_topics_stays_in_the_conversation_that_showed_it(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    first = await watched(world, desk)
    world.agent.answers["plan"] = {**world.agent.answers["plan"], "title": "Bees", "terms": ["bee dances"]}
    world.science.words = {("openalex", "bee dances"): [paper(100, "Bees")]}
    other = await run_to_end(world, KbFunnelStart(query="танцы пчёл", channels=["search"]))
    await desk.update(other.topic_id, KbTopicUpdate(watch="day"))
    await looks(world, watcher, paper(2), paper(3))
    assert len(told(world)) == 1

    chat = (await desk.open_main_chat()).chat_id
    assert (await watcher.show("chat-none")).items == []
    (report,) = (await watcher.show(chat)).items
    assert [(topic.topic_id, [one.work.id for one in topic.papers]) for topic in report.topics] == [
        (first, ["W2", "W3"])]
    assert [topic.topic_id for topic in report.quiet] == [other.topic_id]
    await desk.delete(first)
    (left,) = (await watcher.show(chat)).items
    assert left.id == report.id and left.topics == []


# -- cut in the middle -------------------------------------------------------------------------------------


async def test_a_check_cut_by_the_daily_limit_goes_on_and_nobody_sees_it(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    real = world.science.search

    async def limited(*_: Any, **__: Any) -> Any:
        raise ScienceDailyLimit(world.clock.now + timedelta(hours=5))

    world.science.search = limited
    assert await looks(world, watcher, paper(2)) is None
    page = await desk.topic(topic_id)
    assert (page.topic.state, len(page.searches)) == ("idle", 1)
    assert page.topic.watch is not None and page.topic.watch.held_by == "openalex_daily_limit"
    world.science.search = real
    world.clock.now += timedelta(hours=1)
    asked = len(world.science.calls)
    # Not before the time it was told.
    assert await watcher.check() is None and len(world.science.calls) == asked
    world.clock.now += timedelta(hours=5)
    assert await watcher.check() is not None
    assert "W2" in await shown(desk, topic_id)
    assert (await desk.topic(topic_id)).topic.watch.held_by is None  # type: ignore[union-attr]


async def test_a_busy_catalogue_is_asked_again_in_ten_minutes_and_not_in_an_hour(
    world: SimpleNamespace, desk: TopicDesk
) -> None:
    topic_id = await watched(world, desk)
    real, clock, over = world.science.search, Clock(), asyncio.Event()
    waits: list[float] = []

    async def busy(*_: Any, **__: Any) -> Any:
        raise ScienceUnavailable(clock.now + timedelta(seconds=40))

    async def sleep(seconds: float) -> None:
        waits.append(seconds)
        clock.now += timedelta(days=7) if len(waits) == 1 else timedelta(seconds=seconds)
        world.science.search = busy if len(waits) == 1 else real
        if len(waits) == 3:
            over.set()
            await asyncio.Event().wait()

    world.science.words = {WORDS: [paper(2)]}
    watcher = Watcher(desk, clock=clock, sleep=sleep)
    watcher.on_start()
    async with asyncio.timeout(20):
        await over.wait()
    await watcher.aclose()
    assert waits == [FIRST_S, AGAIN_S, TICK_S]
    assert "W2" in await shown(desk, topic_id)


async def test_a_check_takes_arxiv_alone_when_openalex_has_refused_for_hours(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher, monkeypatch: pytest.MonkeyPatch
) -> None:
    topic_id = await watched(world, desk)
    world.science.refusal = ScienceUnavailable()
    assert await looks(world, watcher, paper(2)) is None
    page = await desk.topic(topic_id)
    assert page.topic.watch is not None and page.topic.watch.held_by == "provider_unavailable"
    monkeypatch.setattr(service, "WATCH_PATIENCE", timedelta(0))
    world.science.words = {("arxiv", "agent memory"): [work(7)]}
    assert await watcher.check() is not None
    assert (await desk.topic(topic_id)).topic.watch.held_by is None  # type: ignore[union-attr]


async def test_a_check_cut_by_quit_is_taken_up_by_watching_and_not_by_the_start(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    world.science.words = {WORDS: [paper(2)]}
    run_id = await world.funnel.watch(topic_id, title="Agent memory", query="память агентов", rounds=[
        {"kind": "words", "terms": ["agent memory"], "seeds": [], "cited": []}], notes=[],
        since=date(2026, 1, 1))
    await world.funnel.aclose()
    assert await world.funnel.on_start() == []
    assert world.funnel.job_store.get(run_id).stop_reason == "app_exit"
    assert await looks(world, watcher, paper(2)) is not None
    assert desk.store.run_ids(topic_id)[0] == run_id


async def test_merged_topics_go_on_being_watched_and_archived_ones_rest(
    world: SimpleNamespace, desk: TopicDesk, watcher: Watcher
) -> None:
    topic_id = await watched(world, desk)
    world.agent.answers["plan"] = {**world.agent.answers["plan"], "title": "Recall"}
    other = await run_to_end(world, KbFunnelStart(query="припоминание", channels=["search"]))
    merged = await desk.merge(topic_id, KbTopicMerge(into=other.topic_id))
    assert merged.watch is not None
    await desk.update(merged.id, KbTopicUpdate(archived=True))
    asked = len(world.science.calls)
    assert await looks(world, watcher, paper(9)) is None and len(world.science.calls) == asked
