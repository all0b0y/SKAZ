"""A test based on agent knowledge requires a click, scoped to one live BB receipt.

The click is on its own card, or on the plan of the test when the plan says so (``plan.PlanTestArgs``)."""
from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from typing import Literal

from ...native_io import disk_call
from ..permissions.ask_tool import BB_WAIT_S
from ..permissions.questions import STUDY_CONSENT, STUDY_PLAN, QuestionBroker, Reply
from ..permissions.store import QuestionOption, RunRef
from ..store.database import KnowledgeDatabase
from .bb_choice import pending_choice
from .plan import CANCEL as PLAN_CANCEL

_ALLOW = "Я согласен"
_CANCEL = "Отмена"
_OPTIONS = (QuestionOption(_ALLOW), QuestionOption(_CANCEL))
_TIMEOUT = timedelta(minutes=10)
Decision = Literal["ask", "approved", "declined", "unavailable"]


def _decision(db: KnowledgeDatabase, ref: RunRef, *, consume: bool = False) -> Decision:
    """Only a deliberate Cancel click is a user refusal. Never attribute a timeout to the user."""
    with (db.write() if consume else db.read()) as connection:
        row = connection.execute(
            "SELECT t.id, t.used_test_consent, q.id AS question, q.status, q.answer, q.answered_at "
            "FROM bb_chat_turn_inputs t JOIN bb_chat_activations a ON t.chat_id = a.chat_id "
            "AND t.request_id = a.read_message_id LEFT JOIN agent_questions q ON q.run_id = a.id "
            "AND q.chat_id = t.chat_id AND q.message_id = t.request_id AND (q.id LIKE ? OR (q.id LIKE ? "
            "AND q.status = 'answered' AND q.answer != ? AND json_extract(q.detail, '$.knowledge') = 1)) "
            "WHERE a.id = ? AND a.revoked = 0 AND t.chat_id = ? AND t.request_id = ? "
            "AND t.dispatched_at IS NOT NULL AND t.answer_id IS NULL ORDER BY q.rowid DESC LIMIT 1",
            (STUDY_CONSENT + "%", STUDY_PLAN + "%", PLAN_CANCEL, ref.run_id, ref.chat_id, ref.message_id),
        ).fetchone()
        if row is None or row["used_test_consent"]:
            return "unavailable"
        if not row["question"]:
            return "ask"
        if row["status"] == "answered" and row["answer"] == _CANCEL:
            return "declined"
        agreed = row["question"].startswith(STUDY_PLAN) or row["answer"] == _ALLOW
        if row["status"] != "answered" or not agreed or not row["answered_at"]:
            return "unavailable"
        elapsed = datetime.now(UTC) - datetime.fromisoformat(row["answered_at"])
        if not timedelta() <= elapsed <= _TIMEOUT:
            return "unavailable"
        if not consume:
            return "approved"
        used = connection.execute(
            "UPDATE bb_chat_turn_inputs SET used_test_consent = ? "
            "WHERE id = ? AND used_test_consent IS NULL", (row["question"], row["id"]),
        ).rowcount == 1
        return "approved" if used else "unavailable"


def consume(db: KnowledgeDatabase, ref: RunRef) -> bool:
    return _decision(db, ref, consume=True) == "approved"


class StudyConsent:
    def __init__(self, questions: QuestionBroker) -> None:
        self.questions = questions
        self.db = questions.store.db

    def _is_test_offer(self, ref: RunRef, text: str, options: list[QuestionOption]) -> bool:
        from ..api.schemas_chats import KbMessageInput

        if len(options) != 2 or not any(re.search(r"\b(?:да|yes|согласен|разрешаю)\b", o.label, re.I)
                                        for o in options):
            return False
        with self.db.read() as connection:
            row = connection.execute(
                "SELECT user_input FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id = ? "
                "AND dispatched_at IS NOT NULL AND answer_id IS NULL",
                (ref.chat_id, ref.message_id),
            ).fetchone()
        return row is not None and pending_choice(
            KbMessageInput.model_validate_json(row["user_input"]), text,
        ) == "test"

    async def normalize(self, ref: RunRef, text: str, options: list[QuestionOption]) -> Reply | None:
        if not await disk_call(self._is_test_offer, ref, text, options):
            return None
        return await self._ask(ref, "")

    async def _ask(self, ref: RunRef, title: str) -> Reply:
        prior = await disk_call(_decision, self.db, ref)
        if prior == "unavailable":
            return Reply("cancelled", None)
        if prior != "ask":
            return Reply("answered", _ALLOW, 0) if prior == "approved" else Reply("answered", _CANCEL, 1)
        name = " ".join(title.split())[:120]
        topic = f" «{name}»" if name else ""
        prompt = (f"Разрешить создать один тест{topic} по общим знаниям агента? "
                  "Вопросы могут не опираться на материалы вашей библиотеки.")
        return await self.questions.ask(ref, prompt, _OPTIONS, wait_s=BB_WAIT_S, study_consent=True)

    async def approve(self, ref: RunRef, title: str) -> Decision:
        reply = await self._ask(ref, title)
        if reply.status != "answered" or reply.option_index is None:
            return "unavailable"
        return "approved" if reply.option_index == 0 else "declined"
