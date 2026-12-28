"""The Study calendar and recall measurements for the same cards a review can open."""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Any, TypedDict

from .scheduling import CardState, Pick
from .store import ReviewDay


@dataclass(frozen=True)
class Deck:
    page_id: str
    folder: str
    states: list[CardState]
    sources: tuple[str, ...]


@dataclass
class Recall:
    reviews: int = 0
    recalled: int = 0

    def add(self, day: ReviewDay) -> None:
        self.reviews += day.reviews
        self.recalled += day.recalled

    def stats(self) -> dict[str, float | None]:
        return {"value": self.recalled / self.reviews if self.reviews else None, "reviews": self.reviews}


def _monday(day: date) -> date:
    return day - timedelta(days=day.weekday())


class Day(TypedDict):
    day: date
    count: int


def _days(start: date, length: int, counts: Counter[date]) -> list[Day]:
    days = (start + timedelta(days=i) for i in range(length))
    return [{"day": day, "count": counts[day]} for day in days]


def overview(
    decks: Sequence[Deck],
    order: Pick,
    today: date,
    local_day: Callable[[datetime], str],
    history: Sequence[ReviewDay],
    titles: Mapping[str, str],
) -> dict[str, Any]:
    monday = _monday(today)
    counts: Counter[date] = Counter()
    recall = Recall()
    by_week: defaultdict[date, Recall] = defaultdict(Recall)
    by_page: defaultdict[str, Recall] = defaultdict(Recall)
    for day in history:
        counts[day.day] += day.total
        recall.add(day)
        by_week[_monday(day.day)].add(day)
        by_page[day.page_id].add(day)

    selected = set(order.card_ids)
    forecast: Counter[date] = Counter()
    due = 0
    stats = []
    for deck in decks:
        live = [state for state in deck.states if not state.suspended]
        scheduled = [at for state in live if (at := state.due) is not None]
        for at in scheduled:
            forecast[max(today, date.fromisoformat(local_day(at)))] += 1
        # Selected non-new cards are exactly the due part of the shared pick.
        deck_due = sum(state.card_id in selected and not state.is_new for state in live)
        due += deck_due
        stats.append({
            "page_id": deck.page_id,
            "cards": len(live),
            "due": deck_due,
            "retention": by_page[deck.page_id].stats(),
            "next_due": min(scheduled, default=None),
            "sources": [{"material_id": key, "title": titles[key]} for key in deck.sources if key in titles],
        })

    starts = (monday - timedelta(weeks=i) for i in range(11, -1, -1))
    ready = len(order.card_ids)
    week = _days(monday, 7, counts)
    upcoming = _days(today, 14, forecast)
    return {
        "ready": ready,
        "due": due,
        "new": ready - due,
        "estimated_minutes": (ready + 1) // 2,  # The Study header budgets half a minute per card.
        "week": week,
        "active_days": sum(day["count"] > 0 for day in week),
        "retention": recall.stats(),
        "weeks": [{"start": start, **by_week[start].stats()} for start in starts],
        "forecast": upcoming,
        "forecast_total": sum(day["count"] for day in upcoming),
        "decks": stats,
    }
