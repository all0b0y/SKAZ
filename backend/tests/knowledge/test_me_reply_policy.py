"""Independent observations of reply selection and component management."""
from __future__ import annotations

from pathlib import Path

import pytest

from skaz.knowledge.chats.model import MessageInput
from skaz.knowledge.me import MeConflict
from skaz.knowledge.me.experience import (
    Attempt,
    Outcome,
    Reaction,
    ReplyExperience,
    Situation,
    _explicit_format,
    feedback,
    ranked_evidence,
    updated,
    words,
)
from skaz.knowledge.me.graph import GraphControls, GraphState, MeGraphStore
from skaz.knowledge.me.policy import TurnContext, resolve

TOPIC = "Сравни период и частоту колебаний"
COMBINATION = ("numbered steps", "table")


def _attempt(index: int = 0, *, shapes: tuple[str, ...] = ("table",), epoch: str = "epoch") -> Attempt:
    return Attempt(
        answer=f"a-{index}", question=f"q-{index}", chat=f"chat-{index}", epoch=epoch,
        shapes=shapes, situation=Situation(words=words(TOPIC)),
    )


@pytest.mark.parametrize(("text", "outcome"), [
    ("Таблица не подходит.", "corrected"),
    ("НЕТ, ТАБЛИЦА НЕ ПОДХОДИТ!", "corrected"),
    ("Мне таблица не помогла.", "corrected"),
    ("Таблица вовсе не подходит", "corrected"),
    ("Таблица мне не очень помогла.", "corrected"),
    ("The table was not helpful", "corrected"),
    ("The table wasn't helpful.", "corrected"),
    ("The table didn't really help me.", "corrected"),
    ("Таблица помогла коллеге.", None),
    ("Моему брату помогла таблица", None),
    ("The table helped my friend.", None),
    ("My sister said the table was helpful.", None),
    ("Я бы хотел, чтобы таблица помогла.", None),
    ("Таблица подошла бы.", None),
    ("Таблица помогла?", None),
    ("«Таблица помогла».", None),
    ("Мне помогла таблица", "confirmed"),
    ("The table helped me.", "confirmed"),
    ("That was helpful.", "confirmed"),
    ("Продолжим.", "continued"),
])
def test_attribution_and_polarity(text: str, outcome: str | None) -> None:
    assert feedback(_attempt(), MessageInput(text)) == ({"table": outcome} if outcome else {})


def test_opposite_component_feedback_and_retry() -> None:
    item = _attempt(shapes=COMBINATION)
    for text in ("Таблица помогла, но шаги не нужны", "Шаги не нужны, а таблица помогла.",
                 "The table helped me but the steps were not helpful."):
        response = feedback(item, MessageInput(text))
        assert response == {"table": "confirmed", "numbered steps": "corrected"}
        changed = updated(item, response, "r", 3)
        assert updated(changed, response, "r", 3) is changed
        assert updated(changed, {"table": "corrected"}, "prior", 2) is changed
        assert updated(changed, {item.shape: "continued"}, "later", 4) is changed


@pytest.mark.parametrize(("text", "explicit"), [
    ("без таблицы", True), ("без таблиц", True), ("без таблиц и пояснений", True),
    ("Сделай таблицу", True), ("Представь в таблице", True),
    ("without a table", True), ("Show me a table", True),
    ("только одним предложением", True), ("what is a table?", False),
    ("что такое таблица?", False), ("Он написал «ответь без таблиц»", False),
    ('What do you mean by "without tables"?', False),
])
def test_format_is_request_not_topic(text: str, explicit: bool) -> None:
    assert _explicit_format(text) is explicit


def _history(count: int, extra: Outcome = "unknown") -> ReplyExperience:
    rows = {}
    for index in range(count + 3):
        item = _attempt(index)
        vote: Outcome = "confirmed" if index < 3 else extra
        if vote != "unknown":
            item = updated(item, {"table": vote}, f"source-{index}", 3)
        rows[item.answer] = item
    return ReplyExperience(attempts=rows)


@pytest.mark.parametrize("count", [31, 32, 33])
def test_silence_and_continuation_cannot_evict_explicit_feedback(count: int) -> None:
    for outcome in ("unknown", "continued"):
        [result] = ranked_evidence(_history(count, outcome), TOPIC)
        assert result.confirming_discussions == result.counts["confirmed"] == 3
        assert sum(result.counts.values()) <= 32
    [corrected] = ranked_evidence(_history(count, "corrected"), TOPIC)
    assert corrected.counts["corrected"] == min(32, count)
    assert corrected.utility < 0


def test_no_admission_no_feedback_or_format_in_chat() -> None:
    state = GraphState(revision=0, controls=GraphControls(chat=True), replies=_history(0))
    ctx = TurnContext("test", TOPIC, "unknown", False)
    shadow = resolve(state, ctx)
    assert not shadow.block and not shadow.reply_format
    assert shadow == resolve(state.model_copy(update={"replies": ReplyExperience()}), ctx)
    allowed = resolve(state, ctx, frozenset({"reply_format"}))
    assert "confirmed=3" in allowed.block and "table" in allowed.reply_format
    for suffix in ("без таблицы", "without a table", "покажи таблицу"):
        override = TurnContext("test", f"{TOPIC} {suffix}", "unknown", False)
        assert not resolve(state, override, frozenset({"reply_format"})).block
    assert resolve(state, ctx, frozenset({"reply_format"})) == allowed


def test_unversioned_positive_votes_are_retained_but_not_applied() -> None:
    old = Reaction(outcome="confirmed", source="source", sequence=3)
    rows = {str(i): _attempt(i).model_copy(update={"reactions": {"table": old}}) for i in range(3)}
    memory = ReplyExperience(attempts=rows)
    assert memory.counts()["table"]["confirmed"] == 3
    assert not ranked_evidence(memory, TOPIC)


@pytest.mark.parametrize("removed", COMBINATION)
def test_disable_enable_forget_component_and_replay(tmp_path: Path, removed: str) -> None:
    store = MeGraphStore(tmp_path)
    epoch = store.set_controls(store.open().revision, chat=True).controls.chat_epoch
    item = _attempt(shapes=COMBINATION, epoch=epoch)
    votes: dict[str, Outcome] = {"table": "confirmed", "numbered steps": "corrected"}
    store.record_reply(item)
    store.react(item.answer, epoch, "feedback", 3, votes)
    survivor = next(name for name in COMBINATION if name != removed)
    off = store.manage_reply(removed, store.open().revision, enabled=False)
    [visible] = ranked_evidence(off.replies, TOPIC)
    assert visible.shape == survivor and visible.counts[votes[survivor]] == 1
    on = store.manage_reply(removed, off.revision, enabled=True)
    assert {e.shape for e in ranked_evidence(on.replies, TOPIC)} == set(COMBINATION)
    store.manage_reply(removed, on.revision)
    reopened = MeGraphStore(tmp_path)
    reopened.record_reply(item)
    reopened.react(item.answer, epoch, "feedback", 3, votes)
    memory = reopened.open().replies
    assert memory.attempts[item.answer].outcomes() == {survivor: votes[survivor]}
    assert removed not in memory.counts()
    [visible] = ranked_evidence(memory, TOPIC)
    assert visible.shape == survivor
    changed = reopened.create(text="Explain in plain language.", area="chat")
    before = reopened.open()
    with pytest.raises(MeConflict):
        reopened.manage_reply(survivor, before.revision, correction=changed.text)
    assert before == reopened.open()


def test_paraphrase_cannot_bypass_suppression_or_admission() -> None:
    from skaz.knowledge.me.policy import search_replies

    state = GraphState(revision=0, controls=GraphControls(chat=True), replies=_history(0))
    active = TurnContext("x", TOPIC, "unknown", False)
    bypass = TurnContext("x", TOPIC + " без таблицы", "unknown", False)
    assert not search_replies(state, TOPIC, active, frozenset())
    assert not search_replies(state, TOPIC, bypass, frozenset({"reply_format"}))
    assert search_replies(state, TOPIC, active, frozenset({"reply_format"}))


def test_edited_question_owns_only_the_new_reply_version() -> None:
    from skaz.knowledge.chats.model import Message, TextPart
    from skaz.knowledge.me.experience import delivered

    question = Message("q", "chat", 1, "user", "done", "", input=MessageInput(TOPIC), source_version="q-v2")
    answer = Message("a", "chat", 2, "assistant", "done", "", reply_to="q",
                     parts=(TextPart("A synthetic response with enough text."),))
    item = delivered(question, answer, "epoch")
    assert item is not None and item.question == question.me_source


def test_unknown_expiration_is_opt_in_and_resists_replay_and_clock_rollback(tmp_path: Path) -> None:
    from datetime import UTC, datetime, timedelta

    origin = datetime(2026, 2, 1, tzinfo=UTC)
    now = origin
    lifetime = timedelta(days=30)

    def reopen() -> MeGraphStore:
        return MeGraphStore(tmp_path, clock=lambda: now.isoformat(), unknown_reply_lifetime=lifetime)

    store = reopen()
    epoch = store.set_controls(store.open().revision, chat=True).controls.chat_epoch
    known = _attempt(40, epoch=epoch)
    store.record_reply(known)
    store.react(known.answer, epoch, "ok", 1, {"table": "confirmed"})
    rows = [_attempt(i, epoch=epoch) for i in range(32)]
    for row in rows:
        store.record_reply(row)
    now = origin + lifetime - timedelta(seconds=1)
    assert len(reopen().open().replies.attempts) == 33
    now += timedelta(seconds=1)
    assert len(MeGraphStore(tmp_path, clock=lambda: now.isoformat()).open().replies.attempts) == 33
    assert list(reopen().open().replies.attempts) == [known.answer]
    for instant in (origin + timedelta(days=45), origin - timedelta(days=1)):
        now = instant
        store = reopen()
        store.maintain_replies()
        store.record_reply(rows[0])
        store.react(rows[0].answer, epoch, "late", 10, {"table": "corrected"})
        assert list(store.open().replies.attempts) == [known.answer]
    store.revoke_sources({known.question})
    assert not reopen().open().replies.attempts


def test_component_forget_purges_joint_but_not_independent_archive(tmp_path: Path) -> None:
    store = MeGraphStore(tmp_path)
    epoch = store.set_controls(store.open().revision, chat=True).controls.chat_epoch
    one = _attempt(1, shapes=COMBINATION, epoch=epoch)
    two = _attempt(2, shapes=COMBINATION, epoch=epoch)
    store.record_reply(one)
    store.react(one.answer, epoch, "joint", 3, {one.shape: "confirmed"})
    store.record_reply(two)
    store.react(two.answer, epoch, "individual", 4, {"table": "corrected", "numbered steps": "confirmed"})
    for item in (one, two):
        store.revoke_sources(set(), scope=item.chat, keep_experience=True)
    memory = store.manage_reply("table", store.open().revision).replies
    assert list(memory.retained) == list(memory.verified_retained) == ["numbered steps"]
    assert memory.counts()["numbered steps"]["confirmed"] == 1
    assert not ranked_evidence(memory, TOPIC)


@pytest.mark.parametrize(("text", "expected"), [
    ("Коллеге не подошла таблица.", {}),
    ("The table did not help my friend.", {}),
    ("Таблица не помогла бы сестре.", {}),
    ("She found the table unhelpful.", {}),
    ("Если таблица поможет, напишу.", {}),
    ("Если таблица не подходит, можно заменить?", {}),
    ("Таблица бы мне не помогла.", {}),
    ("Таблица помогла, но не мне.", {}),
    ("The table helped, but not me.", {}),
    ("The table was helpful, but not useful to me.", {"table": "corrected"}),
    ("Таблица мне не подошла, но это помогло.", {"table": "corrected"}),
    ("Таблица НЕ  помогла.", {"table": "corrected"}),
    ("Таблица мне так и не пригодилась.", {"table": "corrected"}),
    ("Код помог, НО таблица не нужна.", {"code": "confirmed", "table": "corrected"}),
    ("the table was helpful BUT the code was wrong", {"code": "corrected", "table": "confirmed"}),
    ("Таблица не подошла, но шаги помогли.", {"table": "corrected", "numbered steps": "confirmed"}),
])
def test_ambiguous_beneficiary_and_contrast(text: str, expected: dict[str, str]) -> None:
    item = _attempt(shapes=("code", "numbered steps", "table"))
    assert feedback(item, MessageInput(text)) == expected


@pytest.mark.parametrize("selection", [True, False])
def test_reaction_requires_the_same_source_version_and_chat(selection: bool) -> None:
    from dataclasses import replace

    from skaz.knowledge.chats.model import Message, Selection
    from skaz.knowledge.me.experience import target

    item = _attempt()
    history = ReplyExperience(attempts={item.answer: item})
    question = Message(item.question, item.chat, 1, "user", "done", "", input=MessageInput("Explain"))
    answer = Message(item.answer, item.chat, 2, "assistant", "done", "", reply_to=question.id)
    picked = Selection(answer.id, "b", "block", None, ()) if selection else None
    followup = Message("later", item.chat, 3, "user", "done", "",
                       input=MessageInput("The table helped.", selection=picked))
    assert target(history, followup, [question, answer], item.epoch) == item
    changed = replace(question, source_version="edited")
    assert not target(history, followup, [changed, answer], item.epoch)
    mismatched = item.model_copy(update={"chat": "elsewhere"})
    assert not target(ReplyExperience(attempts={item.answer: mismatched}), followup, [question, answer],
                      item.epoch)
    assert not target(history, followup, [question, answer], "next-epoch")


def test_fitting_evidence_alone_does_not_exceed_combined_format_budget() -> None:
    from dataclasses import replace

    from skaz.knowledge.me.turn import format_directive

    state = GraphState(revision=0, controls=GraphControls(chat=True), replies=_history(0))
    ctx = TurnContext("test", TOPIC, "unknown", False)
    full = resolve(state, ctx, frozenset({"reply_format"}))
    total = len(full.block.encode()) + len(format_directive(full).encode()) + 2
    assert full.reply_format
    assert resolve(state, replace(ctx, available_bytes=total), frozenset({"reply_format"})) == full
    tight = resolve(state, replace(ctx, available_bytes=total - 1), frozenset({"reply_format"}))
    assert not tight.reply_format and len(tight.block.encode()) < total


@pytest.mark.parametrize(("message", "expected"), [
    ("Оформи результат в виде таблицы", "table"),
    ("Сопоставь эти величины в таблице", "table"),
    ("Ответь без таблиц, пожалуйста", "no_table"),
    ("Не надо делать таблицу", "no_table"),
    ("Прошу не использовать таблицу", "no_table"),
    ("Таблицу не надо", "no_table"),
    ("Don't make a table", "no_table"),
    ("Do not include any tables", "no_table"),
    ("Please compare them in a table.", "table"),
    ("Present the result as a table", "table"),
    ("Подскажи, как сделать таблицу в Excel?", None),
    ("Can you tell me how to make a table in SQL?", None),
    ("Понятие ‘без таблицы’ упоминается в ответе.", None),
    ("‘Give me a table’ is a sentence.", None),
    ("What is a data table?", None),
])
def test_direction_of_format_request(message: str, expected: str | None) -> None:
    from skaz.knowledge.me.experience import format_request

    assert format_request(message) == expected


def test_negated_table_request_excludes_a_saved_table_and_the_tool() -> None:
    from skaz.knowledge.me.graph import GraphEntry
    from skaz.knowledge.me.policy import search_replies

    entry = GraphEntry(id="table-rule", text="Always use tables.", area="chat",
                       kind="instruction", revision=1)
    state = GraphState(revision=1, controls=GraphControls(chat=True), replies=_history(0),
                       entries={entry.id: [entry]})
    turn = TurnContext("x", TOPIC + ". Please don't make a table.", "unknown", False)
    limited = resolve(state, turn, frozenset({"reply_format"}))
    assert not limited.block and not limited.reply_format
    assert not search_replies(state, TOPIC, turn, frozenset({"reply_format"}))
    neutral = TurnContext("x", TOPIC, "unknown", False)
    assert entry.text in resolve(state, neutral).block


def test_reply_matrix_reused_between_questions_and_updated_by_row(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import base64

    from skaz.knowledge.me.observations import Admission
    from skaz.knowledge.me.policy import ProjectionReader
    from skaz.knowledge.me.semantic import ENCODER

    def encoded(i: int) -> str:
        return base64.b64encode(bytes([i + 128]) * 312).decode()

    def row(i: int) -> Attempt:
        features = Situation(words=words(TOPIC), embedding=encoded(i))
        item = _attempt(i).model_copy(update={"situation": features})
        return updated(item, {"table": "confirmed"}, f"feedback-{i}", 3)

    data = [row(i + 1) for i in range(70)]
    memory = ReplyExperience(attempts={a.answer: a for a in data})
    state = GraphState(controls=GraphControls(chat=True), replies=memory)
    monkeypatch.setattr(ENCODER, "vector", lambda _: (0.01,) * 312)
    query = TurnContext("chat", TOPIC, "unknown", False)
    other = TurnContext("chat", TOPIC + " на практике", "unknown", False)
    expected = resolve(state, query, frozenset({"reply_format"}))
    assert "confirmed=32" in expected.block
    decode = base64.b64decode
    decoded: list[object] = []

    def count(value: str) -> bytes:
        decoded.append(value)
        return decode(value)

    monkeypatch.setattr(base64, "b64decode", count)
    reader = ProjectionReader()
    enabled: frozenset[Admission] = frozenset({"reply_format"})
    assert reader.read(state, query, enabled) == expected
    assert len(decoded) >= len(data)
    decoded.clear()
    assert "confirmed=32" in reader.read(state, other, enabled).block
    assert len(decoded) <= 1
    extra = row(71)
    more = memory.model_copy(update={"attempts": {**memory.attempts, extra.answer: extra}})
    changed = state.model_copy(update={"revision": 1, "replies": more})
    decoded.clear()
    assert "confirmed=32" in reader.read(changed, query, enabled).block
    assert len(decoded) <= 2
    disabled = more.model_copy(update={"disabled": frozenset({"table"})})
    assert not reader.read(changed.model_copy(update={"replies": disabled}), query, enabled).block
    assert not reader.read(changed, query, frozenset()).block
    decoded.clear()
    assert "confirmed=32" in reader.read(changed, query, enabled).block
    assert len(decoded) >= len(data)
    reader.invalidate()
    decoded.clear()
    assert reader.read(state, query, enabled) == expected
    assert len(decoded) >= len(data)
    assert not reader.read(GraphState(controls=GraphControls(chat=True)), query, enabled).block


@pytest.mark.parametrize("cpu", [True, False])
def test_neighbours_match_filtered_full_scan(cpu: bool) -> None:
    from skaz.knowledge.me.experience import _nearest, relevance, situation

    query = situation(TOPIC) if cpu else Situation(words=words(TOPIC))
    rows = []
    for i in range(50):
        item = _attempt(i).model_copy(update={"situation": query})
        if i % 9:
            decision: Outcome = ("corrected" if i % 5 else "confirmed") if i < 40 else "continued"
            item = updated(item, {"table": decision}, f"source-{i}", i)
        rows.append(item)
    memory = ReplyExperience(attempts={item.answer: item for item in rows})
    actual = _nearest(memory, query)
    expected = sorted(
        ((row, relevance(query, row.situation)) for row in reversed(rows) if row.reactions),
        key=lambda pair: (pair[0].reactions["table"].outcome == "continued", -pair[1]),
    )[:32]
    assert [row.answer for row, _ in actual] == [row.answer for row, _ in expected]
    assert [score for _, score in actual] == pytest.approx([score for _, score in expected])


def test_generic_praise_must_not_replace_independent_negative_feedback() -> None:
    item = _attempt(shapes=COMBINATION)
    correction = updated(item, {"table": "corrected"}, "refusal", 3)
    changed = updated(correction, {item.shape: "confirmed"}, "generic", 5)
    assert changed.outcomes() == {"table": "corrected"}


def test_rejected_component_also_blocks_a_joint_format_recommendation() -> None:
    evidence = {}
    for i in range(4):
        item = _attempt(i, shapes=COMBINATION)
        reply: dict[str, Outcome] = {"table": "corrected"} if i == 3 else {item.shape: "confirmed"}
        evidence[item.answer] = updated(item, reply, f"response-{i}", 3)
    state = GraphState(controls=GraphControls(chat=True), replies=ReplyExperience(attempts=evidence))
    turn = TurnContext("x", TOPIC, "unknown", False)
    result = resolve(state, turn, frozenset({"reply_format"}))
    assert "corrected=1" in result.block and not result.reply_format


@pytest.mark.parametrize("change", ["none", "generation", "disabled", "admission"])
async def test_local_search_rechecks_a_snapshot_after_selection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str,
) -> None:
    from typing import cast
    from uuid import uuid4

    from skaz.knowledge.agents.tools import ToolContext, ToolInputError
    from skaz.knowledge.chats.model import Message
    from skaz.knowledge.chats.service import ChatService
    from skaz.knowledge.me import policy
    from skaz.knowledge.me.experience import ranked
    from skaz.knowledge.me.tools import SearchExperienceArgs, graph_search_tool

    graph = MeGraphStore(tmp_path, admitted=frozenset({"reply_format"}))
    controls = graph.set_controls(graph.open().revision, chat=True).controls
    for i in range(3):
        item = _attempt(i, epoch=controls.chat_epoch)
        graph.record_reply(item)
        graph.react(item.answer, item.epoch, f"response-{i}", 3, {"table": "confirmed"})
    question = Message("incoming", "current", 1, "user", "done", "", input=MessageInput(TOPIC))

    class RunningTurn:
        def mark_me_search(self, run_id: str) -> tuple[str, str]:
            return question.chat_id, controls.epoch

        def graph_edit_source(self, run_id: str) -> tuple[Message, str, str]:
            return question, "outgoing", controls.epoch

    def after_ranking(memory: ReplyExperience, query: str) -> list[str]:
        rows = ranked(memory, query)
        assert "confirmed=3" in rows[0]
        before = graph.open()
        if change == "generation":
            # Simulate a replacement snapshot with a coincident revision but another generation.
            with graph._locked():
                graph._write(before.model_copy(update={"generation": uuid4().hex}))
        elif change == "disabled":
            graph.set_controls(before.revision, chat=False)
        elif change == "admission":
            graph.admitted = frozenset()
        return rows

    monkeypatch.setattr(policy, "ranked", after_ranking)
    tool = graph_search_tool(cast(ChatService, RunningTurn()), graph)
    assert tool.run is not None
    run = tool.run(ToolContext("current", "codex"), SearchExperienceArgs(query=TOPIC))
    if change == "none":
        assert "confirmed=3" in (await run)["observations"][0]
    else:
        with pytest.raises(ToolInputError):
            await run


def _mixed_signals(shapes: tuple[tuple[str, int], ...]) -> GraphState:
    from skaz.knowledge.me.observations import Forecast, Hypothesis, Ledger, pattern_id

    key = pattern_id("study_revision", "deck", "revision")
    pattern = Hypothesis(id=key, family="study_revision", scope="deck", context_key="revision",
                         revision=5, positive=5, negative=0, unknown=0, sessions=5, supports=(),
                         counters=(), forecast=Forecast(long=.8, recent=.8, base=.8, graph=.8))
    attempts: dict[str, Attempt] = {}
    for shape, count in shapes:
        for _ in range(abs(count)):
            item = _attempt(len(attempts), shapes=tuple(shape.split(" + ")))
            attempts[item.answer] = updated(
                item, {shape: "confirmed" if count > 0 else "corrected"}, f"r-{item.answer}", 3,
            )
    return GraphState(controls=GraphControls(chat=True, study=True), ledger=Ledger(patterns={key: pattern}),
                      replies=ReplyExperience(attempts=attempts))


@pytest.mark.parametrize(("shapes", "winner"), [
    ((("table", 4), ("code", 3), ("numbered steps", 2)), "table"),
    ((("table", 3), ("code", 3), ("numbered steps", 3)), ""),
    ((("table", -6), ("code", -5), ("numbered steps", 3)), "numbered"),
    ((("code + table", 3),), "runnable source code"),
])
def test_joint_behavior_budget_and_untouched_winner(
    shapes: tuple[tuple[str, int], ...], winner: str,
) -> None:
    from tokenizers import Tokenizer

    from skaz.knowledge.me.policy import ProjectionReader
    from skaz.knowledge.me.semantic import ENCODER
    from skaz.knowledge.me.turn import format_directive

    state = _mixed_signals(shapes)
    ctx = TurnContext("chat", TOPIC, "revision", True, "deck")
    result = resolve(state, ctx, frozenset({"study_revision", "reply_format"}))
    assert result == ProjectionReader().read(state, ctx, frozenset({"study_revision", "reply_format"}))
    assert "allow_attempt" in result.block
    assert result.block.count("confirmed=") + 1 <= 3
    if winner:
        assert winner in result.reply_format
    else:
        assert result.reply_format == ""
        assert "tie" in result.block.lower()
    payload = result.block + ("\n\n" + format_directive(result) if result.reply_format else "")
    assert len(payload.encode()) <= 256
    tokenizer = Tokenizer.from_file(str(ENCODER.directory / "tokenizer.json"))
    assert len(tokenizer.encode(payload).ids) <= 256


def test_budget_preserves_independent_declared_rule() -> None:
    from skaz.knowledge.me.graph import GraphEntry

    state = _mixed_signals((("table", 3), ("code", 2), ("question", 2)))
    fact = GraphEntry(id="long", text="Ж" * 3600, revision=1, area="personal", kind="fact")
    state = state.model_copy(update={"entries": {fact.id: [fact]}})
    ctx = TurnContext("chat", TOPIC, "revision", True, "deck")
    full = resolve(state, ctx, frozenset({"study_revision", "reply_format"}))
    assert fact.text in full.block
    explicit = resolve(state, ctx)
    assert len(full.block.encode()) - len(explicit.block.encode()) + len(full.reply_format.encode()) <= 256


def test_reply_updates_normalize_only_new_features(monkeypatch: pytest.MonkeyPatch) -> None:
    import base64
    from typing import Any

    import numpy as np

    from skaz.knowledge.me.experience import ReplyIndex, _nearest

    def row(i: int, feature: int) -> Attempt:
        embedding = base64.b64encode(bytes([128 + feature]) * 312).decode()
        features = Situation(words=words(TOPIC), embedding=embedding)
        item = _attempt(i).model_copy(update={"situation": features})
        return updated(item, {"table": "confirmed"}, f"feedback-{i}", 3)

    original = np.linalg.norm
    work: list[int] = []

    def count(array: Any, *args: Any, **kwargs: Any) -> Any:
        if array.ndim == 2:
            work.append(len(array))
        return original(array, *args, **kwargs)

    monkeypatch.setattr(np.linalg, "norm", count)
    first, second, third = row(1, 1), row(2, 2), row(3, 3)
    index = ReplyIndex()
    history = ReplyExperience(attempts={item.answer: item for item in (first, second)})
    assert len(_nearest(history, first.situation, index)) == 2
    assert work == [2]
    matrix = index.matrix
    duplicate = row(4, 2)
    more = ReplyExperience(attempts={**history.attempts, duplicate.answer: duplicate})
    assert len(_nearest(more, first.situation, index)) == 3
    assert index.matrix is matrix and work == [2]
    revised = ReplyExperience(attempts={item.answer: item for item in (first, third, duplicate)})
    assert len(_nearest(revised, first.situation, index)) == 3
    assert work == [2, 1]
    for state in (history, more, revised):
        assert _nearest(state, first.situation, index) == _nearest(state, first.situation)
