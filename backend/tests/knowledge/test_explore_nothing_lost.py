"""What a search has found does not vanish. Acceptance tests of the audit of 27 December 2026, stage 2.

The catalogues, the agent and the decision model are fakes: no request leaves and no model is called.
"""

from __future__ import annotations

import asyncio
import json
from datetime import date
from typing import Any

import httpx
import pytest

from skaz.knowledge.api.schemas_explore_common import KbPublicationDate
from skaz.knowledge.explore.novelty import AgentNoveltyChecker, WikiClaims
from skaz.knowledge.science.openalex import deduplicate_works
from skaz.knowledge.science.protocols import ScienceUnavailable
from tests.knowledge.test_b1_science import Bases, enable, ok_bytes, ok_json
from tests.knowledge.test_b1_science import bases as bases
from tests.knowledge.test_b1_science import gateway as gateway
from tests.knowledge.test_b1_science import search as asked_for
from tests.knowledge.test_b1_science import secrets as secrets
from tests.knowledge.test_b1_science import sleeps as sleeps
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_explore_rounds import desk as desk
from tests.knowledge.test_explore_rounds import found, paper, search
from tests.knowledge.test_explore_rounds import world as world
from tests.knowledge.test_fx1_explore_search import QueryRegistry

WORDS = ("openalex", "agent memory")


def silent(*numbers: int) -> list[Any]:
    """Well-known papers of which only the title is known."""
    return [paper(n, abstract=None, cited=4000 + n) for n in numbers]


async def card(world: Any, run_id: str) -> Any:
    (one,) = [one for one in (await world.funnel.searches()).items if one.id == run_id]
    return one


def on_the_screen(world: Any, run_id: str) -> list[str]:
    rows = [row for row in world.funnel.store.run_findings(run_id) if row.details.get("portion")]
    return [row.work_id for row in rows]


# -- the text is looked for before the paid comparison -----------------------------------------------------


async def test_papers_without_a_text_cost_nothing_and_give_their_place_to_others(world: Any) -> None:
    dry = silent(*range(1, 16))
    world.science.closed = {one.id for one in dry}
    world.science.words = {WORDS: [*dry, *(paper(n) for n in range(30, 40))]}
    run = await search(world)
    assert not {one.id for one in dry} & set(world.novelty.checked), (
        "compared, and only then found unreadable"
    )
    assert run.budget.used == len(world.novelty.checked) == 10
    assert len(on_the_screen(world, run.id)) == 4
    assert {one.work.id for one in await found(world, run.id)} == {f"W{n}" for n in range(30, 40)}


async def test_the_search_says_how_many_had_no_text(world: Any) -> None:
    world.science.words = {WORDS: [*silent(1, 2), paper(3)]}
    world.science.closed = {"W1", "W2"}
    run = await search(world)
    one = await card(world, run.id)
    assert (one.fit, one.new, one.no_text) == (3, 1, 2)
    assert run.counters.no_text == 2


async def test_a_paper_with_an_abstract_stays_when_its_page_is_closed(world: Any) -> None:
    world.science.words = {WORDS: [paper(1), paper(2)]}
    world.science.closed = {"W1"}
    run = await search(world)
    assert {one.work.id for one in await found(world, run.id)} == {"W1", "W2"}
    assert (await card(world, run.id)).no_text == 0


async def test_a_paper_whose_page_did_not_open_can_come_with_the_next_search(world: Any) -> None:
    world.science.words = {WORDS: [*silent(1), paper(2)]}
    world.science.closed = {"W1"}
    first = await search(world)
    assert "W1" not in {one.work.id for one in await found(world, first.id)}
    world.science.closed = set()
    world.agent.answers["plan"] = {**world.agent.answers["plan"], "terms": ["episodic recall"]}
    world.science.words = {("openalex", "episodic recall"): [*silent(1), paper(2), paper(3)]}
    second = await search(world, "эпизоды", topic_id=first.topic_id)
    # The one it could not read before, and a new one. What the topic has already is not offered again.
    assert {one.work.id for one in await found(world, second.id)} == {"W1", "W3"}


# -- one failure holds nobody ------------------------------------------------------------------------------


@pytest.mark.parametrize("broken", ["W1", "W3", "W5"])
async def test_a_page_that_breaks_the_connection_holds_no_other_paper(world: Any, broken: str) -> None:
    world.science.words = {WORDS: [paper(n) for n in range(1, 6)]}
    real = world.science.open_text_url

    async def breaks(work_id: str, *, run_id: Any = None) -> Any:
        if work_id == broken:
            raise ScienceUnavailable()
        return await real(work_id, run_id=run_id)

    world.science.open_text_url = breaks
    run = await search(world)
    assert (run.state, run.stop_reason) == ("done", "completed")
    # The abstract of the broken one is known, so it stays as well.
    assert {one.work.id for one in await found(world, run.id)} == {f"W{n}" for n in range(1, 6)}
    assert len(on_the_screen(world, run.id)) == 4


def _breaks(_request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("connection reset")


async def test_a_broken_connection_to_a_catalogue_is_tried_once_more(gateway: Any, bases: Bases) -> None:
    await enable(gateway)
    bases.on("api.openalex.org", "/works", [_breaks, ok_json({"results": [], "meta": {"count": 0}})])
    assert (await gateway.search(asked_for("sleep"))).works == []
    assert bases.hosts().count("api.openalex.org") == 2


async def test_a_catalogue_that_stays_away_is_not_asked_for_ever(gateway: Any, bases: Bases) -> None:
    await enable(gateway)
    bases.on("api.openalex.org", "/works", _breaks)
    with pytest.raises(ScienceUnavailable):
        await gateway.search(asked_for("sleep"))
    assert bases.hosts().count("api.openalex.org") == 2


async def test_a_refusal_is_an_answer_and_not_a_broken_connection(gateway: Any, bases: Bases) -> None:
    await enable(gateway)
    bases.on("api.openalex.org", "/works", lambda _request: httpx.Response(500, json={}))
    with pytest.raises(ScienceUnavailable):
        await gateway.search(asked_for("sleep"))
    assert bases.hosts().count("api.openalex.org") == 1


async def test_a_broken_page_of_a_paper_is_tried_once_more(gateway: Any, bases: Bases) -> None:
    from datetime import UTC, datetime

    from skaz.knowledge.api.schemas_science import KbScienceLocation
    from tests.knowledge.test_b1_science import article_html

    url = "https://journal.example.org/articles/s41-7730"
    one = paper(1, abstract=None, locations=[KbScienceLocation(url=url, kind="open_page", open_access=True)])
    await enable(gateway)
    gateway.store.save_works([one], datetime.now(UTC))
    bases.on(
        "journal.example.org",
        "/articles/s41-7730",
        [_breaks, ok_bytes(article_html("Sleep begins later after coffee."), "text/html")],
    )
    assert await gateway.open_text_url(one.id) == url


# -- what the model left out -------------------------------------------------------------------------------


class Compares:
    """The user's agent comparing with the wiki. ``answers``: what it says each time, by the title."""

    id = "codex"

    def __init__(self, *answers: Any) -> None:
        self.answers, self.prompts = list(answers), []  # type: list[Any], list[str]

    async def run(self, turn: Any) -> Any:
        from skaz.knowledge.agents.engine import Completed, TextDelta

        prompt = "\n".join(message.content for message in turn.messages)
        self.prompts.append(turn.messages[-1].content if len(turn.messages) > 1 else prompt)
        say = self.answers[min(len(self.prompts), len(self.answers)) - 1]
        works = []
        for part in turn.messages[0].content.split("Work W")[1:]:
            number, title = part.split("\n", 1)[0].strip(), part.split("Title: ", 1)[1].split("\n", 1)[0]
            if (thesis := say(title)) is not None:
                works.append({"work": f"W{number}", "theses": [thesis]})
        yield TextDelta(turn.run_id, json.dumps({"works": works}))
        yield Completed(turn.run_id)


NEW = {"text": "Says a thing", "label": "new", "refs": []}


def comparing(world: Any, *answers: Any) -> Compares:
    agent = Compares(*answers)
    world.funnel.novelty = AgentNoveltyChecker(WikiClaims(world.kb.db), lambda: QueryRegistry(world, agent))
    return agent


def _but(*titles: str) -> Any:
    return lambda title: None if title in titles else NEW


async def test_a_paper_the_model_left_out_is_asked_about_again(world: Any) -> None:
    papers = [paper(n) for n in range(1, 6)]
    agent = comparing(world, _but(papers[2].title), _but())
    world.science.words = {WORDS: papers}
    run = await search(world)
    assert {one.work.id for one in await found(world, run.id)} == {one.id for one in papers}
    assert len(agent.prompts) == 2 and papers[2].title in agent.prompts[1]
    # A second full comparison of what is already answered would be paid for nothing.
    assert not [one.title for one in papers if one.id != "W3" and f"Title: {one.title}\n" in agent.prompts[1]]
    (third,) = [one for one in await found(world, run.id) if one.work.id == "W3"]
    assert "New compared with your wiki." in third.reason


async def test_a_paper_the_model_left_out_twice_is_shown_as_not_compared(world: Any) -> None:
    papers = [paper(n) for n in range(1, 6)]
    agent = comparing(world, _but(papers[1].title, papers[3].title))
    world.science.words = {WORDS: papers}
    run = await search(world)
    shown = {one.work.id: one for one in await found(world, run.id)}
    assert set(shown) == {one.id for one in papers} and len(agent.prompts) == 2
    assert {work_id for work_id, one in shown.items() if "Not compared with your wiki." in one.reason} == {
        "W2",
        "W4",
    }
    assert not [one for one in shown.values() if "New compared" in one.reason and one.work.id in ("W2", "W4")]
    assert shown["W2"].theses == []


async def test_contradicts_without_a_page_does_not_take_the_paper_away(world: Any) -> None:
    papers = [paper(1), paper(2)]
    comparing(
        world,
        lambda title: (
            {"text": "The opposite is true", "label": "contradicts", "refs": []}
            if title == papers[1].title
            else NEW
        ),
    )
    world.science.words = {WORDS: papers}
    run = await search(world)
    shown = {one.work.id: one for one in await found(world, run.id)}
    assert set(shown) == {"W1", "W2"}
    # SKAZ does not repeat a contradiction that points at nothing.
    assert "ontradicts" not in shown["W2"].reason and shown["W2"].label != "contradicts"


# -- one record of one paper -------------------------------------------------------------------------------


def _dated(one: Any, day: date) -> Any:
    return one.model_copy(
        update={
            "publication": KbPublicationDate(
                year=day.year, date=day, precision="day", origin="openalex", evidence_url=None
            )
        }
    )


@pytest.mark.parametrize("newest_first", [False, True])
def test_the_fuller_record_survives_a_merge(newest_first: bool) -> None:
    title = "Reflective memory for long running language agents"
    old = _dated(paper(1, title, cited=400, refs=["W8", "W9"]), date(2023, 1, 1))
    late = _dated(paper(2, title, cited=3, abstract=None, refs=["W9", "W10"]), date(2024, 5, 1))
    (one,) = deduplicate_works([late, old] if newest_first else [old, late])
    assert one.id == "W2" and one.publication.year == 2024, "the newest version is still the one shown"
    assert one.abstract == old.abstract and one.cited_by_count == 400
    assert set(one.referenced_ids) == {"W8", "W9", "W10"}


def test_the_abstract_of_the_newest_version_is_kept_when_it_is_real() -> None:
    title = "Reflective memory for long running language agents"
    fresh = (
        "The new version adds a study of forgetting over a whole year and changes the main conclusion. " * 2
    )
    old = _dated(paper(1, title, cited=400), date(2023, 1, 1))
    late = _dated(paper(2, title, cited=3, abstract=fresh), date(2024, 5, 1))
    (one,) = deduplicate_works([old, late])
    assert one.abstract == fresh and one.cited_by_count == 400


# -- pages are opened side by side -------------------------------------------------------------------------


@pytest.mark.parametrize("abstracts", [True, False])
async def test_pages_are_opened_side_by_side_and_the_order_stays(world: Any, abstracts: bool) -> None:
    facts: dict[str, Any] = {} if abstracts else {"abstract": None}
    papers = [paper(n, cited=9000 - 1000 * n, **facts) for n in range(1, 9)]
    world.science.words = {WORDS: papers}
    real, now, most = world.science.open_text_url, 0, 0

    async def slowly(work_id: str, *, run_id: Any = None) -> Any:
        nonlocal now, most
        now, most = now + 1, max(most, now + 1)
        try:
            await asyncio.sleep(0.005 * (10 - int(work_id[1:])))  # the best ones answer last
            return await real(work_id, run_id=run_id)
        finally:
            now -= 1

    world.science.open_text_url = slowly
    run = await search(world)
    assert 2 <= most <= 4, most
    assert set(on_the_screen(world, run.id)) == {"W1", "W2", "W3", "W4"}
    page = await world.funnel.findings(run_id=run.id, limit=100)
    assert [one.work.id for group in page.groups for one in group.findings] == [one.id for one in papers]
