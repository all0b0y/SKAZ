"""Translate accepted SKAZ actions to local Me observations."""
from __future__ import annotations

import logging
import re
from collections.abc import Sequence
from datetime import datetime
from hashlib import sha256
from typing import TYPE_CHECKING

from ...native_io import disk_call
from ..study.activity import CaptureStudyActivity, StudyActivity, StudyObserver
from . import MeError
from .experience import feedback, own_input, target
from .graph import MeGraphStore
from .observations import SHARED_CHAT, Action, Ledger, Offer, Recap, TrustedEvent

if TYPE_CHECKING:
    from ..chats.model import Message

log = logging.getLogger(__name__)

_RETURN = re.compile(
    r"(?:let['’]s (?:go|get) back to the original (?:question|goal)"
    r"|return to the original (?:question|goal)|верн[её]мся к исходно(?:му вопросу|й цели))[.!?]?",
    re.IGNORECASE,
)
_CONTINUE = re.compile(
    r"(?:let['’]s continue (?:this branch|on this point)|continue this branch|продолжим эту ветку)[.!?]?",
    re.IGNORECASE,
)


def _label(text: str) -> Action | None:
    clean = text.strip()
    if _RETURN.fullmatch(clean):
        return "return_to_goal"
    return "continue_branch" if _CONTINUE.fullmatch(clean) else None


CHAT_WINDOW = 8


def _window(question: Message, prior: Sequence[Message]) -> list[Message]:
    """Use only earlier turns of this chat. Delivery order can differ from callbacks."""
    visible = sorted((item for item in prior if item.chat_id == question.chat_id
                      and item.seq < question.seq and item.role in ("assistant", "user")),
                     key=lambda item: item.seq)
    answers = [i for i, item in enumerate(visible) if item.role == "assistant" and item.state == "done"]
    return visible[answers[-CHAT_WINDOW - 1] + 1:] if len(answers) > CHAT_WINDOW else visible


def _answer_ref(answer: Message) -> str:
    # A native answer identifier may contain arbitrary punctuation. Do not persist it as a label.
    if re.fullmatch(r"[A-Za-z0-9_:-]{1,180}", answer.me_source):
        return answer.me_source
    return "answer-" + sha256(f"{answer.chat_id}|{answer.me_source}".encode()).hexdigest()


def _anchor(question: Message, prior: Sequence[Message]) -> str | None:
    picked = question.input.selection if question.input is not None else None
    if picked is None or question.role != "user" or question.state != "done":
        return None
    answers = [item for item in prior if item.role == "assistant" and item.state == "done"]
    return next((_answer_ref(item) for item in answers[:-1] if item.id == picked.message_id), None)


def _other_pivot(anchor: str, prior: Sequence[Message], *,
                 ledger: Ledger | None = None, epoch: str | None = None) -> tuple[str, ...]:
    """A jump can open an opportunity and still be the next jump's evidence."""
    reply: Message | None = None
    for index in range(len(prior) - 1, -1, -1):
        question = prior[index]
        if question.role == "assistant":
            if reply is None:
                reply = question
            continue
        answer, reply = reply, None
        if answer is None or answer.state != "done" or answer.reply_to not in (None, question.id):
            continue
        other = _anchor(question, prior[:index])
        if other is None or other == anchor:
            continue
        if ledger is not None:
            event = ledger.episodes.get(question.me_source)
            if (event is None or event.family != "chat_return" or event.epoch != epoch
                    or event.session_id != question.chat_id
                    or (event.context_key != other and other not in event.sources)):
                continue
        return question.me_source, other, _answer_ref(answer)
    return ()


def is_branching(question: Message, prior: Sequence[Message]) -> bool:
    """Current turn context only. This does not need, or create, learning evidence."""
    visible = _window(question, prior)
    anchor = _anchor(question, visible)
    return anchor is not None and bool(_other_pivot(anchor, visible))


def accept_chat(graph: MeGraphStore, question: Message, prior: Sequence[Message], epoch: str,
                *, recap: Recap | None = None) -> None:
    """Only a trusted delivery signal or a choice before any answer can certify no recap."""
    given = question.input
    if given is None or question.role != "user" or question.state != "done":
        return
    scope = question.chat_id
    stamp = datetime.fromisoformat(question.created_at)
    state = graph.open()
    if state.controls.learning_epoch("chat") != epoch:
        return
    attempt = target(state.replies, question, prior, epoch)
    if attempt is not None:
        reactions = feedback(attempt, given)
        if reactions:
            graph.react(attempt.answer, epoch, question.me_source, question.seq, reactions)

    visible = _window(question, prior)
    previous = next((item for item in reversed(visible) if item.role == "user"), None)
    episode = state.ledger.episodes.get(previous.me_source) if previous is not None else None
    if (previous is not None and previous.state == "done" and episode is not None
            and episode.session_id == scope and episode.family == "chat_return" and episode.epoch == epoch
            and episode.eligible and episode.kind == "opportunity"):
        answers = tuple(_answer_ref(item) for item in visible
                        if item.role == "assistant" and item.seq > previous.seq)
        evidence: Recap = recap or ("unknown" if answers else "absent")
        text = given.text if own_input(given) and given.selection is None else ""
        label = _label(text) if evidence == "absent" else None
        graph.observe(TrustedEvent(
            producer="chat", family="chat_return", event_id=f"{question.me_source}:outcome",
            source_ref=question.me_source, episode_id=episode.id, session_id=episode.session_id,
            scope=episode.scope, context_key=episode.context_key, epoch=epoch, sequence=episode.sequence + 1,
            occurred_at=stamp, actor="user", kind="choice" if label else "close", selected=label,
            uncued=label is not None, recap=evidence, dependencies=answers,
        ))
    anchor = _anchor(question, visible)
    if anchor is None:
        return
    other = _other_pivot(anchor, visible, ledger=state.ledger, epoch=epoch)
    offers = (Offer(action="return_to_goal"), Offer(action="continue_branch"))
    graph.observe(TrustedEvent(
        producer="chat", family="chat_return", event_id=f"{question.me_source}:context",
        source_ref=question.me_source, episode_id=question.me_source, session_id=scope,
        scope=SHARED_CHAT if other else scope, epoch=epoch,
        context_key="branching" if other else anchor, sequence=0, occurred_at=stamp,
        kind="opportunity" if other else "branch", actor="system" if other else "user",
        offered_set=offers if other else (), dependencies=(anchor, *other),
    ))


def _study_signal(graph: MeGraphStore, epoch: str, event: StudyActivity) -> None:
    # The current UI confirms these actions without confirming that both a voluntary attempt
    # and a walkthrough were available. Record an ineligible episode in the isolated profile.
    identity = sha256(
        f"{event.block_id}\0{event.session_id}\0{event.item_id}\0{event.kind}".encode()
    ).hexdigest()[:32]
    graph.observe(TrustedEvent(
        producer="study", family="study_revision", event_id=identity, episode_id=identity,
        source_ref=event.source_ref, scope=event.block_id, session_id=event.session_id,
        context_key="revision",
        epoch=epoch, sequence=0, occurred_at=datetime.fromisoformat(event.occurred_at),
        kind=event.kind, actor="user",
    ))


def study_observer(graph: MeGraphStore) -> CaptureStudyActivity:
    async def capture() -> StudyObserver | None:
        try:
            epoch = await disk_call(graph.source_epoch, "study")
        except (MeError, OSError) as error:
            log.warning("Cannot capture Study learning permission: %s", type(error).__name__)
            return None
        if epoch is None:
            return None

        async def observe(event: StudyActivity) -> None:
            try:
                await disk_call(_study_signal, graph, epoch, event)
            except (MeError, OSError, ValueError) as error:
                # The Study command already committed. Never log the activity or error payload.
                log.warning("Cannot record Study observation: %s", type(error).__name__)

        return observe

    return capture
