"""Found live on 28 December 2026: the agent summed 905 rows of a 900-row table and called the result exact.

It had read overlapping pages, pages ended inside a row, and nothing said how many rows there are.
"""
from __future__ import annotations

from pathlib import Path

import pytest

from skaz.knowledge.chats.files import ChatFiles
from skaz.knowledge.mcp.bb_files import ReadFileArgs, file_sections, read_part

ROWS = [f"{n:02}.11.2026;Казань;Кофе;{n * 7 % 9000},{n % 100:02}" for n in range(900)]


@pytest.mark.parametrize("ending", ["\n", "\r\n"])
def test_pages_of_a_table_hold_whole_rows_and_say_how_many_there_are(tmp_path: Path, ending: str) -> None:
    store = ChatFiles(tmp_path)
    file = store.add_bytes((ending.join(["дата;город;товар;сумма", *ROWS]) + ending).encode(), "sales.csv")
    rows: list[str] = []
    offset: int | None = 0
    pages = 0
    while offset is not None:
        part = read_part(store, file, ReadFileArgs(file_id=file.id, offset=offset))
        mine = part["text"].splitlines()
        first, last = part["rows"]["from"], part["rows"]["to"]
        assert first == len(rows) + 1 and last == len(rows) + len(mine)
        assert part["rows"]["total"] == 901
        rows += mine
        offset, pages = part["next_offset"], pages + 1
    assert pages > 1 and rows == ["дата;город;товар;сумма", *ROWS]


def test_a_guessed_offset_inside_a_row_is_noted_with_the_right_way(tmp_path: Path) -> None:
    store = ChatFiles(tmp_path)
    text = "\n".join(["дата;город;товар;сумма", *ROWS])
    file = store.add_bytes(text.encode(), "sales.csv")
    row = text.index(ROWS[400])
    assert read_part(store, file, ReadFileArgs(file_id=file.id, offset=row))["rows"]["from"] == 402
    guessed = read_part(store, file, ReadFileArgs(file_id=file.id, offset=row + 5))
    assert "inside a row" in guessed["note"] and "next_offset" in guessed["note"]
    assert guessed["rows"]["from"] == 402
    assert "note" not in read_part(store, file, ReadFileArgs(file_id=file.id))


def test_the_excerpt_in_the_message_ends_with_a_whole_row(tmp_path: Path) -> None:
    store = ChatFiles(tmp_path)
    text = "\n".join(["дата;город;товар;сумма", *ROWS * 4])
    file = store.add_bytes(text.encode(), "sales.csv")
    (section,), _room = file_sections(store, [file], 400_000)
    offset = int(section.rsplit("offset ", 1)[1].rstrip("]"))
    assert 50_000 < offset <= 60_000 and text[offset - 1] == "\n"
    assert "note" not in read_part(store, file, ReadFileArgs(file_id=file.id, offset=offset))


def test_a_row_longer_than_a_page_and_plain_text_still_read_to_the_end(tmp_path: Path) -> None:
    store = ChatFiles(tmp_path)
    wide = "имя;текст\nодин;" + "ж" * 40_000 + "\nдва;конец"
    for name, text in (("wide.csv", wide), ("notes.txt", "слово " * 8000)):
        file = store.add_bytes(text.encode(), name)
        got, offset = "", 0
        while offset is not None:
            part = read_part(store, file, ReadFileArgs(file_id=file.id, offset=offset))
            got, offset = got + part["text"], part["next_offset"]
        assert got.strip() == text.strip()
