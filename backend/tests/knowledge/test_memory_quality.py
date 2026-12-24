"""The memory questions agree with the chats they are about, and the measuring script judges correctly.

No model runs here. How well SKAZ remembers is measured by ``scripts/memory_quality.py``.
"""
from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "memory_quality.py"
spec = importlib.util.spec_from_file_location("memory_quality", SCRIPT)
assert spec is not None and spec.loader is not None
quality = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = quality
spec.loader.exec_module(quality)

HISTORY, LABELS = quality.fixtures()
CHATS = {chat["id"]: chat for chat in HISTORY["chats"]}
QUESTIONS: list[dict[str, Any]] = LABELS["questions"]
#: Their answer is worked out from several chats, so it is written in none of them.
WORKED_OUT = {"several-01", "several-02", "several-03", "several-04", "time-01", "time-05"}


def said(keys: list[str]) -> str:
    return "\n".join(text for key in keys for turn in CHATS[key]["turns"] for text in turn)


def best_reply(question: dict[str, Any]) -> dict[str, Any]:
    kind = question["kind"]
    if kind == "dates":
        return {"dates": question["gold"]}
    if kind == "order":
        return {"order": ", ".join(question["gold"])}
    if kind == "choice":
        return {"choice": question["gold"]}
    if kind == "case":
        return {"found": bool(question["accept"]), "what_helped": said(question["evidence"])}
    if kind == "alone":
        return {"reply": "В прошлый раз помогло это: " + said(question["evidence"])}
    return {"known": kind == "fact", "answer": ""}


def test_the_questions_are_the_frozen_ones() -> None:
    assert quality.fingerprint() == quality.FROZEN, "Changed questions need a new measurement of everything."
    assert len(CHATS) == len(HISTORY["chats"]) and len({q["id"] for q in QUESTIONS}) == len(QUESTIONS)
    assert max(chat["at"] for chat in CHATS.values()) < HISTORY["today"]


@pytest.mark.parametrize("question", QUESTIONS, ids=lambda question: question["id"])
def test_a_question_agrees_with_the_chats(question: dict[str, Any]) -> None:
    kind, evidence = question["kind"], said(question["evidence"])
    if kind == "dates":
        assert question["gold"] == sorted(CHATS[key]["at"][:10] for key in question["evidence"])
    if kind == "order":
        assert sorted(question["gold"]) == list("ABCDE"[:len(question["items"])])
    if kind == "choice":
        assert len(set(question["options"])) == 4 and question["gold"] in "ABCD"
        assert question.get("over") != question["gold"]
        assert ("over" in question) == (question["group"] == "ignore")
    if kind == "absent":
        users = "\n".join(turn[0] for chat in CHATS.values() for turn in chat["turns"])
        assert not re.search(question["never"], users, re.I)
    if kind == "fact" and question["id"] not in WORKED_OUT:
        assert any(re.search(pattern, evidence, re.I | re.S) for pattern in question["accept"])
    if kind in ("case", "alone") and question["accept"]:
        assert any(re.search(pattern, evidence, re.I) for pattern in question["accept"])
    if kind != "fact":
        assert quality.judge(question, best_reply(question))["right"] == 1


def test_what_the_student_asked_to_keep_is_in_the_chats() -> None:
    for entry in LABELS["me"]:
        assert entry["text"].casefold().rstrip(".") in said([entry["chat"]]).casefold()
    for fact in LABELS["facts"] + LABELS["not_facts"]:
        assert all(key in CHATS for key in fact["evidence"])


def judged(key: str, reply: dict[str, Any], repeat: int = 0) -> dict[str, Any]:
    question = next(item for item in QUESTIONS if item["id"] == key)
    return dict(quality.judge(question, reply, repeat))


def test_an_outdated_value_is_wrong_unless_the_current_one_comes_first() -> None:
    def server(answer: str, known: bool = True) -> tuple[float, bool, bool]:
        result = judged("update-04", {"known": known, "answer": answer})
        return result["right"], result["outdated"], result["refused"]

    assert server("Соня") == (1, False, False)
    assert server("Соня, раньше Марат") == (1, False, False)
    assert server("Марат") == (0, True, False)
    assert server("Марат, помогала Соня") == (0, True, False)
    assert server("Кирилл") == (0, False, False)
    assert server("", known=False) == (0, False, True)
    assert judged("several-02", {"known": True, "answer": "112\u202f900 рублей"})["right"] == 1


def test_dates_order_and_refusals_are_counted() -> None:
    three = next(q for q in QUESTIONS if q["kind"] == "dates" and len(q["gold"]) == 3)
    assert judged(three["id"], {"dates": [*three["gold"][:2], "2020-01-01"]})["right"] == pytest.approx(2 / 3)
    none = next(q for q in QUESTIONS if q["kind"] == "dates" and not q["gold"])
    assert judged(none["id"], {"dates": ["2026-03-04"]})["right"] == 0
    assert quality.tau("ABCD", "ABDC") == pytest.approx(4 / 6)
    assert quality.tau("ABCD", "DCBA") == quality.tau("ABCD", "ABC") == -1
    assert judged("absent-04", {"known": True, "answer": "Вы не вегетарианец"})["right"] == 1
    assert judged("absent-04", {"known": True, "answer": "Пять лет"})["right"] == 0


def test_options_move_with_every_repeat_and_are_read_back() -> None:
    question = next(q for q in QUESTIONS if q["id"] == "ignore-01")
    for repeat in range(5):
        lines = quality.message(question, repeat).splitlines()[-4:]
        wanted = question["options"]["ABCD".index(question["gold"])]
        (letter,) = [line[0] for line in lines if line[3:] == wanted]
        assert judged("ignore-01", {"choice": letter}, repeat)["right"] == 1
    assert judged("ignore-01", {"choice": "A"})["over"] is True


def test_only_chats_whose_text_was_seen_count_as_found() -> None:
    question = {"kind": "fact", "evidence": ["c03", "c08"]}
    listed = '{"rows": [], "latest_chats": [["chat-c03", "Размер"], ["chat-c08", "Соус"]]}'
    assert quality.recall(question, CHATS, [("SELECT 1", listed)]) == 0
    assert quality.recall(question, CHATS, [("SELECT 1", '{"rows": [["chat-c03"]]}')]) == 0.5


async def test_a_deleted_chat_leaves_nothing_in_the_search_or_in_me() -> None:
    assert await quality.deletion() == []
