"""A test question in the chat: the question open beside the chat goes with the message as a chip.

Decisions 11–12 of ``P3-OPEN-ANSWER-FEEDBACK.md``. The P2 selection carries the test block and the
question by id (``kind="study"``); nothing but the ids is trusted from the client. What the agent gets
depends on the user's answer, enforced here and not by a prompt:

* not checked yet — the question, its type and the options as the user sees them, and that the user
  has not answered: never the right answer(s), which option comes from the source, the accepted
  spellings, the agent's explanation or the source quotes (they hold the answer);
* checked, or the test is finished — the full context: the options with where each comes from, the
  user's answer and how it went (an open answer: its status and key ideas), the right answer, the
  source with quotes.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from ..chats.model import SelectedItem, Selection
from ..chats.selection import SelectionInvalid
from ..chats.store import WIKI_STUDY_CHAT_ID
from .format import Question
from .review import STATUSES

if TYPE_CHECKING:  # the service imports this module
    from .service import StudyService

GONE = "This test is no longer here."
OTHER_CHAT = "This test is in another chat. Save it to the wiki to ask about it here."
_STATUS_WORDS = {"got": "got it", "almost": "almost there", "not_yet": "not yet"}


def _place(study: StudyService, block_id: str, item_id: str) -> tuple[Any, Question, int, int]:
    block = study.store.block(block_id)
    if block is None or block.kind != "test":
        raise SelectionInvalid(GONE)
    questions = {q.id: q for q in study.questions(block)}
    order = [i for i in study._test_order(block) if i in questions]
    if item_id not in questions:
        raise SelectionInvalid("This question is no longer in the test.")
    number = order.index(item_id) + 1 if item_id in order else 1
    return block, questions[item_id], number, len(order) or len(questions)


def check_study_selection(study: StudyService, selection: Selection, *,
                          chat_id: str | None = None) -> Selection:
    """The «📍 question N» chip as stored: one question of an existing test block, its number, the title.

    ``chat_id``: the chat asking (Q1 p3 L9). It asks about its own test, a saved one (in the library)
    or a block of the wiki-study thread (a wiki test opens a new chat) — never another chat's unsaved
    test. ``None``: not checked (a caller that does not pass its chat yet).
    """
    ids = list(dict.fromkeys(item.id for item in selection.items))
    if len(ids) != 1:
        raise SelectionInvalid("Ask about one question at a time.")
    block, _question, number, _total = _place(study, selection.block_id, ids[0])
    if (chat_id is not None and block.chat_id != chat_id and block.page_id is None
            and block.chat_id != WIKI_STUDY_CHAT_ID):
        raise SelectionInvalid(OTHER_CHAT)
    return Selection(block.message_id, block.id, "study", block.title,
                     (SelectedItem(ids[0], f"question {number}"),), "ask")


def study_folders(study: StudyService, block_id: str) -> list[str]:
    """The folders a chat asking about this test belongs to (a new chat from a wiki test is in its folder)."""
    block = study.store.block(block_id)
    if block is None:
        return []
    if block.page_id:
        record = study.kb.page_repo.get(block.page_id)
        if record is not None:
            return list(record.folders)
    return [block.folder_id] if block.folder_id else []


def _entry(study: StudyService, block: Any, item_id: str) -> dict[str, Any] | None:
    attempt = study.attempt(block)
    entry = (attempt.answers.get("items") or {}).get(item_id) if attempt is not None else None
    return dict(entry) if entry else None


_OPEN = "This question of the user's test is open beside the chat. "
_LANGUAGE = ("Answer in the language of the question unless the user wrote their own words in another "
             "language. The question:")
NOT_ANSWERED = (
    _OPEN + "They have NOT answered it yet, so give hints only: what the question asks, the ideas or terms "
    "it needs, a smaller question that leads to it. Never give the answer away, never say or hint which "
    "option is right or wrong, and never look the answer up for them; if they ask for it, suggest they "
    "answer first. A message about something else gets an ordinary answer, but nothing that settles this "
    "question. " + _LANGUAGE
)
ANSWERED = (
    _OPEN + "They have answered it. When they ask about it, explain the question and the right answer from "
    "the source: read and cite the fragments (⟦m:<material_id>:<seg>|<exact words>⟧); what the user got "
    "right first, then what to add, kindly. " + _LANGUAGE
)
ANSWERED_AGENT = (
    _OPEN + "They have answered it. When they ask about it, explain it using the saved right answer and any "
    "key ideas. Start with what the user got right, then explain what to add, kindly. Say the question is "
    "not based on the user's materials. Never invent material citations. " + _LANGUAGE
)
MISSES = 20  # questions listed for a finished test


def results_context(study: StudyService, block: Any) -> str | None:
    """What the agent is told about a finished test: the score and every question that was not right."""
    result = study.result(block)
    attempt = study.attempt(block)
    if result is None or attempt is None:
        return None
    questions = {q.id: q for q in study.questions(block)}
    entries = attempt.answers.get("items") or {}
    misses: list[dict[str, Any]] = []
    for number, row in enumerate(result["rows"], start=1):
        question = questions.get(row["id"])
        if question is None or float(row["score"] or 0.0) >= 1.0:
            continue
        entry = entries.get(question.id) or {}
        picked = entry.get("choices") or []
        given = [o["text"] for o in study.options(block, question) if o["id"] in picked]
        misses.append({"number": number, "question": question.question,
                       "user_answer": "; ".join(given) or entry.get("text") or "skipped",
                       "right_answer": "; ".join(question.answers),
                       "source": [f"m:{c.material_id}:{c.seg}" for c in question.cites]})
    text = (f"Test “{block.title}”, finished: {result['correct']:g} of {result['total']} right.")
    if misses:
        text += "\nNot right:\n" + "\n".join(json.dumps(m, ensure_ascii=False) for m in misses[:MISSES])
        if len(misses) > MISSES:
            text += f"\nand {len(misses) - MISSES} more"
    return text


def question_context(study: StudyService, block_id: str, item_id: str) -> tuple[str, str, str] | None:
    """(note, label, body) for the chat question's context; ``None`` when the test is gone since."""
    try:
        block, question, number, total = _place(study, block_id, item_id)
    except SelectionInvalid:
        return None
    entry = _entry(study, block, item_id)
    finished = study.result(block) is not None
    checked = finished or bool(entry and entry.get("checked"))
    options = study.options(block, question)
    shown: dict[str, Any] = {"test": block.title, "question_number": f"{number} of {total}",
                             "type": question.type, "question": question.question}
    if question.basis == "agent":
        shown["basis"] = "agent"
    if not checked:
        # Only what the user sees before answering: the options' words, never their origin.
        if options:
            shown["options"] = [f"{chr(65 + n)}. {option['text']}" for n, option in enumerate(options)]
        shown["answered"] = False
        return NOT_ANSWERED, "test question", json.dumps(shown, ensure_ascii=False, indent=1)
    skipped = not entry or not entry.get("checked")
    entry = entry or {}
    if options:
        shown["options"] = [
            {"key": chr(65 + n), "text": option["text"],
             "from": ("the agent's knowledge (right)" if question.basis == "agent" else "the source (right)")
             if option.get("right", option["origin"] == "source")
             else "made up by the agent (wrong)",
             "picked_by_user": option["id"] in (entry.get("choices") or [])}
            for n, option in enumerate(options)
        ]
    else:
        shown["user_answer"] = entry.get("text")
    if skipped:
        shown["result"] = "skipped"
    elif entry.get("status") in _STATUS_WORDS:
        shown["result"] = _STATUS_WORDS[entry["status"]] + " (the agent's review, counted by SKAZ)"
        ideas = (entry.get("review") or {}).get("ideas") or []
        shown["key_ideas"] = [{"idea": idea.get("text"),
                               "status": "covered (counted by the user)" if idea.get("by_user")
                               else idea.get("status") if idea.get("status") in STATUSES else "missing"}
                              for idea in ideas]
    else:
        shown["result"] = "right" if float(entry.get("score") or 0.0) >= 1.0 else "not yet right"
    shown["right_answer"] = list(question.answers)
    if question.accept:
        shown["also_accepted"] = list(question.accept)
    shown["source"] = [{"cite": f"m:{c.material_id}:{c.seg}", "quote": c.quote} for c in question.cites]
    if question.explanation:
        shown["agent_explanation"] = question.explanation
    shown["answered"] = True
    note = ANSWERED_AGENT if question.basis == "agent" else ANSWERED
    return note, "test question", json.dumps(shown, ensure_ascii=False, indent=1)
