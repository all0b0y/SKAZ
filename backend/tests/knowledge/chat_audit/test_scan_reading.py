"""Приёмка A6.0: сбой распознавания не пустая страница, поиск по скану не ждёт весь файл."""

# ruff: noqa: F811
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest

from skaz.knowledge.sources import document_card
from tests.knowledge.test_bb_chat_files import _add
from tests.knowledge.test_bb_chat_mcp import client  # noqa: F401
from tests.knowledge.test_source_visual import make_png

from .test_files_more import data, opened, pdf


@pytest.fixture
def engine(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """``answers`` — чем движок ответит по порядку: None — сбой, "" — на странице нет слов."""
    state: dict[str, Any] = {"calls": 0, "answers": [], "always": None}

    def recognize(_data: bytes) -> str | None:
        state["calls"] += 1
        if state["answers"]:
            return state["answers"].pop(0)
        return state["always"] or f"words {state['calls']}"

    monkeypatch.setattr(document_card, "recognize_image", recognize)
    return state


async def test_a_failed_recognition_is_tried_again(
    client: Any, tmp_path: Path, engine: dict[str, Any]
) -> None:
    file = await _add(client, tmp_path / "act.pdf", pdf(None, None, None))
    _, _, read = await opened(client, [file["id"]])
    engine["answers"] = ["first page", None, ""]
    first = data(await read(file_id=file["id"], page=1))
    assert "first page" in first["text"]
    note = first["note"]
    assert re.search(r"(?i)no readable text[^.]*\b3\b", note) and not re.search(
        r"(?i)no readable text[^.]*\b2\b", note
    ), "сбой назван пустой страницей"
    assert re.search(r"\b2\b", note), "не сказано, какая страница не распознана"
    engine["always"] = "The second page came through."
    again = data(await read(file_id=file["id"], page=1))
    assert "The second page came through." in again["text"]
    assert engine["calls"] == 4, "прочитанные и пустые страницы распознаны заново"


async def test_a_failed_picture_is_not_called_empty(
    client: Any, tmp_path: Path, engine: dict[str, Any]
) -> None:
    file = await _add(client, tmp_path / "board.png", make_png())
    _, _, read = await opened(client, [file["id"]])
    engine["answers"] = [None, "Formula on the board"]
    failed, message = await read(file_id=file["id"])
    assert failed and "no readable text" not in message.lower(), message
    assert "Formula on the board" in data(await read(file_id=file["id"]))["text"]


async def test_one_search_recognizes_a_bounded_number_of_pages(client: Any, tmp_path: Path,
                                                               engine: dict[str, Any]) -> None:
    file = await _add(
        client, tmp_path / "book.pdf", pdf(*[None] * 34, "The needle is typed on the last page.")
    )
    _, _, read = await opened(client, [file["id"]])
    engine["always"] = "a needle in the scan"
    out = data(await read(file_id=file["id"], find="needle"))
    assert engine["calls"] <= 10, "один вызов распознаёт всю книгу: до полутора минут на каждые 10 страниц"
    assert any("typed on the last page" in item["text"] for item in out["matches"]), (
        "готовый текст ищется сразу весь"
    )
    assert out["next_page"] == 11 and "11" in out["note"], "не сказано, с какой страницы скан не просмотрен"
    # Дальше поиск идёт страницами и доходит до конца, не теряя и не повторяя сканы.
    places = [item["place"] for item in out["matches"]]
    page = out["next_page"]
    for _ in range(6):
        if page is None:
            break
        before = engine["calls"]
        part = data(await read(file_id=file["id"], find="needle", page=page))
        assert engine["calls"] - before <= 10
        places += [item["place"] for item in part["matches"]]
        assert part["next_page"] is None or part["next_page"] > page
        page = part["next_page"]
    assert page is None
    found = [int(place.removeprefix("Page ")) for place in places]
    assert set(found) == set(range(1, 36)), "часть страниц не просмотрена"
    assert len([number for number in found if number <= 34]) == 34, "скан найден дважды"


async def test_paging_through_matches_does_not_shift(
    client: Any, tmp_path: Path, engine: dict[str, Any]
) -> None:
    """Скан между двумя готовыми страницами распознаётся позже и не сдвигает продолжение."""
    typed = [f"needle {number} " + "x" * 60 for number in range(100, 140)]
    pages: list[str | None] = []
    for words in typed:
        pages += [None, words]
    file = await _add(client, tmp_path / "mixed.pdf", pdf(*pages))
    _, _, read = await opened(client, [file["id"]])
    engine["always"] = "nothing of interest here " * 20
    seen: list[str] = []
    out = data(await read(file_id=file["id"], find="needle"))
    total = out["total"]
    for _ in range(20):
        seen += re.findall(r"needle (\d+)", " ".join(item["text"] for item in out["matches"]))
        if out["next_offset"] is None:
            break
        out = data(await read(file_id=file["id"], find="needle", offset=out["next_offset"]))
        assert out["total"] == total == 40
    assert seen == [str(number) for number in range(100, 140)]


async def test_a_search_in_a_read_scan_covers_all_of_it(
    client: Any, tmp_path: Path, engine: dict[str, Any]
) -> None:
    file = await _add(client, tmp_path / "read.pdf", pdf(*[None] * 25))
    _, _, read = await opened(client, [file["id"]])
    engine["always"] = "a needle in the scan"
    page: int | None = 1
    while page is not None:
        page = data(await read(file_id=file["id"], page=page))["next_page"]
    assert engine["calls"] == 25
    out = data(await read(file_id=file["id"], find="needle"))
    assert out["total"] == 25 and out.get("next_page") is None and engine["calls"] == 25
