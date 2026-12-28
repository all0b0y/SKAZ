"""What a test will be about, agreed with the user before its questions are written.

The New dialog and a chat both show the same plan: one sentence, the topics, how many questions and of
which types. The user can change any of it. Questions are written only after that.
"""

from __future__ import annotations

import json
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
    r"\bбез\s+(?:предварительн\w+\s+)?(?:плана|согласования|уточнений|подтверждения)\b"
    r"|\bплан\s+не\s+(?:надо|нужен)\b"
    r"|\bне\s+(?:(?:надо|нужен|показывай|спрашивай|предлагай|составляй)\s+(?:мне\s+)?план\w*"
    r"|спрашивай(?:те)?(?=\s*(?:[.!?,]|$)))\b"
    r"|\b(?:without|no|skip|don['’]?t (?:need|show|ask for))\s+(?:me\s+)?(?:a |the |any )?"
    r"(?:plan|outline|confirmation)\b"
    r"|(?:^|[.,!?]\s*|\bда\s+)(?:давай\s+)?сразу(?=\s*(?:[.!?,]|$))"
    r"|(?<!\bне )\b(?:давай|начн\w+|тест|квиз)\s+сразу\b(?!\s+(?:по|из|после|перед)\b)"
    r"|(?<!\bне )\bсразу\s+(?:давай|начн\w+|тест|квиз)\b"
    r"|\b(?:start|quiz|test|quiz me|start it|make it)\s+(?:(?:right|straight) away|immediately)\b"
    r"(?!\s+(?:after|before|following)\b)",
    re.IGNORECASE,
)
_CREATE = r"(?:сдела\w+|состав\w+|созда\w+|подготов\w+|make|create|prepare|start)"
_TEST = r"(?:тест|квиз|quiz|test)"
_NOW = r"(?:сразу|immediately|right away)"
_REQUEST = re.compile(
    rf"(?<!\bне )(?<!\bnot )\b(?:{_NOW}\s+{_CREATE}|{_CREATE}\s+{_NOW})\s+"
    rf"(?:\w+\s+){{0,3}}{_TEST}\b"
    rf"|\b{_CREATE}\s+(?:\w+\s+){{0,3}}{_TEST}\s+(?:по|про|на тему|on|about)\s+"
    rf"(?:[\w-]+\s+){{1,8}}(?<!\bне )(?<!\bnot ){_NOW}\s*(?:[.!?,]|$)", re.I,
)


def asks_at_once(words: str | None) -> bool:
    text = " ".join((words or "").split())
    text = re.sub(r'«[^»]*»|"[^"]*"|“[^”]*”', " ", text)
    return bool(_AT_ONCE.search(text) or _REQUEST.search(text))


@dataclass(frozen=True)
class ApprovedPlan:
    id: str
    count: int
    knowledge: bool


def planned(db: KnowledgeDatabase, ref: RunRef) -> ApprovedPlan | None:
    """Use the most recent plan only. A missed card belongs to exactly one follow-up."""
    with db.read() as connection:
        row = connection.execute(
            "SELECT id, message_id, status, answer, answered_at, created_at, detail FROM agent_questions "
            "WHERE chat_id=? AND id LIKE ? ORDER BY rowid DESC LIMIT 1", (ref.chat_id, STUDY_PLAN + "%"),
        ).fetchone()
        if not row or not row["detail"]:
            return None
        detail = json.loads(row["detail"])
        if detail.get("used"):
            return None
        if "used" not in detail and connection.execute(
            "SELECT 1 FROM study_blocks WHERE chat_id=? AND kind='test' AND origin='agent' "
            "AND created_at >= ? LIMIT 1", (ref.chat_id, row["answered_at"] or row["created_at"]),
        ).fetchone():
            # Older plans only recorded consumption through the creation time of the resulting test.
            return None
        if row["status"] == "answered":
            if row["answer"] == CANCEL or not row["answered_at"]:
                return None
        elif row["status"] in ("superseded", "cancelled") and row["answered_at"] is None:
            recent = [r[0] for r in connection.execute(
                "SELECT request_id FROM bb_chat_turn_inputs WHERE chat_id=? AND dispatched_at IS NOT NULL "
                "ORDER BY dispatched_at DESC, id DESC LIMIT 2", (ref.chat_id,),
            )]
            if recent != [ref.message_id, row["message_id"]]:
                return None
        else:
            return None
        # Only the server-recorded button can grant knowledge. Free text can be identical to its label.
        knowledge = (detail.get("knowledge") is True and detail.get("accepted") is True
                     and row["answer"] == APPROVE)
        return ApprovedPlan(row["id"], int(detail["count"]), knowledge)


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
                  "types": list(plan.types), "knowledge": args.knowledge, "used": False}
        reply = await self.questions.ask(ref, in_words(title, plan), _OPTIONS, wait_s=BB_WAIT_S, plan=detail)
        return _outcome(reply)

    async def current(self, ref: RunRef) -> ApprovedPlan | None:
        return await disk_call(planned, self.questions.store.db, ref)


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
