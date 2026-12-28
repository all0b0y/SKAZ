"""Asking the decision layer for a whole step at once."""
from __future__ import annotations

from collections import Counter
from collections.abc import Sequence

from .protocol import Answer, DecisionLayer, Question, Undecided

LAYER_FAILED = "the decision layer failed"
NO_LAYER = "no decision layer is set up"


def undecided_note(step: str, answers: Sequence[Answer]) -> str | None:
    """A journal line for the questions of one step that go to the wiki model, with the usual reason."""
    reasons = [answer.reason for answer in answers if isinstance(answer, Undecided)]
    if not reasons:
        return None
    # "Not confident enough (53% < 70%)": the numbers differ, the reason is the same.
    kinds = Counter(reason.split(" (")[0] for reason in reasons)
    usual = kinds.most_common(1)[0][0]
    example = next(reason for reason in reasons if reason.split(" (")[0] == usual)
    return (f"{step}: the decision model left {len(reasons)} of {len(answers)} questions to the wiki model. "
            f"The most common reason: {example}")


async def ask_layer(layer: DecisionLayer | None, questions: Sequence[Question]) -> list[Answer]:
    """One answer per question. No layer, or an adapter failure, is an explicit ``Undecided``."""
    if not questions:
        return []
    if layer is None:
        return [Undecided(NO_LAYER) for _ in questions]
    try:
        answers = list(await layer.ask_many(questions))
    except Exception:  # an adapter failure is "undecided", never a guess; its text may carry material
        return [Undecided(LAYER_FAILED) for _ in questions]
    if len(answers) != len(questions):
        return [Undecided(LAYER_FAILED) for _ in questions]
    return answers
