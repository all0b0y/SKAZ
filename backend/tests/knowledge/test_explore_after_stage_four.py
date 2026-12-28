"""What the check of stage 4 found. Acceptance tests of the audit of 27 December 2026.

The catalogues, the agent and the decision model are fakes: no request leaves and no model is called.
"""
from __future__ import annotations

import asyncio
from typing import Any

import pytest

from skaz.knowledge.explore.novelty import AgentNoveltyChecker, WikiClaims
from skaz.knowledge.explore.own_request import own_request
from skaz.knowledge.explore.which_topic import marks
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_b2_funnel import work
from tests.knowledge.test_explore_agents import specialist
from tests.knowledge.test_explore_agents import topic as topic
from tests.knowledge.test_explore_nothing_lost import NEW, Compares
from tests.knowledge.test_explore_rounds import desk as desk
from tests.knowledge.test_explore_rounds import found, paper, search
from tests.knowledge.test_explore_rounds import world as world
from tests.knowledge.test_explore_specialist_search import SEARCH, allow, calls, full_search
from tests.knowledge.test_explore_specialist_search import quiet as quiet
from tests.knowledge.test_explore_words_and_years import OPEN, wiki_page
from tests.knowledge.test_fx1_explore_search import QueryRegistry
from tests.knowledge.test_fx3_explore_discuss import env as env

# -- a request with a negation in it -----------------------------------------------------------------------


@pytest.mark.parametrize(("message", "words"), [
    # A polite request in Russian and English often has a negation, and it forbids nothing.
    ("Не мог бы ты закрепить эту тему?", "закрепить эту тему"),
    ("Не мог бы ты закрепить эту тему?", "Не мог бы ты закрепить эту тему?"),
    ("Почему бы не поискать ещё?", "поискать ещё"),
    ("Не забудь добавить её в материалы", "добавить её в материалы"),
    ("Why don't you search for more papers?", "search for more papers"),
    ("Don't forget to pin this topic", "pin this topic"),
    # The negation belongs to another word, and people leave out commas.
    ("Я ничего не понял найди ещё статей про сон", "найди ещё статей про сон"),
    ("если не трудно закрепи тему", "закрепи тему"),
    ("эта тема мне не нужна\nубери её в архив", "убери её в архив"),
    ("Мне не хватает статей про дозу (найди ещё)", "найди ещё"),
    ("There are no reviews here so search for reviews", "search for reviews"),
    ("Нет закрепи тему", "закрепи тему"),
])
def test_a_negation_that_forbids_nothing_leaves_the_request_alone(message: str, words: str) -> None:
    assert own_request(message, words) is None


@pytest.mark.parametrize(("message", "words"), [
    ("Не закрепляй тему", "закрепляй тему"),
    ("Не надо сейчас ничего искать", "искать"),
    ("Не хочу, чтобы ты искал ещё", "искал ещё"),
    ("Я не просил искать ещё", "искать ещё"),
    ("Нельзя убирать тему в архив", "убирать тему в архив"),
    ("Не ищи и не добавляй ничего", "добавляй ничего"),
    ("Не нужно ни закреплять тему, ни искать", "закреплять тему"),
    ("I do not want you to search again", "search again"),
    ("Never add papers yourself", "add papers yourself"),
    ("Не закрепляй тему", "Не закрепляй тему"),
])
def test_a_negation_that_forbids_the_action_still_does(message: str, words: str) -> None:
    assert own_request(message, words) is not None


@pytest.mark.parametrize(("message", "words"), [
    ("Не про животных, пожалуйста", "Не про животных"),
    ("Не на мышах, а на людях", "Не на мышах, а на людях"),
    ("Мне нужны не мыши, а подростки", "не мыши, а подростки"),
    ("Не бери обзоры", "Не бери обзоры"),
    ("Don't take reviews", "Don't take reviews"),
])
def test_a_correction_may_say_what_is_not_wanted(message: str, words: str) -> None:
    assert own_request(message, words, correction=True) is None


@pytest.mark.parametrize(("message", "words"), [
    ("Не бери обзоры", "бери обзоры"),  # without its negation the correction says the opposite
    ("Не надо про животных", "про животных"),
    ("Автор пишет: «не берите обзоры»", "не берите обзоры"),
])
def test_a_correction_is_still_the_users_and_whole(message: str, words: str) -> None:
    assert own_request(message, words, correction=True) is not None


async def test_the_agent_can_pass_a_correction_that_begins_with_a_negation(
    env: Any, quiet: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    science = allow(env, monkeypatch, *(work(n, title=f"How agents choose tool {n}") for n in range(10, 17)))
    full_search(env, monkeypatch)
    gate, real = asyncio.Event(), science.search

    async def slow(body: Any, *, run_id: str | None = None) -> Any:
        if body.provider == "arxiv":
            await gate.wait()
        return await real(body, run_id=run_id)

    monkeypatch.setattr(science, "search", slow)
    talk = await specialist(env, quiet["id"])
    await talk.ask("Найди ещё статьи")
    await talk.data(SEARCH, action="search", query="agents", request="Найди ещё статьи")
    (started,) = await calls(env, talk)
    await talk.ask("Не бери обзоры")
    # The same words start nothing new: only a correction may consist of what is not wanted.
    assert (await talk.call(SEARCH, action="next_papers", request="Не бери обзоры"))[1]
    await talk.data(SEARCH, action="correct_search", query="не бери обзоры", request="Не бери обзоры")
    assert (await calls(env, talk))[-1]["act"] == "correct"
    gate.set()
    await env.runtime.kb_explore.settled(started["run_id"])


# -- short words and words with digits ---------------------------------------------------------------------


@pytest.mark.parametrize(("words", "text", "left"), [
    ("что у нас по AI", "Aircraft engines", set()),
    ("что у нас по AI", "AI in clinics", {"ai"}),
    ("Поищи про ИИ", "Иисус в живописи", set()),
    ("5G", "5G networks", {"5g"}),
])
def test_a_short_word_names_a_topic_only_as_a_whole(words: str, text: str, left: set[str]) -> None:
    assert marks(words, text) & {"ai", "ии", "5g"} == left


async def test_the_wiki_is_searched_for_a_word_with_a_digit_too(world: Any) -> None:
    claim = "Излучение 5G ниже допустимых уровней."
    wiki_page(world, 1, "Связь", claim)
    wiki_page(world, 2, "Кофеин и сон", "Кофеин сокращает общее время сна.")
    agent = Compares(lambda title: NEW)
    world.funnel.novelty = AgentNoveltyChecker(WikiClaims(world.kb.db), lambda: QueryRegistry(world, agent))
    world.science.words = {OPEN: [paper(1, "Exposure near base stations")]}
    await search(world, "5G и здоровье")
    (prompt,) = agent.prompts
    assert claim in prompt and "Кофеин" not in prompt


# -- a notice ----------------------------------------------------------------------------------------------


@pytest.mark.parametrize("title", [
    "Errata in medical publications", "Author corrections in biomedical journals: a survey"])
async def test_a_study_of_notices_is_a_paper(world: Any, title: str) -> None:
    world.science.words = {OPEN: [paper(1, title)]}
    run = await search(world)
    assert [one.work.id for one in await found(world, run.id)] == ["W1"]


async def test_a_notice_with_the_place_after_a_colon_is_not(world: Any) -> None:
    world.science.words = {OPEN: [paper(2, "Correction in: Evening light and sleep"), paper(1)]}
    run = await search(world)
    assert [one.work.id for one in await found(world, run.id)] == ["W1"]
