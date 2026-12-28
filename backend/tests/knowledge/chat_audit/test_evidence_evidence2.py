# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
from __future__ import annotations

from skaz.knowledge.chats.model import TextPart, WebCitePart
from skaz.knowledge.chats.selection import _text_sources

from .test_evidence_evidence import MAIN, answer, client, fields, material, post  # noqa: F401


def test_selection_across_web_citation() -> None:
    part = WebCitePart("wp-aaaaaaaaaaaa", "Python docs — asyncio", "https://docs.python.org/3/x", "text",
                       "2026-01-01T00:00:00Z")
    message = answer(TextPart("Задачи отменяются через cancel "), part, TextPart(" и ждут завершения."))
    # web-ссылка на экране — <a> с названием, выделение берёт его вместе с текстом
    _text_sources(message, f"отменяются через cancel {part.title} и ждут завершения.")
