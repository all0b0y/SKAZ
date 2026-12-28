"""The reader can display only a fully verified diagram of this page."""
import pytest

from skaz.knowledge.sources.diagram_labels import DiagramLabelError, validate_diagram

PAGE = "Проверка\nданных. РЕШЕНИЕ: принять или вернуть. В конце — отчёт."
FLOW = 'flowchart TD\nN1["Проверка данных"]\nN2{"Решение"}\nN3["Отчёт"]\nN1 --> N2\nN2 --> N3'


def test_labels_use_words_on_one_page_and_preserve_the_diagram() -> None:
    assert validate_diagram(FLOW, PAGE) == (FLOW, 3)
    assert validate_diagram(FLOW, PAGE.replace("ё", "е\u0308")) == (FLOW, 3)
    code = FLOW.replace("TD", "LR")
    wrapped = "```mermaid\n    " + code.replace("\n", "\n    ") + "\n```"
    assert validate_diagram(wrapped, PAGE) == (code, 3)


@pytest.mark.parametrize("label", ["Провер", "ение", "решение принято", "Статистика", "дaнных"])
def test_no_substrings_or_labels_from_other_pages(label: str) -> None:
    with pytest.raises(DiagramLabelError, match="page") as error:
        validate_diagram(FLOW + f'\nN4["{label}"]\nN3 --> N4', PAGE)
    assert label not in str(error.value)


@pytest.mark.parametrize("extra", [
    "N3 --> N4", 'N1["Отчёт"]', 'N4["Отчёт"]', 'N4[""]\nN1 --> N4',
    'N4["<b>Отчёт</b>"]\nN1 --> N4', "N3 -->|Secret| N1", "click N1 callback",
    "style N2 color:red", "%%{init: {}}%%", "N1 --> N2; N1 --> N3",
    'N4["Отчёт\u202e"]\nN1 --> N4', 'N4["`Отчёт`"]\nN2 --> N4',
])
def test_unchecked_nodes_and_directives_cannot_be_hidden_in_a_result(extra: str) -> None:
    with pytest.raises(DiagramLabelError):
        validate_diagram(FLOW + "\n" + extra, PAGE + " " + extra)


@pytest.mark.parametrize("raw", [
    "", "flowchart LR", "graph TB\nA --> B", 'flowchart TD\nN1["Отчёт"]',
    "Here is the diagram\n" + FLOW, FLOW + "\n" + "N2 --> N3\n" * 100,
    FLOW + "\n" + " ".join(["A"] * 10000),
])
def test_rejects_empty_partial_or_over_budget_output(raw: str) -> None:
    with pytest.raises(DiagramLabelError):
        validate_diagram(raw, PAGE)
