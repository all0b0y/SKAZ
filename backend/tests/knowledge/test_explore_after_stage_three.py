"""What the check of stage 3 found. Acceptance tests of the audit of 27 December 2026.

The catalogues, the agent and the decision model are fakes: no request leaves and no model is called.
"""
from __future__ import annotations

import inspect
from datetime import date
from typing import Any

import pytest

from skaz.knowledge.explore import service
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_explore_agents import Papers, specialist, topics
from tests.knowledge.test_explore_agents import topic as topic
from tests.knowledge.test_explore_main_agent import FULL
from tests.knowledge.test_explore_rounds import desk as desk
from tests.knowledge.test_explore_rounds import found, paper, search
from tests.knowledge.test_explore_rounds import world as world
from tests.knowledge.test_explore_words_and_years import OPEN, planned, seeded
from tests.knowledge.test_fx3_explore_discuss import env as env


@pytest.mark.parametrize("title", [
    "Corrections to scaling at the Anderson transition",
    "Correction for attenuation in the study of intelligence",
    "Corrections for motion in functional brain imaging",
    "Correction to the Casimir force at finite temperature",
    "Withdrawal for patients with opioid dependence in prison",
])
async def test_a_paper_whose_title_only_begins_like_a_notice_stays(world: Any, title: str) -> None:
    """Losing a real paper is worse than showing a notice: an ordinary word is not enough."""
    world.science.words = {OPEN: [paper(1, title)]}
    run = await search(world)
    assert [one.work.id for one in await found(world, run.id)] == ["W1"]


@pytest.mark.parametrize("title", [
    "Correction for Ivanov et al., Evening light and sleep",
    "Retraction for Ivanov et al., Evening light and sleep",
    "Correction to \u201cEvening light and sleep\u201d",
    "Publisher Correction to Evening light and sleep",
    "Erratum for the paper Evening light and sleep",
    "Corrections: Evening light and sleep",
])
async def test_a_notice_about_one_paper_is_still_left_out(world: Any, title: str) -> None:
    world.science.words = {OPEN: [paper(2, title), paper(1)]}
    run = await search(world)
    assert [one.work.id for one in await found(world, run.id)] == ["W1"]


async def test_the_catalogue_of_citations_is_told_the_last_year(world: Any) -> None:
    planned(world, since_year=2010, until_year=2015)
    world.science.words = {OPEN: [paper(1, year=2012)]}
    world.agent.answers["refine"] = {"closest": [1], "terms": []}
    await search(world, "что писали с 2010 по 2015 год")
    assert world.science.bounds == [("citing", date(2010, 1, 1), date(2015, 12, 31))]


def test_the_search_does_not_look_into_the_signature_of_a_catalogue() -> None:
    assert not hasattr(service, "inspect") and "signature(" not in inspect.getsource(service)


async def test_a_topic_says_how_many_papers_and_lists_them_once(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    seeded(env, paper(7, "Coffee cures everything"), paper(8, "Coffee and sleep"))
    monkeypatch.setattr(env.runtime.kb_explore, "science", Papers(FULL))
    (one,) = await topics(env)
    talk = await specialist(env, one["id"])
    await talk.ask("Какие тут статьи?")
    (line,) = (await talk.data("skaz_topics"))["topics"]
    page = await talk.data("skaz_topics", topic_id=one["id"])
    assert page["papers"] == line["papers"] == 2, "one name means one thing in both answers"
    assert {paper_["work_id"] for paper_ in page["paper_list"]} == {"W7", "W8"}
    assert "paper_count" not in page
