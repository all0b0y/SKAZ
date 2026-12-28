# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
from skaz.knowledge.chats.export import plain_markdown


def test_text_export_keeps_numbering():
    out = plain_markdown("Шаги:\n\n1. Открыть\n2. Сохранить\n3. Закрыть")
    assert "2." in out
