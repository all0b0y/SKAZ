"""Found live on 28 December 2026 with GPT 6 Luna.

A request about 12 V and 3 A came with fifty lines of a bird log, matched by "12" and "3" alone. A question
about 17 June in square 23 missed its line for the same reason. And the agent skipped a skill whose
description fitted the request: the list came only as data it was told not to follow.
"""
from __future__ import annotations

import random

import pytest

from skaz.knowledge.extensions.capabilities import installed_skills
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.research.collect import collect
from skaz.knowledge.research.intent import plan
from skaz.knowledge.service import KnowledgeService

from .test_tools_extensions import seed

OPEN = "<untrusted-data"
STORK = "17 июня, квадрат 23: чёрный аист, 5 особей, кормились у старой плотины."
LECTURE = ("Закон Ома: сила тока равна напряжению, делённому на сопротивление.",
           "Вольтметр включают параллельно участку цепи.",
           "Прибор Вестона хранится под номером 63.")


@pytest.fixture
def library(ready: KnowledgeService) -> tuple[KnowledgeService, str, str]:
    choose = random.Random(7)
    days = [f"{day} {month}" for month in ("апреля", "мая", "июня") for day in range(1, 31)]
    birds = ["серая цапля", "кряква", "лысуха", "чомга"]
    rows = [f"{choose.choice(days)}, квадрат {choose.randint(1, 40)}: {choose.choice(birds)}, "
            f"{choose.randint(1, 9)} особей." for _ in range(1500)]
    rows[1100] = STORK
    log = ready.create_material("fld-inbox", "Журнал наблюдений за птицами", "text",
                                [FragmentInput(row) for row in rows])
    lecture = ready.create_material("fld-inbox", "Лекция 3. Напряжение", "text",
                                    [FragmentInput(row) for row in LECTURE])
    return ready, log.manifest.id, lecture.manifest.id


def test_measurements_do_not_bring_a_log_full_of_the_same_numbers(library) -> None:
    kb, log, lecture = library
    found = collect(kb, plan("Напиши короткий лабораторный отчёт: измерили напряжение 12 В и ток 3 А, "
                             "нашли сопротивление."), None)
    note = found.note()
    assert LECTURE[0] in note and lecture in note
    assert log not in note


@pytest.mark.parametrize("question", [
    "Кого видели 17 июня в квадрате 23?", "Что записано в журнале 17 июня про квадрат 23?",
])
def test_a_date_and_a_number_with_its_word_find_their_line(library, question: str) -> None:
    kb, _log, _lecture = library
    assert STORK in collect(kb, plan(question), None).note()


def test_a_number_still_finds_what_only_it_names(library) -> None:
    kb, log, lecture = library
    found = collect(kb, plan("Где встречается число 63?"), None)
    assert LECTURE[2] in found.note() and log not in found.read
    third = collect(kb, plan("О чём лекция 3?"), None)
    assert third.read[:1] == (lecture,)
    # Nothing but the number was asked: then its matches are the answer.
    alone = plan("Где есть 12?")
    assert alone.queries == ("12",) and collect(kb, alone, None).note()


def test_long_numbers_and_codes_are_searched_as_before() -> None:
    assert plan("Где в отчёте написано 250?").queries[0] == "250"
    assert "001" in plan("В каком документе есть 001?").queries
    assert "2024" in plan("Какие рейсы были в 2024 году?").queries


def test_the_rule_to_use_a_skill_is_said_by_skaz_and_not_as_data(ready: KnowledgeService) -> None:
    assert installed_skills(ready) == ""
    seed(ready, "ext-000000000001", "skill",
         {"name": "lab-report", "description": "Use when the user asks for a lab report."},
         "https://example.invalid/s/1")
    text = installed_skills(ready)
    rule, data = text.split(OPEN, 1)
    assert "skaz_skill_read" in rule and "before you answer" in rule.lower()
    assert "lab-report" in data and "lab-report" not in rule
