"""The Study overview, its shared review queue and library exam date."""

from __future__ import annotations

import asyncio
import sqlite3
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx
import pytest

from skaz.knowledge.chats.store import WIKI_STUDY_CHAT_ID
from skaz.knowledge.store.schema import apply_schemas, study
from skaz.knowledge.study.scheduling import CardState, review
from skaz.knowledge.study.store import Review

from . import test_s_study as support

world = support.world
NOW = datetime(2026, 6, 16, 22, 30, tzinfo=UTC)
TODAY = date(2026, 6, 17)


def _local_day(moment: datetime) -> str:
    return (moment + timedelta(hours=3)).date().isoformat()


def _scheduled(page_id: str, card_id: str, due: datetime, *, hidden: bool = False) -> CardState:
    state, _ = review(CardState(card_id, page_id), "good", mode="due", at=NOW - timedelta(days=8))
    assert state.fsrs
    return replace(state, fsrs={**state.fsrs, "due": due.isoformat()}, suspended=hidden)


async def _deck(world: Any) -> tuple[str, list[str]]:
    runtime, library, _ = world
    block = await support._deck(runtime, library)
    saved = await asyncio.to_thread(runtime.kb_study.save, block.id, "allow")
    return saved.page_id, await asyncio.to_thread(support._ids, runtime, saved)


async def test_ready_and_just_five_share_a_queue_and_charge_the_origin_folder(
    world: Any, kb_client: httpx.AsyncClient,
) -> None:
    service = world[0].kb_study
    service._clock = lambda: NOW
    service._local_day = _local_day
    a, first = await _deck(world)
    b, second = await _deck(world)
    archived, _ = await _deck(world)
    await asyncio.to_thread(service.shelf.archive, archived)
    await asyncio.to_thread(service.store.put_cards, [
        _scheduled(a, first[0], NOW),
        _scheduled(b, second[1], NOW - timedelta(days=3)),
    ], NOW.isoformat())
    await asyncio.to_thread(service.set_new_per_day, 3)
    before = service.store.blocks_of_chat(WIKI_STUDY_CHAT_ID)

    data = (await kb_client.get("/kb/study/overview")).json()
    assert service.store.blocks_of_chat(WIKI_STUDY_CHAT_ID) == before
    assert {d["page_id"] for d in data["decks"]} == {a, b}
    assert (data["ready"], data["due"], data["new"]) == (5, 2, 3)
    assert data["estimated_minutes"] == 3
    assert data["retention"] == {"value": None, "reviews": 0}
    assert all(week["value"] is None and week["reviews"] == 0 for week in data["weeks"])
    start = (await kb_client.post("/kb/study/review", json={})).json()
    assert start["chat_id"] == WIKI_STUDY_CHAT_ID
    block = start["study"]
    assert block["place"] == "panel" and block["title"] == "2 decks"
    assert block["mode"] == "due" and block["total"] == data["ready"] and block["held_back"] == 1
    assert [card["id"] for card in block["cards"][:2]] == [second[1], first[0]]

    limited = (await kb_client.post("/kb/study/review", json={"limit": 1})).json()["study"]
    assert [card["id"] for card in limited["cards"]] == [second[1]]
    five = (await kb_client.post("/kb/study/review", json={"limit": 5})).json()["study"]
    assert five["mode"] == "due" and five["total"] == 5
    for index, card in enumerate(five["cards"]):
        grade = "easy" if index % 2 else "good"
        graded = await kb_client.post(f"/kb/study/{five['id']}/grade",
                                      json={"item_id": card["id"], "grade": grade})
        assert graded.status_code == 200, graded.text
        assert service.store.last_rating(card["id"]) == (4 if grade == "easy" else 3)
        saved = service.store.cards([card["id"]])[card["id"]]
        assert saved.page_id == card["page_id"]
        assert saved.due is not None and saved.due > NOW
    assert service.store.new_today(TODAY.isoformat()) == {service._page_folder(a): 3}
    after = (await kb_client.get("/kb/study/overview")).json()
    assert (after["ready"], after["due"], after["new"]) == (0, 0, 0)
    assert after["retention"] == {"value": 1.0, "reviews": 2}
    assert (await kb_client.post("/kb/study/review", json={})).json()["study"]["cards"] == []
    request = {"page_ids": [b, b], "mode": "all"}
    practice = (await kb_client.post("/kb/study/review", json=request)).json()["study"]
    assert [card["id"] for card in practice["cards"]] == second
    for value in [0, 501]:
        assert (await kb_client.post("/kb/study/review", json={"limit": value})).status_code == 422


async def test_calendar_and_recall_use_local_days_and_include_different_reviews(
    world: Any, kb_client: httpx.AsyncClient,
) -> None:
    service = world[0].kb_study
    service._clock = lambda: NOW
    service._local_day = _local_day
    a, first = await _deck(world)
    b, second = await _deck(world)

    def row(page: str, days: int, rating: int, mode: str = "due", *,
            scheduled: bool = True, new: bool = False) -> Review:
        moment = NOW - timedelta(days=days)
        key = first[0] if page == a else second[0]
        return Review(key, page, "", rating, mode, scheduled, new, moment.isoformat(), _local_day(moment))

    await asyncio.to_thread(service.store.add_reviews, [
        row(a, 0, 1), row(a, 1, 2, "new"), row(a, 2, 4), row(b, 3, 1), row(b, 83, 3), row(b, 84, 4),
        row(a, 0, 1, "quick10"), row(a, 0, 1, "all"), row(a, 1, 1, "hard"),
        row(a, 0, 3, scheduled=False), row(a, 0, 3, new=True),
    ])
    await asyncio.to_thread(service.store.put_cards, [_scheduled(a, first[0], NOW)], NOW.isoformat())
    response = await kb_client.post(f"/kb/study/decks/{a}/marks",
                                    json={"item_ids": [first[0]], "mark": "known"})
    assert response.status_code == 200
    data = (await kb_client.get("/kb/study/overview")).json()
    assert data["week"][0]["day"] == "2026-06-15"
    assert [day["count"] for day in data["week"]] == [1, 2, 6, 0, 0, 0, 0]
    assert data["active_days"] == 3
    assert data["retention"] == {"reviews": 5, "value": 3 / 5}
    by_deck = {deck["page_id"]: deck["retention"] for deck in data["decks"]}
    assert by_deck[a] == {"reviews": 3, "value": pytest.approx(2 / 3)}
    assert by_deck[b] == {"reviews": 2, "value": 0.5}
    weeks = data["weeks"]
    assert len(weeks) == 12 and weeks[0]["start"] == "2026-03-30"
    assert weeks[-2] == {"start": "2026-06-08", "value": 0, "reviews": 1}
    assert weeks[-1] == {"start": "2026-06-15", "value": pytest.approx(2 / 3), "reviews": 3}


async def test_forecast_starts_with_overdue_and_the_rest_of_the_local_day(
    world: Any, kb_client: httpx.AsyncClient,
) -> None:
    service = world[0].kb_study
    service._clock = lambda: NOW
    service._local_day = _local_day
    a, first = await _deck(world)
    b, second = await _deck(world)
    await asyncio.to_thread(service.store.put_cards, [
        _scheduled(a, first[0], NOW - timedelta(days=3)),
        _scheduled(a, first[1], NOW + timedelta(hours=22, minutes=29)),
        _scheduled(a, first[2], NOW - timedelta(days=4), hidden=True),
        _scheduled(b, second[0], NOW + timedelta(hours=22, minutes=30)),
        _scheduled(b, second[1], NOW + timedelta(days=13)),
    ], NOW.isoformat())
    data = (await kb_client.get("/kb/study/overview")).json()
    assert data["forecast"][0]["day"] == TODAY.isoformat()
    assert [day["count"] for day in data["forecast"]] == [2, 1, *([0] * 11), 1]
    assert data["forecast_total"] == 4
    assert data["ready"] == 2 and data["due"] == 1 and data["new"] == 1
    decks = {deck["page_id"]: deck for deck in data["decks"]}
    assert (decks[a]["cards"], decks[a]["due"]) == (2, 1)
    assert (decks[b]["cards"], decks[b]["due"]) == (3, 0)
    assert datetime.fromisoformat(decks[a]["next_due"]) == NOW - timedelta(days=3)
    sources = decks[a]["sources"]
    assert [source["material_id"] for source in sources] == [world[1].lecture, world[1].textbook]
    assert all(source["title"] for source in sources)
    await asyncio.to_thread(service.store.put_cards, [
        _scheduled(b, second[2], NOW + timedelta(days=14)),
    ], NOW.isoformat())
    later = (await kb_client.get("/kb/study/overview")).json()
    assert later["forecast_total"] == 4 and later["new"] == 0


async def test_exam_date_survives_budget_changes_and_can_be_cleared(
    world: Any, kb_client: httpx.AsyncClient,
) -> None:
    path = "/kb/study/settings"
    settings = {"new_per_day": 8, "exam_date": "2028-02-29"}
    assert (await kb_client.patch(path, json=settings)).json() == {**settings, "agent": None}
    await kb_client.patch(path, json={"new_per_day": 1})
    assert (await kb_client.get(path)).json() == {**settings, "new_per_day": 1, "agent": None}
    invalid = await kb_client.patch(path, json={**settings, "exam_date": "2027-02-29"})
    assert invalid.status_code == 422
    await kb_client.patch(path, json={"new_per_day": 2, "exam_date": None})
    assert (await kb_client.get(path)).json() == {"new_per_day": 2, "exam_date": None, "agent": None}


def test_study_review_index_on_new_and_upgraded_libraries() -> None:
    db = sqlite3.connect(":memory:")
    apply_schemas(db, [study])
    for _ in range(2):
        assert [row[2] for row in db.execute("PRAGMA index_info(study_reviews_by_page)")] == [
            "page_id", "local_day",
        ]
        db.execute("DROP INDEX study_reviews_by_page")
        db.execute("UPDATE schema_versions SET version=1 WHERE name='study'")
        apply_schemas(db, [study])
    db.close()
