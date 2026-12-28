"""Regenerate the Paper smoke fixtures with the backend used for chat responses.

    PYTHONPATH=backend/src backend/.venv/bin/python paper/smoke/blockExamples.py

The source catalogue is synthetic. No profile, network or library access is needed.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from skaz.knowledge.answer_blocks.part import BlockPart, BlockSource, MaterialSource, PageSource
from skaz.knowledge.answer_blocks.registry import BLOCKS, build_block
from skaz.knowledge.api.schemas import KbCitation, KbPageRef
from skaz.knowledge.api.schemas_blocks import KbAnswerBlockPart, answer_block_part

PAGE = KbPageRef(id="pg-7a8b9c", title="Желательные трудности", kind="concept")
QUOTE = "Вспоминать труднее, чем перечитывать, и именно поэтому это работает"
TITLES = [
    "История интервальных повторений", "Обозначения FSRS", "Лекция 4",
    "Желательные трудности", "Roediger и Karpicke, 2006", "Обзор Cepeda, 2006",
]
MATERIALS = {
    f"mat-e54{number:03d}": KbCitation(
        material_id=f"mat-e54{number:03d}", material_title=title, available=True, seg=1,
        start_ms=1_102_000 if number == 3 else None, end_ms=1_120_000 if number == 3 else None,
        page=None if number == 3 else number, year=2025 if number == 3 else None,
    )
    for number, title in enumerate(TITLES, 1)
}
HISTORY, FSRS, LECTURE, LEARNING, RECALL, REVIEW = [f"m:{mid}:1" for mid in MATERIALS]
BOOK = "mat-e54007"
MATERIALS[BOOK] = KbCitation(
    material_id=BOOK, material_title="Über das Gedächtnis", available=True, seg=1,
    start_ms=None, end_ms=None, page=76, year=1885,
)
SOURCES: dict[str, BlockSource] = {
    **{f"m:{mid}:1": MaterialSource(mid, 1) for mid in MATERIALS},
    f"{LECTURE}|{QUOTE}": MaterialSource(LECTURE.split(":")[1], 1, QUOTE),
    f"p:{PAGE.id}": PageSource(PAGE.id, None, PAGE.title, PAGE.kind),
}


class ExampleSources:
    """Resolve only our known fragments, exact quote and wiki page, in first-use order."""

    def __init__(self) -> None:
        self.sources: list[BlockSource] = []

    def source(self, ref: str) -> int | None:
        source = SOURCES.get(ref)
        if source is None:
            return None
        if source not in self.sources:
            self.sources.append(source)
        return self.sources.index(source)

    def timed(self, index: int) -> bool:
        source = self.sources[index]
        return isinstance(source, MaterialSource) and MATERIALS[source.material_id].start_ms is not None

    def page_region(self, index: int, material_id: str, page: int) -> bool:
        return self.sources[index] == MaterialSource(BOOK, 1) and material_id == BOOK and page == 76

    def moment(self, index: int, material_id: str, start_ms: int, end_ms: int, text: str) -> bool:
        return (self.sources[index] == SOURCES[LECTURE] and material_id == LECTURE.split(":")[1]
                and (start_ms, end_ms, text) == (1_102_000, 1_120_000, QUOTE + "."))


def citation(mid: str, seg: int, quote: str | None) -> KbCitation:
    return MATERIALS[mid].model_copy(update={"seg": seg, "quote": quote})


def item(text: str, cite: str | list[str], **fields: Any) -> dict[str, Any]:
    return {"text": text, "cite": cite, **fields}


TERMS = [
    ("D", "Трудность карточки, от 1 до 10"),
    ("S", "Стабильность, в днях"),
    ("R", "Вероятность вспомнить сейчас"),
    ("Интервал", "Время между повторениями"),
    ("Карточка", "Один вопрос и ответ"),
    ("Колода", "Набор карточек"),
    ("Попытка", "Один ответ на вопрос"),
    ("Оценка", "Насколько легко дался ответ"),
    ("История", "Последовательность ответов"),
    ("Забывание", "Ответ не удалось вспомнить"),
    ("Подсказка", "Часть ответа на обратной стороне"),
    ("Повторение", "Возвращение к знакомой карточке"),
    ("Расписание", "План следующих повторений"),
    ("Нагрузка", "Число карточек на день"),
    ("Срок", "Дата следующего повторения"),
    ("Параметры", "Числа, от которых зависят интервалы"),
    ("Подстройка", "Подбор параметров по истории ответов"),
]

# Input data for the registered block schemas. Start with the storybook wording, then
# exercise the four-level tree, the glossary fold and a unit on a key number.
STORIES: dict[str, dict[str, Any]] = {
    "compare": {
        "title": "Два алгоритма повторения", "columns": ["SM-2", "FSRS"],
        "rows": [
            {"label": "Что хранит о карточке", "cells": [
                item("Фактор лёгкости и число удачных повторов", HISTORY),
                item("Трудность, стабильность и вероятность вспомнить", FSRS),
            ]},
            {"label": "Первые интервалы", "cells": [
                item("1 и 6 дней", HISTORY), item("Из подобранных параметров", FSRS),
            ]},
            {"label": "Подстройка под человека", "cells": [
                item("Нет", HISTORY), item("По истории ответов", FSRS),
            ]},
            # A valid cell with a missing source becomes null in the actual response.
            {"label": "Нагрузка в день", "cells": [
                item("Нет данных", "m:mat-e54000:1"), item("Зависит от нужной точности", FSRS),
            ]},
        ],
    },
    "pros_cons": {
        "title": "Перейти на FSRS посреди семестра",
        "pros": [
            item("Считает интервалы по твоим ответам", FSRS), item("Можно задать нужную точность", FSRS),
            {"text": "История сохраняется", "basis": "agent"},
        ],
        "cons": [
            item("Первые дни интервалы непривычно длинные", LECTURE),
            item("На короткой истории подстройка слабая", FSRS),
        ],
    },
    "verdict": {"verdict": item(
        "Переходи сейчас, но экзаменационную колоду оставь на старых интервалах до сессии.", FSRS,
        reason="До экзамена три недели, а подстройка заметно помогает только после нескольких сотен ответов.",
    )},
    "timeline": {
        "title": "Как появились интервалы",
        "events": [
            item("Опыты на себе, слоги без смысла.", HISTORY, when="1885",
                 title="Эббингауз публикует кривую забывания"),
            item("Интервал умножается на фактор лёгкости.", HISTORY, when="1987",
                 title="SM-2 в первой версии SuperMemo"),
            item("В файле нет ни даты, ни автора.", HISTORY, when=None, title="Заметка о коробке Лейтнера"),
            item("Сотни сравнений распределённых и слитных занятий.", FSRS, when="2006",
                 title="Обзор Cepeda и коллег"),
            {"title": "FSRS входит в Anki", "when": "2023", "cite": FSRS},
        ],
    },
    "steps": {
        "title": "Как перенести колоду",
        "steps": [
            item("File → Export, вместе с расписанием.", FSRS, title="Сделай копию колоды"),
            {"title": "Включи FSRS в настройках колоды", "cite": FSRS},
            item("Нужна история хотя бы из нескольких сотен ответов.", FSRS, title="Нажми «Optimize»"),
        ],
    },
    "cause_chain": {
        "title": "Почему зубрёжка обманывает",
        "nodes": [
            item("Материал читают подряд несколько раз", LEARNING, label="Cause"),
            item("Текст узнаётся всё легче, и кажется, что он выучен", LEARNING, label="Mechanism"),
            item("Через неделю вспоминается меньше, чем после одной проверки", RECALL, label="Result"),
        ],
    },
    "definition": {
        "term": "Стабильность", "also": ["stability", "S"],
        "definition": item("Срок, за который вероятность вспомнить карточку падает со 100 до 90 процентов.",
                           FSRS),
        "example": {
            "text": "Стабильность 12 дней: если повторить на двенадцатый день, шанс вспомнить около "
                    "девяноста процентов.",
            "basis": "agent",
        },
    },
    "concept_cards": {
        "title": "Понятия из этого ответа",
        "cards": [
            item("Усилие при вспоминании замедляет занятие, но укрепляет память.",
                 f"p:{PAGE.id}", name=PAGE.title),
            item("Вспомнить полезнее, чем перечитать.", RECALL, name="Эффект проверки"),
            item("То же время, разбитое на дни, даёт больше.", LEARNING, name="Интервальный эффект"),
            item("Знакомый текст кажется выученным.", RECALL, name="Иллюзия знания"),
        ],
    },
    "hierarchy": {
        "title": "Что входит в долговременную память",
        "nodes": [item("Долговременная память", RECALL, children=[
            item("Явная", RECALL, children=[
                item("Семантическая", RECALL, note="факты и понятия"),
                item("Эпизодическая", RECALL, note="события"),
            ]),
            item("Неявная", RECALL, children=[
                item("Навыки", RECALL, children=[item("Двигательные", RECALL)]),
                item("Прайминг", RECALL),
            ]),
        ])],
    },
    "glossary": {
        "title": "Обозначения FSRS",
        "terms": [item(text, FSRS, term=term) for term, text in TERMS],
    },
    "key_numbers": {
        "title": "Обзор распределённых занятий",
        "numbers": [
            {"value": "317", "unit": "опытов", "label": "в обзоре", "cite": REVIEW},
            {"value": "839", "label": "сравнений", "cite": REVIEW},
            {"value": "184", "label": "статьи", "cite": REVIEW},
        ],
    },
    "chart": {
        "title": "Сколько вспомнили из текста", "order": "given",
        "unit": "%", "alt_label": "Перечитывание",
        "bars": [
            {"label": label, "value": value, "alt": alt, "cite": RECALL}
            for label, test, read in [("5 минут", 75, 81), ("2 дня", 68, 54), ("1 неделя", 56, 42)]
            for value, alt in [(test, False), (read, True)]
        ],
    },
    "quote": {"quote": item(QUOTE, f"{LECTURE}|{QUOTE}", who="Лектор")},
    "disagreement": {
        "title": "Какой интервал лучше",
        "sides": [
            item("Лучший интервал растёт вместе со сроком, на который нужно запомнить.", REVIEW),
            item("Растущие интервалы не лучше равных, если общее время одинаково.", LECTURE),
        ],
        "agree": item("любой перерыв лучше занятий подряд.", [REVIEW, LECTURE]),
    },
    "action_items": {
        "title": "После семинара",
        "tasks": [
            {"task": "Пересчитать таблицу интервалов", "owner_is_you": True,
             "due": "18 Dec", "cite": LECTURE},
            {"task": "Прислать разметку опыта", "owner": "Марина", "due": "20 Dec", "cite": LECTURE},
            {"task": "Выбрать тему для доклада", "cite": LECTURE},
        ],
    },
    "line_chart": {"series": [
        {**BLOCKS["line_chart"].example["series"][0], "cite": HISTORY},
    ]},
    "formula": {"symbols": [
        {**row, "cite": HISTORY} for row in BLOCKS["formula"].example["symbols"]
    ]},
    "data_table": {"cite": HISTORY},
    "page_region": {"material_id": BOOK, "cite": f"m:{BOOK}:1", "box": [0, 0, 1, 1]},
    "moment": {"material_id": LECTURE.split(":")[1], "cite": LECTURE},
    "self_check": {
        "question": "Что сильнее всего замедляет забывание?",
        "options": ["Прочитать главу ещё раз", "Закрыть книгу и вспомнить", "Выделить важное маркером"],
        "answer": 1,
        "why": "Через неделю после проверки вспомнили 56 процентов текста, после перечитывания 42.",
        "cite": RECALL,
    },
    "gaps": {},
}


def example(kind: str) -> KbAnswerBlockPart:
    spec = BLOCKS[kind]
    data = {**spec.example, **STORIES[kind]}
    spec.schema.model_validate(data)
    checker = ExampleSources()
    built = build_block(json.dumps(data, ensure_ascii=False), checker)
    part = BlockPart(
        f"blk-{kind}", "ready", built.kind, built.data, tuple(checker.sources), built.hidden,
        beside=built.beside, link=built.link,
    )
    view = answer_block_part(part, citation, lambda *_: PAGE, lambda page_id: page_id == PAGE.id)
    assert view.block and view.block.kind == kind and view.markdown
    assert bool(view.sources) == (kind != "gaps")
    assert view.hidden == (1 if kind == "compare" else 0)
    return view


if __name__ == "__main__":
    assert STORIES.keys() == BLOCKS.keys()
    examples = {kind: example(kind).model_dump(mode="json") for kind in BLOCKS}
    Path(__file__).with_suffix(".json").write_text(
        json.dumps(examples, ensure_ascii=False, indent=2) + "\n", encoding="utf-8",
    )
