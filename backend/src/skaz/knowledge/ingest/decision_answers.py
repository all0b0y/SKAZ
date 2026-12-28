"""Keep the decision layer's settled questions independently of the writer's profile."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import asdict

from pydantic import TypeAdapter, ValidationError

from ...native_io import disk_call
from ..decisions.ask import ask_layer
from ..decisions.local import LocalDecider
from ..decisions.protocol import (
    Answer,
    ChoiceAnswer,
    ChoiceQuestion,
    DeciderId,
    DecisionLayer,
    Question,
    YesNoAnswer,
    YesNoQuestion,
)
from ..decisions.subscription import SubscriptionDecider
from ..decisions.systemone import OpenRouterDecider
from ..store.database import KnowledgeDatabase
from .checkpoints import fingerprint
from .execution import current_execution

_ANSWER = TypeAdapter(ChoiceAnswer | YesNoAnswer)


def selected(layer: DecisionLayer) -> DecisionLayer | None:
    current = getattr(layer, "current_layer", None)
    return current() if current else layer


def model_key(layer: DecisionLayer | None) -> str | None:
    if layer is None:
        return None
    if isinstance(layer, LocalDecider):
        return f"local:{layer.manager.model.id}"
    if isinstance(layer, SubscriptionDecider):
        agent = layer.agent
        scope = current_execution()
        profile = scope.profile if scope and scope.profile.engine == agent.engine else None
        model = agent.model or (profile.model if profile else None)
        effort = agent.effort or (profile.effort if profile else None)
        if not model:
            return None  # a provider default could have changed between runs
        return "subscription:" + fingerprint((agent.engine, model, effort))
    model = getattr(layer, "model", None)
    return f"{layer.id}:{model or 'default'}"


def _usable(question: Question, answer: Answer) -> bool:
    # Local and cloud layers already apply their own calibrated thresholds.
    if isinstance(question, YesNoQuestion) and isinstance(answer, YesNoAnswer):
        return 0 <= answer.p_yes <= 1 and answer.p_yes != 0.5
    return (isinstance(question, ChoiceQuestion) and not question.graded
            and isinstance(answer, ChoiceAnswer) and answer.option in question.options
            and 0 <= answer.confidence <= 1)


class DecisionAnswers:
    def __init__(self, db: KnowledgeDatabase, material: str, revision: str, layer: DecisionLayer) -> None:
        self.db, self.material, self.revision, self.layer = db, material, revision, layer
        self.saved: dict[str, str] = {}

    @property
    def id(self) -> DeciderId:
        return self.layer.id

    def prepare(self) -> None:
        with self.db.write() as db:
            db.execute("DELETE FROM decision_answers WHERE material_id=? AND revision<>?",
                       (self.material, self.revision))
            self.saved = dict(db.execute(
                "SELECT question_key, response FROM decision_answers WHERE material_id=? AND revision=?",
                (self.material, self.revision)))

    def _save(self, entries: dict[str, str]) -> None:
        with self.db.write() as db:
            db.executemany("INSERT OR REPLACE INTO decision_answers "
                           "(material_id, revision, question_key, response) "
                           "SELECT id,?,?,? FROM materials WHERE id=?",
                           [(self.revision, key, value, self.material) for key, value in entries.items()])

    async def ask(self, question: Question) -> Answer:
        return (await self.ask_many([question]))[0]

    async def ask_many(self, questions: Sequence[Question]) -> Sequence[Answer]:
        layer = selected(self.layer)
        model = model_key(layer)
        if layer is None or model is None:
            return await ask_layer(layer, questions)

        def key(q: Question) -> str:
            return fingerprint((model, type(q).__name__, asdict(q)))

        answers: dict[int, Answer] = {}
        for i, question in enumerate(questions):
            if raw := self.saved.get(key(question)):
                try:
                    saved = _ANSWER.validate_json(raw, strict=True)
                except ValidationError:
                    continue
                if _usable(question, saved):
                    answers[i] = saved
        missing = [i for i in range(len(questions)) if i not in answers]
        if missing:
            async def keep(batch: Sequence[Question], given: Sequence[Answer]) -> None:
                entries = {key(q): _ANSWER.dump_json(a).decode() for q, a in zip(batch, given, strict=True)
                           if isinstance(a, (ChoiceAnswer, YesNoAnswer)) and _usable(q, a)}
                if entries and model == model_key(layer):
                    await disk_call(self._save, entries)
                    self.saved.update(entries)

            pending = [questions[i] for i in missing]
            # Each completed request survives Stop even if the next request never returns.
            if isinstance(layer, (SubscriptionDecider, OpenRouterDecider, LocalDecider)):
                fresh = await layer.ask_many(pending, keep=keep)
            else:
                fresh = await ask_layer(layer, pending)
                await keep(pending, fresh)
            answers.update(zip(missing, fresh, strict=True))
        return [answers[i] for i in range(len(questions))]
