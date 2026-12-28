"""Decisions by a model of a subscription, on ``FakeEngine``: batching, reading and failures only."""
from __future__ import annotations

import json
import sqlite3

from skaz.knowledge.agents.engine import AgentTurn, Completed, Failed, TextDelta
from skaz.knowledge.agents.fake import FakeEngine, ScriptItem
from skaz.knowledge.decisions.protocol import (
    Answer,
    ChoiceAnswer,
    ChoiceQuestion,
    ScoreAnswer,
    ScoreQuestion,
    Undecided,
    YesNoAnswer,
    YesNoQuestion,
)
from skaz.knowledge.decisions.subscription import (
    BATCH_ITEMS,
    UNREADABLE,
    UNSURE,
    DecisionAgent,
    SubscriptionDecider,
    batches,
    prompt,
)
from skaz.knowledge.store.schema import decisions as schema

LUNA = DecisionAgent("codex", "gpt-6-luna", "low")


def says(*answers: tuple[int, str]) -> str:
    return json.dumps({"answers": [{"item": item, "answer": answer} for item, answer in answers]})


def decider(text: str, seen: list[tuple[str, Answer]] | None = None,
            failure: Failed | None = None) -> tuple[SubscriptionDecider, FakeEngine]:
    def script(_turn: AgentTurn) -> list[ScriptItem]:
        return [failure] if failure is not None else [TextDelta("", text), Completed("", None)]

    engine = FakeEngine("codex", script=script)

    async def known(_engine: str) -> FakeEngine:
        return engine

    layer = SubscriptionDecider(known, LUNA, observer=None if seen is None else (
        lambda _decider, primitive, answer, _ms: seen.append((primitive, answer))))
    return layer, engine


async def test_every_kind_of_question_goes_in_one_request() -> None:
    seen: list[tuple[str, Answer]] = []
    layer, engine = decider(says((1, "2"), (2, "yes"), (3, "3"), (4, "unsure")), seen)
    answers = await layer.ask_many([
        ChoiceQuestion("state A", "Which?", ("first", "second")), YesNoQuestion("state A", "Same?"),
        ScoreQuestion("state B", "How close?", (1, 5)), YesNoQuestion("state B", "Link?")])
    assert answers == [ChoiceAnswer("second", {"first": 0.0, "second": 1.0}, 1.0), YesNoAnswer(1.0),
                       ScoreAnswer(3, {3: 1.0}), Undecided(UNSURE)]
    assert len(engine.turns) == 1 and engine.turns[0].messages[0].content.count("state A") == 1
    assert [primitive for primitive, _answer in seen] == ["choice", "noul", "score", "noul"]


async def test_an_unusable_or_missing_answer_is_undecided() -> None:
    layer, _engine = decider(says((1, "7"), (2, "maybe")))
    question = ChoiceQuestion("s", "Which?", ("a", "b"))
    assert list(await layer.ask_many([question, YesNoQuestion("s", "?"), question])) == [
        Undecided(UNREADABLE)] * 3
    broken, _engine = decider("I think the first one.")
    assert await broken.ask(question) == Undecided(UNREADABLE)


async def test_answers_that_cannot_be_told_apart_are_not_used() -> None:
    three = [YesNoQuestion(f"s{number}", "?") for number in range(3)]
    from_zero, _engine = decider(says((0, "yes"), (1, "no"), (2, "yes")))
    assert list(await from_zero.ask_many(three)) == [Undecided(UNREADABLE)] * 3
    twice, _engine = decider(says((1, "yes"), (1, "no"), (2, "no"), (2, "no"), (3, "yes")))
    assert list(await twice.ask_many(three)) == [Undecided(UNREADABLE), YesNoAnswer(0.0), YesNoAnswer(1.0)]


async def test_an_agent_that_keeps_failing_is_not_asked_for_every_batch() -> None:
    layer, engine = decider("", failure=Failed("", "limit", "Codex reached its limit."))
    questions = [YesNoQuestion(f"s{number}", "?") for number in range(BATCH_ITEMS * 8)]
    answers = await layer.ask_many(questions)
    assert len(engine.turns) < 5 and set(map(str, answers)) == {str(Undecided("Codex reached its limit."))}


async def test_a_failed_agent_hands_the_question_to_the_writer() -> None:
    layer, _engine = decider("", failure=Failed("", "limit", "Codex reached its limit."))
    answer = await layer.ask(YesNoQuestion("s", "?"))
    assert isinstance(answer, Undecided) and answer.transient
    assert answer.reason == "Codex reached its limit."


def test_batches_hold_a_bounded_number_of_questions() -> None:
    questions = [YesNoQuestion(f"state {number}", "?") for number in range(BATCH_ITEMS * 2 + 1)]
    assert [len(batch) for batch in batches(questions)] == [BATCH_ITEMS, BATCH_ITEMS, 1]
    long = [YesNoQuestion("x" * 20_000 + str(number), "?") for number in range(2)]
    assert batches(long) == [[0], [1]]
    assert prompt(questions[:2]).index("state 0") < prompt(questions[:2]).index("Question 1")


def test_the_journal_table_takes_the_new_decider() -> None:
    """v1 allowed two names; its rows survive the copy."""
    connection = sqlite3.connect(":memory:")
    connection.executescript("""
        CREATE TABLE decision_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
            decider TEXT NOT NULL CHECK (decider IN ('openrouter_jev', 'local')),
            primitive TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT,
            elapsed_ms INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX decision_events_by_time ON decision_events(at);
        INSERT INTO decision_events(at, decider, primitive, outcome)
            VALUES ('t', 'local', 'choice', 'decided');
    """)
    connection.executescript(schema.UPGRADES[2])
    connection.execute("INSERT INTO decision_events(at, decider, primitive, outcome) "
                       "VALUES ('t', 'subscription', 'noul', 'undecided')")
    assert connection.execute("SELECT id, decider FROM decision_events ORDER BY id").fetchall() == [
        (1, "local"), (2, "subscription")]
