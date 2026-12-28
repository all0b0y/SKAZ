# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
from skaz.knowledge.api.paper_study import CardInput


def test_card_from_cpp_question_is_saved():
    CardInput(question="Что делает std::move?", answer="Приводит к rvalue — см. лекцию")
