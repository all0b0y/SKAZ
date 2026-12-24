"""What a test will be about, agreed with the user before its questions are written.

The New dialog and a chat both show the same plan: one sentence, the topics, how many questions and of
which types. The user can change any of it. Questions are written only after that.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Annotated, Any

from pydantic import Field

from ...native_io import disk_call
from ..agents.tools import _Args
from ..permissions.ask_tool import BB_WAIT_S
from ..permissions.questions import STUDY_PLAN, QuestionBroker, Reply
from ..permissions.store import QuestionOption, RunRef
from ..store.database import KnowledgeDatabase
from .checks import MAX_ITEMS, Refused, _inert, clean_study_title
from .format import QuestionType

MAX_TOPICS = 12
MAX_TOPIC = 160
MAX_ABOUT = 300
#: What one call from a chat can carry.
MAX_QUESTIONS = 40
APPROVE = "Make the test"
CANCEL = "Cancel"
_OPTIONS = (QuestionOption(APPROVE), QuestionOption(CANCEL))
_NAMES: dict[QuestionType, str] = {
    "choice": "one answer", "multi": "several answers", "short": "short answer", "open": "open answer",
}


@dataclass(frozen=True)
class TestPlan:
    about: str
    topics: tuple[str, ...]
    count: int
    types: tuple[QuestionType, ...]

    __test__ = False  # not a pytest class


class PlanIn(_Args):
    about: str = Field(min_length=1, max_length=MAX_ABOUT,
                       description="One sentence: what this test checks, in the user's language.")
    topics: list[Annotated[str, Field(min_length=1, max_length=MAX_TOPIC)]] = Field(
        min_length=1, max_length=MAX_TOPICS,
        description="What it covers: 3–8 short names of parts of the subject, most important first.")
    count: int = Field(ge=1, le=MAX_ITEMS, description="How many questions.")
    types: list[QuestionType] = Field(
        min_length=1, max_length=4,
        description="Which question types: choice (one right option), multi (several), short, open.")

    def checked(self) -> TestPlan:
        """The plan as shown: plain words, nothing repeated, nothing that reads like instructions."""
        topics: dict[str, str] = {}
        for topic in self.topics:
            try:
                text = _inert(topic, "A topic")
            except Refused:
                continue
            topics.setdefault(text.casefold(), text)
        if not topics:
            raise Refused("The plan has no topics.")
        return TestPlan(_inert(self.about, "The description"), tuple(topics.values()), self.count,
                        tuple(dict.fromkeys(self.types)))


class PlanTestArgs(PlanIn):
    count: int = Field(ge=1, le=MAX_QUESTIONS, description="How many questions.")
    title: str = Field(min_length=1, max_length=120, description="Test title (also its file name in Study).")
    knowledge: bool = Field(
        default=False,
        description="true when some questions will rest on your own knowledge (basis 'agent'), which the "
        "user asked for. The user's approval of the plan then covers them.")


def in_words(title: str, plan: TestPlan) -> str:
    """The plan as one readable line: the chat's history and any screen without the card show this."""
    return (f"{title} · {plan.count} questions ({', '.join(_NAMES[kind] for kind in plan.types)}). "
            f"{plan.about} Topics: {'; '.join(plan.topics)}.")


#: "Make it right away", "without a plan". Decided by the user's words, not by the agent: OpenCode read
#: «Сделай тест из 4 вопросов» as "at once" and skipped the plan (22 December). «Сразу по двум лекциям» and
#: "all at once" say something else.
_AT_ONCE = re.compile(
    r"(?<!не )\bсразу\b(?!\s+(?:по|из|о|об|на|для|к|с|со|вс\w+|несколько|дв\w+|тр[иёе]\w*|после)\b)"
    r"|\bбез\s+(?:\w+\s+){0,2}(?:план|описани|согласовани|уточнени|подтверждени)\w*"
    r"|\bбез лишних вопросов\b"
    r"|\b(?:план|описани[ея])\w*\s+не\s+(?:над|нуж)\w*"
    r"|\bне\s+(?:над|нуж)\w*\s+(?:\w+\s+)?(?:план|описани)\w*"
    r"|\bне\s+(?:показывай|спрашивай|уточняй|согласовывай)\w*"
    r"|\b(?:right|straight) away\b|\bimmediately\b"
    r"|\b(?:without|no|skip|don['’]?t (?:need|show))\s+(?:me\s+)?(?:a |the |any )?"
    r"(?:plan|outline|confirmation)\b"
    r"|\b(?:don['’]?t|without) ask(?:ing)?\b",
    re.IGNORECASE,
)


def asks_at_once(words: str | None) -> bool:
    return words is not None and _AT_ONCE.search(" ".join(words.split())) is not None


def planned(db: KnowledgeDatabase, ref: RunRef) -> bool:
    """The user approved a plan in this chat and no test has been made from it yet. A plan that waited too
    long counts from the user's next message: they saw it and may agree in their own words. One they
    stopped has ``answered_at`` and doesn't count."""
    with db.read() as connection:
        return connection.execute(
            "SELECT 1 FROM agent_questions WHERE chat_id = ? AND id LIKE ? "
            "AND ((status = 'answered' AND answer != ?) OR (status IN ('superseded', 'cancelled') "
            "AND answered_at IS NULL AND message_id != ?)) "
            "AND COALESCE(answered_at, created_at) >= COALESCE((SELECT MAX(created_at) FROM study_blocks "
            "WHERE chat_id = ? AND kind = 'test' AND origin = 'agent'), '')",
            (ref.chat_id, STUDY_PLAN + "%", CANCEL, ref.message_id, ref.chat_id),
        ).fetchone() is not None


class PlanApproval:
    """Shows the plan in a chat and waits for the user, like any question of the agent."""

    def __init__(self, questions: QuestionBroker) -> None:
        self.questions = questions

    async def ask(self, ref: RunRef, args: PlanTestArgs) -> dict[str, Any]:
        try:
            title, plan = clean_study_title(args.title), args.checked()
        except Refused as error:
            return {"status": "invalid", "reason": str(error)}
        detail = {"title": title, "about": plan.about, "topics": list(plan.topics), "count": plan.count,
                  "types": list(plan.types), "knowledge": args.knowledge}
        reply = await self.questions.ask(ref, in_words(title, plan), _OPTIONS, wait_s=BB_WAIT_S, plan=detail)
        return _outcome(reply)

    async def allows(self, ref: RunRef, words: str | None) -> bool:
        """Whether a test may be made now; ``words`` is the message this answer replies to."""
        return asks_at_once(words) or await disk_call(planned, self.questions.store.db, ref)


def _outcome(reply: Reply) -> dict[str, Any]:
    if reply.status == "timed_out":
        return {"status": "timed_out",
                "message": "End this turn now with one short sentence. Don't make the test and don't ask "
                           "again. The plan stays in the chat; the user's decision comes as a new message."}
    if reply.status == "cancelled":
        return {"status": "cancelled", "reason": "The user stopped the answer."}
    if reply.option_index == 1:
        return {"status": "cancelled", "reason": "user_declined",
                "message": "The user doesn't want this test. Don't make it and don't ask again."}
    if reply.option_index == 0:
        return {"status": "approved", "message": "Make the test now, exactly by this plan."}
    return {"status": "approved", "changes": reply.text,
            "message": "The user changed the plan. Make the test now by their version."}
