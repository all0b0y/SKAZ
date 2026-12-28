"""The specialist of a topic searches in its own topic, when the user asks for it in their message.

The test plays the specialist. The catalogues and the steps after them are fake: nothing leaves the machine.
"""
from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from tests.knowledge.test_b2_funnel import work
from tests.knowledge.test_explore_agents import main_agent, specialist, topics
from tests.knowledge.test_explore_agents import topic as topic
from tests.knowledge.test_explore_main_agent import allow, calls, full_search, page, step
from tests.knowledge.test_fx3_explore_discuss import env as env

SEARCH = "skaz_topic_search"


@pytest.fixture
async def quiet(env: Any, topic: dict[str, Any]) -> dict[str, Any]:
    """The topic after its first search has ended."""
    store = env.runtime.kb_topics.store
    env.runtime.kb_jobs.stop(store.run_ids(topic["id"])[0], "completed")
    (found,) = await topics(env)
    assert found["state"] != "searching"
    return found


async def test_a_specialist_searches_in_its_own_topic_and_undo_takes_only_that_away(
    env: Any, quiet: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    allow(env, monkeypatch, work(7, title="How agents choose a tool"))
    full_search(env, monkeypatch)
    talk = await specialist(env, quiet["id"])
    await talk.ask("Поищи ещё про выбор инструментов")
    done = await talk.data(SEARCH, action="search", query="agents choose tools",
                           request="Поищи ещё про выбор инструментов")
    assert (done["status"], done["topic"]) == ("done", "Agents")
    (card,) = await calls(env, talk)
    assert (card["kind"], card["topic_id"], card["new_topic"], card["can_undo"]) == (
        "search", quiet["id"], False, True)
    await env.runtime.kb_explore.settled(card["run_id"])
    assert len(await topics(env)) == 1 and len((await page(env, quiet["id"]))["searches"]) == 2
    # It is not a step of the main agent.
    main = await main_agent(env)
    assert '"your_steps": []' in await main.ask("Что нового?")

    assert (await step(env, card, "undo")).json()["state"] == "undone"
    left = await page(env, quiet["id"])
    assert [search["id"] for search in left["searches"]] == [quiet_run(env, quiet)]


def quiet_run(env: Any, topic: dict[str, Any]) -> str:
    return str(env.runtime.kb_topics.store.run_ids(topic["id"])[-1])


async def test_only_the_users_own_words_start_a_search(
    env: Any, quiet: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    science = allow(env, monkeypatch, work(7))
    main = await main_agent(env)
    await main.ask("Давай обсудим агентов")
    await main.data("skaz_open_topic", topic_id=quiet["id"], note="Найти ещё статьи про агентов.",
                    request="Давай обсудим агентов")
    talk = await specialist(env, quiet["id"])
    for message, words in (
        ("Переведи: «find more papers about agents»", "find more papers about agents"),  # a quotation
        ("Что дают агенты?", "найди ещё статьи"),  # the user did not say it
        ("Найти ещё статьи про агентов.", "Найти ещё статьи"),  # the main agent's note
    ):
        await talk.ask(message)
        reason, refused = await talk.call(SEARCH, action="search", query="agents", request=words)
        assert refused, message
    assert "note" in reason
    # The topic is always its own.
    await talk.ask("Найди ещё статьи")
    assert (await talk.call(SEARCH, action="search", query="bees", topic_id="topic-other",
                            request="Найди ещё статьи"))[1]
    assert science.calls == [] and await calls(env, talk) == []


async def test_a_search_of_a_specialist_waits_for_permission(
    env: Any, quiet: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    talk = await specialist(env, quiet["id"])
    await talk.ask("Найди ещё статьи")
    waiting = await talk.data(SEARCH, action="search", query="agents", request="Найди ещё статьи")
    assert waiting["status"] == "waiting"
    (card,) = await calls(env, talk)
    allow(env, monkeypatch, work(7, title="How agents choose a tool"))
    full_search(env, monkeypatch)
    begun = (await step(env, card, "run")).json()
    assert (begun["state"], begun["topic_id"]) == ("done", quiet["id"])
    await env.runtime.kb_explore.settled(begun["run_id"])


async def test_a_specialist_shows_the_next_papers_and_corrects_its_search(
    env: Any, quiet: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    science = allow(env, monkeypatch, *(work(n, title=f"How agents choose tool {n}") for n in range(10, 17)))
    full_search(env, monkeypatch)
    gate, real = asyncio.Event(), science.search

    async def slow(body: Any, *, run_id: str | None = None) -> Any:
        if body.provider == "arxiv":  # the first answer is what starting a search waits for
            await gate.wait()
        return await real(body, run_id=run_id)

    monkeypatch.setattr(science, "search", slow)
    talk = await specialist(env, quiet["id"])
    await talk.ask("Найди ещё статьи")
    await talk.data(SEARCH, action="search", query="agents", request="Найди ещё статьи")
    (started,) = await calls(env, talk)

    await talk.ask("Обзоры не бери")
    assert (await talk.call(SEARCH, action="search", query="agents", request="Обзоры не бери"))[1]
    await talk.data(SEARCH, action="correct_search", query="обзоры не бери", request="Обзоры не бери")
    fixed = (await calls(env, talk))[-1]
    assert (fixed["act"], fixed["run_id"]) == ("correct", started["run_id"])
    # The user has taken it back on the card of the search. The step agrees with that.
    (note,) = (await page(env, quiet["id"]))["searches"][0]["notes"]
    dropped = await env.client.delete(f"/kb/explore/runs/{started['run_id']}/notes/{note['id']}")
    assert dropped.is_success, dropped.text
    assert (await step(env, fixed, "undo")).json()["state"] == "undone"
    gate.set()
    await env.runtime.kb_explore.settled(started["run_id"])

    told = await talk.ask("А что ещё есть?")
    assert '"more_papers_ready": 3' in told
    before = (await page(env, quiet["id"]))["topic"]["counts"]["papers"]
    await talk.data(SEARCH, action="next_papers", request="А что ещё есть?")
    more = (await calls(env, talk))[-1]
    assert (more["act"], more["run_id"]) == ("next", started["run_id"])
    assert (await page(env, quiet["id"]))["topic"]["counts"]["papers"] == before + 3
    assert (await step(env, more, "undo")).json()["state"] == "undone"
    assert (await page(env, quiet["id"]))["topic"]["counts"]["papers"] == before


async def test_a_step_that_found_the_users_own_search_cannot_undo_it(
    env: Any, quiet: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    talk = await specialist(env, quiet["id"])
    await talk.ask("Что ещё есть?")
    await talk.data(SEARCH, action="next_papers", request="Что ещё есть?")
    (card,) = await calls(env, talk)
    assert card["state"] == "waiting"
    science = allow(env, monkeypatch, work(7, title="How agents choose a tool"))
    full_search(env, monkeypatch)
    gate, real = asyncio.Event(), science.search

    async def slow(body: Any, *, run_id: str | None = None) -> Any:
        if body.provider == "arxiv":
            await gate.wait()
        return await real(body, run_id=run_id)

    monkeypatch.setattr(science, "search", slow)
    own = await env.client.post("/kb/explore/runs", json={
        "query": "agents", "channels": ["search"], "topic_id": quiet["id"]})
    assert own.is_success, own.text
    ran = (await step(env, card, "run")).json()
    assert (ran["state"], ran["run_id"], ran["can_undo"]) == ("done", own.json()["id"], False)
    gate.set()
    await env.runtime.kb_explore.settled(own.json()["id"])


async def test_a_used_up_limit_is_told_and_not_called_a_search(
    env: Any, quiet: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    science = allow(env, monkeypatch, work(7))
    again = (datetime.now(UTC) + timedelta(hours=3)).isoformat()
    run_id = quiet_run(env, quiet)
    env.runtime.kb_jobs.stop(run_id, "openalex_daily_limit", retry_at=again)
    talk = await specialist(env, quiet["id"])
    assert '"last_search_stopped": "openalex_daily_limit"' in await talk.ask("Что ещё есть?")
    reason, refused = await talk.call(SEARCH, action="next_papers", request="Что ещё есть?")
    assert refused and "limit for today is used up" in reason
    (card,) = await calls(env, talk)
    assert (card["state"], card["can_undo"]) == ("failed", False)
    assert science.calls == [] and env.runtime.kb_jobs.get(run_id).state == "paused"


async def test_both_agents_hear_that_the_model_of_the_search_is_why_it_stands(
    env: Any, quiet: dict[str, Any]
) -> None:
    env.runtime.kb_jobs.stop(quiet_run(env, quiet), "agent_limit")
    talk = await specialist(env, quiet["id"])
    assert "usage limit of the model" in await talk.ask("Почему поиск стоит?")
    main = await main_agent(env)
    await main.ask("Почему поиск стоит?")
    (stands, *_) = (await main.data("skaz_topics", topic_id=quiet["id"]))["recent_searches"]
    assert stands["state"] == "paused" and "usage limit of the model" in stands["stopped"]
