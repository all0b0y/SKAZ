"""A question asks about the subject. Where the answer comes from is on its citation, never in its words."""
from __future__ import annotations

import pytest

from skaz.knowledge.answer_blocks.self_check import SelfCheckIn
from skaz.knowledge.study.wording import points_to_source, reword


@pytest.mark.parametrize(("given", "expected"), [
    ("Согласно лекции, что такое энтропия?", "Что такое энтропия?"),
    ("Согласно материалам лекции, почему растёт давление?", "Почему растёт давление?"),
    ("Согласно тексту, какие органоиды содержат ДНК?", "Какие органоиды содержат ДНК?"),
    ("Опираясь на лекцию, объясните, почему лёд плавает.", "Объясните, почему лёд плавает."),
    ("Используя материал лекции, сравните митоз и мейоз.", "Сравните митоз и мейоз."),
    ("Используя приведённый фрагмент объясните роль АТФ.", "Объясните роль АТФ."),
    ("По словам лектора, чем опасен резонанс?", "Чем опасен резонанс?"),
    ("По данным источника, когда основан Рим?", "Когда основан Рим?"),
    ("Как было сказано на лекции, что удерживает планеты на орбитах?", "Что удерживает планеты на орбитах?"),
    ("Что такое энтропия согласно лекции?", "Что такое энтропия?"),
    ("Чему равна, согласно источнику, скорость света?", "Чему равна скорость света?"),
    ("According to the lecture, what is entropy?", "What is entropy?"),
    ("Based on the provided text, why does ice float?", "Why does ice float?"),
    ("Using the source material, compare mitosis and meiosis.", "Compare mitosis and meiosis."),
    ("As mentioned in the lecture, what keeps planets in orbit?", "What keeps planets in orbit?"),
    ("What is entropy, according to the speaker?", "What is entropy?"),
    ("What is entropy according to the passage?", "What is entropy?"),
])
def test_a_reference_to_the_source_is_taken_out(given: str, expected: str) -> None:
    assert points_to_source(given)
    assert reword(given) == expected
    assert not points_to_source(expected)


@pytest.mark.parametrize("given", [
    "Какие примеры приведены в лекции?",
    "Что лектор говорит о втором законе?",
    "В лекции говорилось, что энтропия растёт. Почему?",
    "О каких свойствах воды упоминается в тексте?",
    "Какое определение даёт автор лекции?",
    "Что показано на слайде 5?",
    "What examples does the lecture give?",
    "Which causes are mentioned in the text?",
    "What does the speaker say about entropy?",
    "Which term is defined in this passage?",
    "What is shown on the slide?",
])
def test_a_question_about_the_source_itself_is_refused(given: str) -> None:
    assert points_to_source(given)
    assert reword(given) is None


@pytest.mark.parametrize("given", [
    "Что такое энтропия?",
    "Что происходит с током в источнике напряжения при коротком замыкании?",
    "Какова плотность тока в материале с высокой проводимостью?",
    "Какие права закреплены согласно статье 5 Конституции?",
    "Чем закончились переговоры согласно тексту договора?",
    "Чему равно ускорение согласно второму закону Ньютона?",
    "Чем лекция отличается от семинара?",
    "Какие методы Хайдеггер применяет в лекции «Что такое метафизика»?",
    "Какая последовательность повторяется во фрагменте ДНК?",
    "Используя формулу Шеннона, найдите энтропию монеты.",
    "Почему автор «Слова о полку Игореве» неизвестен?",
    "Какой документ завершил Тридцатилетнюю войну?",
    "На основе каких наблюдений Хаббл сделал вывод о расширении?",
    "What is the internal resistance of the source?",
    "How does current behave in the source of a transistor?",
    "According to Newton's second law, what is the acceleration?",
    "Which rights follow from the text of the treaty?",
    "What material is used in the core?",
    "Which document ended the Thirty Years' War?",
    "How does a loudspeaker turn current into sound?",
    "Энтропия",
    "pH ниже 7 означает ____ среду.",
])
def test_questions_on_the_subject_are_left_alone(given: str) -> None:
    assert not points_to_source(given)
    assert reword(given) == given


def test_a_reference_with_nothing_else_to_ask_is_refused() -> None:
    assert reword("Согласно лекции?") is None


def test_an_introduction_is_removed_from_a_check_inside_an_answer() -> None:
    block = SelfCheckIn.model_validate({
        "type": "self_check", "question": "Согласно лекции, что такое энтропия?",
        "options": ["Мера беспорядка", "Мера массы"], "answer": 0, "why": "Она растёт.",
    })
    assert block.question == "Что такое энтропия?"
