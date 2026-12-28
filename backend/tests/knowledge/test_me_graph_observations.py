from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from skaz.knowledge.chats.model import Message, MessageInput, Selection, TextPart
from skaz.knowledge.me import MeConflict
from skaz.knowledge.me.adapters import accept_chat, is_branching, study_observer
from skaz.knowledge.me.graph import MeGraphStore
from skaz.knowledge.me.observations import Offer, TrustedEvent, pattern_id
from skaz.knowledge.me.policy import TurnContext, resolve
from skaz.knowledge.study.activity import StudyAction, StudyActivity

NOW = datetime(2026, 1, 1, 10, tzinfo=UTC)


def observation(number: int, epoch: str, *, kind: str = "opportunity",
                choice: str | None = None, both: bool = True) -> TrustedEvent:
    offers = [Offer(action="allow_attempt", position=0)]
    if both:
        offers.append(Offer(action="show_walkthrough", position=1))
    return TrustedEvent.model_validate({
        "schema_version": 1, "producer": "study", "family": "study_revision",
        "scope": "deck_1", "session_id": f"session_{number}", "context_key": "revision",
        "episode_id": f"episode_{number}", "source_ref": f"source_{number}", "epoch": epoch,
        "event_id": f"event_{number}_{kind}", "kind": kind, "selected": choice,
        "sequence": int(kind != "opportunity"), "actor": "system" if kind == "opportunity" else "user",
        "occurred_at": NOW + timedelta(minutes=number),
        "offered_set": offers if kind == "opportunity" else [],
    })


def test_shadow_replay_dedup_and_counterexample(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
    assert graph.observe(observation(0, graph.open().controls.epoch)) == "ignored"
    state = graph.set_controls(graph.open().revision, study=True)
    epoch = state.controls.study_epoch
    for number in range(6):
        opening = observation(number, epoch)
        assert graph.observe(opening) == "accepted"
        assert graph.observe(opening) == "duplicate"
        decision = observation(number, epoch, kind="choice", choice="allow_attempt")
        assert graph.observe(decision) == "accepted"
    done = observation(6, epoch, kind="choice", choice="show_walkthrough")
    assert graph.observe(observation(6, epoch)) == "accepted"
    before = graph.open().ledger.episodes[done.episode_id].forecast
    assert before is not None and before.graph > 0.7
    assert graph.observe(done) == "accepted"
    with pytest.raises(MeConflict):
        graph.observe(done.model_copy(update={"selected": "allow_attempt"}))
    later = graph.open().ledger
    assert later.episodes[done.episode_id].forecast == before
    [pattern] = later.patterns.values()
    assert (pattern.positive, pattern.negative, pattern.unknown, pattern.sessions) == (6, 1, 0, 7)
    revision = TurnContext("chat_one", "Help me revise.", "revision", True, practice_scope="deck_1")
    assert not resolve(graph.open(), revision).block
    study_block = resolve(graph.open(), revision, frozenset({"study_revision"})).block
    assert "allow_attempt" in study_block and "let the user try" not in study_block
    other = TurnContext("chat_one", "Help me revise.", "revision", True, practice_scope="deck_2")
    assert not resolve(graph.open(), other, frozenset({"study_revision"})).block
    override = TurnContext("chat_one", "Show me the walkthrough.", "revision", True, practice_scope="deck_1")
    assert not resolve(graph.open(), override, frozenset({"study_revision"})).block
    assert graph.observe(observation(7, epoch, both=False)) == "accepted"
    assert graph.observe(observation(7, epoch, kind="choice", choice="show_walkthrough")) == "ignored"
    assert graph.open().ledger.patterns[pattern.id].negative == 1

    assert graph.revoke_sources({"source_6"})
    after = MeGraphStore(tmp_path).open()
    assert after.ledger.patterns[pattern.id].negative == 0
    assert graph.observe(done) == "ignored"
    graph.revoke_sources({"source_0"})
    after_withdrawal = graph.open()
    assert after_withdrawal.ledger.episodes["episode_1"].forecast is None
    assert after_withdrawal.ledger.patterns[pattern.id].positive == 5


def test_pending_observation_cannot_commit_after_revocation(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path)
    state = graph.set_controls(graph.open().revision, study=True)
    opening = observation(0, state.controls.study_epoch)
    graph.observe(opening)
    disabled = graph.set_controls(graph.open().revision, study=False)
    restored = graph.set_controls(disabled.revision, study=True)
    assert restored.controls.study_epoch != state.controls.study_epoch
    assert MeGraphStore(tmp_path).observe(observation(
        0, state.controls.study_epoch, kind="choice", choice="allow_attempt",
    )) == "ignored"
    [pattern] = graph.open().ledger.patterns.values()
    assert (pattern.unknown, pattern.negative) == (1, 0)
    graph.forget_pattern(pattern.id, pattern.revision)
    assert graph.observe(opening.model_copy(update={"epoch": restored.controls.study_epoch})) == "ignored"
    assert not graph.open().ledger.patterns


def test_source_switches_have_independent_pending_epochs(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path)
    state = graph.set_controls(graph.open().revision, study=True, chat=True)
    opening = observation(0, state.controls.study_epoch)
    assert graph.observe(opening) == "accepted"
    changed = graph.set_controls(graph.open().revision, chat=False)
    assert changed.controls.study_epoch == state.controls.study_epoch
    assert graph.observe(observation(
        0, state.controls.study_epoch, kind="choice", choice="allow_attempt",
    )) == "accepted"


@pytest.mark.parametrize("issue", ["preselected", "unavailable", "duplicate", "same-position"])
def test_study_needs_two_distinct_voluntary_options(tmp_path: Path, issue: str) -> None:
    graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
    epoch = graph.set_controls(0, study=True).controls.study_epoch
    opening = observation(1, epoch)
    left, right = opening.offered_set
    offered = {
        "preselected": (left.model_copy(update={"default": True}), right),
        "unavailable": (left, right.model_copy(update={"available": False})),
        "duplicate": (left, right, left),
        "same-position": (left, right.model_copy(update={"position": left.position})),
    }[issue]
    assert graph.observe(opening.model_copy(update={"offered_set": offered})) == "accepted"
    assert not graph.open().ledger.episodes[opening.episode_id].eligible
    assert graph.observe(observation(1, epoch, kind="choice", choice="allow_attempt")) == "ignored"
    assert not graph.open().ledger.patterns


def test_study_first_voluntary_choice_or_close_is_final(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
    epoch = graph.set_controls(0, study=True).controls.study_epoch
    for i, selected in enumerate(("allow_attempt", "show_walkthrough", None)):
        event = observation(i, epoch, kind="choice" if selected else "close", choice=selected)
        assert graph.observe(event) == "ignored"
        assert graph.observe(observation(i, epoch)) == "accepted"
        assert graph.observe(event.model_copy(update={"scope": "other"})) == "ignored"
        assert graph.observe(event) == "accepted"
        graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
        assert graph.observe(event) == "duplicate"
        later = observation(i, epoch, kind="choice", choice="allow_attempt").model_copy(
            update={"event_id": f"late{i}", "sequence": 2},
        )
        assert graph.observe(later) == "ignored"
    [pattern] = graph.open().ledger.patterns.values()
    assert (pattern.positive, pattern.negative, pattern.unknown, pattern.sessions) == (1, 1, 1, 2)


async def test_actions_do_not_imply_a_study_choice_or_break_study(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
    graph.set_controls(0, study=True)
    observe = await study_observer(graph)()
    assert observe is not None
    kinds: tuple[StudyAction, ...] = ("attempt", "skip", "repeat")
    for i, kind in enumerate(kinds * 2):
        event = StudyActivity("deck", "test", "session", str(i), NOW.isoformat(), kind)
        await observe(event)
        await observe(event)
    ledger = graph.open().ledger
    assert len(ledger.episodes) == 6 and not ledger.patterns
    assert not any(item.eligible for item in ledger.episodes.values())
    await observe(StudyActivity("deck", "test", "session", "broken", "bad-date", "repeat"))
    assert graph.open().ledger == ledger
    disabled = graph.set_controls(graph.open().revision, study=False)
    graph.set_controls(disabled.revision, study=True)
    await observe(StudyActivity("deck", "test", "session", "late", NOW.isoformat(), "attempt"))
    assert graph.open().ledger == ledger


@pytest.mark.parametrize("with_answer", [False, True])
def test_chat_outcome_is_unknown_if_an_answer_may_have_intervened(
    tmp_path: Path, with_answer: bool,
) -> None:
    graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
    state = graph.set_controls(graph.open().revision, chat=True)
    epoch = state.controls.chat_epoch
    chat = "synthetic_chat"

    def answer(name: str, number: int) -> Message:
        return Message(
            name, chat, number, "assistant", "done", NOW.isoformat(), parts=(TextPart("A detail."),),
        )

    def question(name: str, number: int, text: str, anchor: str | None = None) -> Message:
        picked = Selection(anchor, "block_one", "block", None, ()) if anchor is not None else None
        return Message(
            name, chat, number, "user", "done", NOW.isoformat(),
            parts=(), input=MessageInput(text, selection=picked),
        )

    prior = [answer("answer_one", 1), answer("answer_two", 2)]
    pivot = question("pivot_one", 3, "Explore this point.", "answer_one")
    accept_chat(graph, pivot, prior, epoch)
    prior += [pivot, answer("answer_three", 4)]
    step = question("pivot_two", 5, "Explore another point.", "answer_two")
    accept_chat(graph, step, prior, epoch)
    [pending] = graph.open().ledger.patterns.values()
    assert pending.unknown == 1 and not pending.positive
    prior.append(step)
    if with_answer:
        prior.append(answer("answer_four", 6))
    label = "Let's go back to the original question."
    accept_chat(graph, question("return", 7, label), prior, epoch)
    ledger = graph.open().ledger
    [after] = ledger.patterns.values()
    assert (after.positive, after.unknown) == ((0, 1) if with_answer else (1, 0))
    assert not after.negative and label not in ledger.model_dump_json()


def test_separate_chats_support_one_action_only_in_branching_discussions(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path, admitted=frozenset({"chat_return"}))
    epoch = graph.set_controls(graph.open().revision, chat=True).controls.chat_epoch

    def discussion(chat: str) -> None:
        prior: list[Message] = []

        def answer() -> None:
            sequence = len(prior)
            prior.append(Message(f"{chat}_a{sequence}", chat, sequence, "assistant", "done", NOW.isoformat(),
                                 parts=(TextPart("A separate detail."),)))

        def user(text: str, anchor: int | None = None) -> None:
            sequence = len(prior)
            picked = (Selection(prior[anchor].id, "block", "block", None, ())
                      if anchor is not None else None)
            question = Message(f"{chat}_q{sequence}", chat, sequence, "user", "done", NOW.isoformat(),
                               parts=(), input=MessageInput(text, selection=picked))
            accept_chat(graph, question, prior, epoch)
            prior.append(question)

        answer()
        answer()
        user("Explore this", 0)
        answer()
        for _ in range(2):
            user("Explore that", 1)
            user("Let's go back to the original question.")
            answer()

    for chat in ("one", "two", "three"):
        discussion(chat)
    state = graph.open()
    [pattern] = state.ledger.patterns.values()
    assert (pattern.positive, pattern.sessions) == (6, 3)
    next_chat = TurnContext("four", "More", "branching", False)
    branch_block = resolve(state, next_chat, graph.admitted).block
    assert "return_to_goal" in branch_block and "Offer a short recap" not in branch_block
    local_opt_out = pattern_id("chat_return", "four", "branching")
    opted_out = state.model_copy(update={"ledger": state.ledger.model_copy(update={
        "suppressed": frozenset({local_opt_out}),
    })})
    assert not resolve(opted_out, next_chat, graph.admitted).block
    other_chat = TurnContext("five", "More", "branching", False)
    assert "return_to_goal" in resolve(opted_out, other_chat, graph.admitted).block
    assert not resolve(state, TurnContext("four", "More", "unknown", False), graph.admitted).block
    graph.revoke_sources(set(), scope="one", keep_experience=True)
    preserved = MeGraphStore(tmp_path).open()
    [same] = preserved.ledger.patterns.values()
    assert (same.positive, same.sessions, same.forecast) == (6, 3, pattern.forecast)
    assert not any(e.session_id == "one" for e in preserved.ledger.episodes.values())
    graph.revoke_sources(set(), scope="two")
    [less] = graph.open().ledger.patterns.values()
    assert (less.positive, less.sessions) == (4, 2)
    assert not resolve(graph.open(), next_chat, graph.admitted).block
    graph.forget_pattern(less.id, less.revision)
    assert not MeGraphStore(tmp_path).open().ledger.patterns


@pytest.mark.parametrize("disabled", [False, True])
def test_retention_choice_for_pre_upgrade_chat_pattern(tmp_path: Path, disabled: bool) -> None:
    from skaz.knowledge.me.observations import SHARED_CHAT

    graph = MeGraphStore(tmp_path)
    graph.set_controls(0, chat=True)
    epoch = graph.open().controls.chat_epoch
    event = TrustedEvent(
        producer="chat", family="chat_return", session_id="old", scope="old", epoch=epoch,
        episode_id="pivot", source_ref="question", event_id="open", context_key="branching",
        occurred_at=NOW, sequence=0, kind="opportunity", actor="system",
        offered_set=(Offer(action="return_to_goal"), Offer(action="continue_branch")),
    )
    graph.observe(event)
    graph.observe(event.model_copy(update={
        "event_id": "picked", "sequence": 1, "kind": "choice", "actor": "user",
        "selected": "return_to_goal", "uncued": True,
    }))
    [local] = graph.open().ledger.patterns.values()
    if disabled:
        graph.set_pattern_enabled(local.id, local.revision, False)
    graph.revoke_sources({"question"}, scope="old", keep_experience=True)
    after = MeGraphStore(tmp_path).open().ledger
    assert not after.episodes
    if disabled:
        assert not after.patterns
    else:
        [shared] = after.patterns.values()
        assert (shared.scope, shared.positive, shared.sessions) == (SHARED_CHAT, 1, 1)


def _answer(seq: int) -> Message:
    return Message(f"answer-{seq}", "chat", seq, "assistant", "done", NOW.isoformat(),
                   parts=(TextPart(""),))


def _jump(seq: int, anchor: int) -> Message:
    picked = Selection(f"answer-{anchor}", "part", "block", None, ())
    return Message(f"question-{seq}", "chat", seq, "user", "done", NOW.isoformat(),
                   input=MessageInput("Explore further.", selection=picked))


@pytest.mark.parametrize(("anchors", "expected"), [
    ((1, 2, 1), [False, True, True]),
    ((2, 2), [False, False]),
])
def test_transitions_include_pivots_that_opened_a_choice(
    tmp_path: Path, anchors: tuple[int, ...], expected: list[bool],
) -> None:
    graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
    epoch = graph.set_controls(0, chat=True).controls.chat_epoch
    prior = [_answer(i) for i in (1, 2, 3)]
    read, recorded = [], []
    for index, anchor in enumerate(anchors):
        question = _jump(4 + 2 * index, anchor)
        read.append(is_branching(question, prior))
        accept_chat(graph, question, prior, epoch)
        ledger = graph.open().ledger
        recorded.append(ledger.episodes[question.id].eligible)
        graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
        accept_chat(graph, question, prior, epoch)
        assert graph.open().ledger == ledger
        prior.extend((question, _answer(question.seq + 1)))
    assert read == recorded == expected
    if any(expected):
        graph.revoke_sources({"answer-2"})
        assert not graph.open().ledger.patterns
        accept_chat(graph, prior[-2], prior[:-2], epoch)
        assert not graph.open().ledger.patterns


def test_chat_pivot_is_local_to_ordered_delivered_window_and_learning_epoch(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
    epoch = graph.set_controls(0, chat=True).controls.chat_epoch
    prior = [_answer(i) for i in (1, 2, 3)]
    pivot = _jump(4, 1)
    accept_chat(graph, pivot, prior, epoch)
    other = _jump(6, 2)
    assert not is_branching(other, [*prior, replace(pivot, chat_id="foreign"), _answer(5)])
    assert not is_branching(other, [*prior, replace(pivot, state="cancelled"), _answer(5)])
    assert not is_branching(other, [*prior, pivot, replace(_answer(5), state="interrupted")])
    assert not is_branching(other, [*prior, pivot, replace(_answer(5), reply_to="unrelated")])
    assert not is_branching(other, [*prior, replace(pivot, seq=9), _answer(5)])
    prior.extend((pivot, _answer(5)))
    assert is_branching(other, prior[::-1])
    assert not is_branching(_jump(20, 2), [*prior, *(_answer(i) for i in range(6, 15))])
    off = graph.set_controls(graph.open().revision, chat=False)
    fresh = graph.set_controls(off.revision, chat=True).controls.chat_epoch
    accept_chat(graph, other, prior, fresh)
    assert not graph.open().ledger.patterns


@pytest.mark.parametrize(("reply", "outcome", "intervening"), [
    ("Вернёмся к исходной цели.", True, False),
    ("Continue this branch.", False, False),
    ("Может быть", None, False),
    ("Continue this branch.", None, True),
])
def test_only_unprompted_choice_is_known_and_depends_on_both_pivots(
    tmp_path: Path, reply: str, outcome: bool | None, intervening: bool,
) -> None:
    graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
    epoch = graph.set_controls(0, chat=True).controls.chat_epoch
    prior = [_answer(i) for i in (1, 2, 3)]
    first = replace(_jump(4, 1), source_version="first-version")
    second = _jump(6, 2)
    accept_chat(graph, first, prior, epoch)
    prior.extend((first, _answer(5)))
    accept_chat(graph, second, prior, epoch)
    prior.append(second)
    if intervening:
        prior.append(replace(_answer(7), parts=()))
    final = replace(_jump(8, 2), input=MessageInput(reply))
    accept_chat(graph, final, prior, epoch)
    observed = graph.open().ledger.episodes[second.id]
    assert observed.outcome == outcome
    assert first.me_source in observed.sources
    assert observed.recap == ("unknown" if intervening else "absent")
    assert reply not in observed.model_dump_json()
    graph.revoke_sources({first.me_source})
    assert not MeGraphStore(tmp_path).open().ledger.patterns


@pytest.mark.parametrize("n", [0, 1, 7, 8])
def test_forecast_uses_only_preceding_known_evidence(n: int) -> None:
    from skaz.knowledge.me.observations import Ledger, forecast, reduce_event

    labels = (True, True, False, True, True, False, False, False)[:n]
    ledger = Ledger()
    for i, label in enumerate(labels):
        opening = observation(i, "epoch")
        selected = "allow_attempt" if label else "show_walkthrough"
        choice = observation(i, "epoch", kind="choice", choice=selected)
        for event in (opening, choice):
            result, ledger = reduce_event(ledger, event, NOW, 2 * i + event.sequence)
            assert result == "accepted"
    pending = observation(n, "epoch")
    _, ledger = reduce_event(ledger, pending, NOW, 2 * n)
    before = ledger.episodes[pending.episode_id].forecast
    assert before is not None
    long = (sum(labels) + 1) / (len(labels) + 2)
    recent = (sum(labels[-7:]) + 1) / (len(labels[-7:]) + 2)
    edge = (sum(labels) + 8 * long) / (len(labels) + 8)
    assert (before.long, before.recent, before.base, before.graph) == pytest.approx((
        long, recent, (recent + long) / 2, (recent + edge) / 2,
    ))
    other = forecast(list(ledger.episodes.values()), "other")
    assert other.graph == other.base
    late = observation(n, "epoch", kind="choice", choice="show_walkthrough")
    _, ledger = reduce_event(ledger, late, NOW, 2 * n + 1)
    assert ledger.episodes[pending.episode_id].forecast == before
    with pytest.raises(MeConflict) as error:
        reduce_event(ledger, late.model_copy(update={"selected": "allow_attempt"}), NOW, 2 * n + 2)
    assert error.value.code == "event_conflict"


@pytest.mark.parametrize(("n", "sessions", "score", "allowed"), [
    (4, 3, .8, False), (5, 2, .8, False), (5, 3, .699, False),
    (5, 3, .7, True), (5, 3, .701, True),
])
def test_thresholds_do_not_grant_permission(n: int, sessions: int, score: float, allowed: bool) -> None:
    from skaz.knowledge.me.graph import GraphControls, GraphState
    from skaz.knowledge.me.observations import Forecast, Hypothesis, Ledger
    from skaz.knowledge.me.policy import applies

    key = pattern_id("study_revision", "unit", "revision")
    pattern = Hypothesis(
        id=key, family="study_revision", scope="unit", context_key="revision", revision=1, positive=n,
        negative=0, unknown=20, sessions=sessions,
        forecast=Forecast(long=.75, recent=.75, base=.75, graph=score),
        supports=tuple(f"observation_{i}" for i in range(n)), counters=(),
    )
    state = GraphState(revision=1, controls=GraphControls(study=True), ledger=Ledger(patterns={key: pattern}))
    assert not applies(state, pattern, frozenset())
    assert applies(state, pattern, frozenset({"study_revision"})) is allowed
    assert not applies(state.model_copy(update={"controls": GraphControls()}),
                       pattern, frozenset({"study_revision"}))
    stopped = state.model_copy(update={"ledger": state.ledger.model_copy(update={"suppressed": {key}})})
    assert not applies(stopped, pattern, frozenset({"study_revision"}))


@pytest.mark.parametrize("offset", [None, -1, 1])
def test_retained_counts_without_order_cannot_predict_the_past(offset: int | None) -> None:
    from skaz.knowledge.me.observations import SHARED_CHAT, Ledger, RetainedChat, reduce_event

    retained = RetainedChat(positive=6, negative=2, sessions=4,
                            latest_outcome=NOW + timedelta(hours=offset) if offset is not None else None)
    opening = TrustedEvent(
        producer="chat", family="chat_return", session_id="now", scope=SHARED_CHAT, epoch="fresh",
        episode_id="choice", source_ref="source", event_id="event", context_key="branching",
        occurred_at=NOW, sequence=0, kind="opportunity", actor="system",
        offered_set=(Offer(action="return_to_goal"), Offer(action="continue_branch")),
    )
    result, ledger = reduce_event(Ledger(retained_chat=retained), opening, NOW, 1)
    assert result == "accepted"
    before = ledger.episodes["choice"].forecast
    assert before is not None
    if offset == -1:
        assert before.long == pytest.approx(7 / 10)
        assert before.recent == pytest.approx((7 * .75 + 1) / 9)
    else:
        assert before.base == before.graph == .5


def test_six_bb_placeholders_are_unknown_and_recap_is_recorded(tmp_path: Path) -> None:
    graph = MeGraphStore(tmp_path, clock=NOW.isoformat)
    epoch = graph.set_controls(0, chat=True).controls.chat_epoch
    for i in range(7):
        def message(original: Message, index: int = i) -> Message:
            return replace(original, chat_id=f"c{index}", source_version=f"{original.id}-s{index}")

        prior = [message(_answer(seq)) for seq in (1, 2, 3)]
        for step in (message(_jump(4, 1)), message(_jump(6, 2))):
            accept_chat(graph, step, prior, epoch)
            prior.extend((step, message(_answer(step.seq + 1))))
        final = replace(message(_jump(8, 1)), input=MessageInput("Continue this branch."))
        accept_chat(graph, final, prior, epoch, recap="shown" if i == 6 else None)
    ledger = graph.open().ledger
    [pattern] = ledger.patterns.values()
    assert (pattern.positive, pattern.negative, pattern.unknown) == (0, 0, 7)
    assert sum(item.recap == "unknown" for item in ledger.episodes.values()) == 6
    assert sum(item.recap == "shown" for item in ledger.episodes.values()) == 1
