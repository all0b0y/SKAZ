"""Приёмка A5.12: «Отменить» под удалением страницы из чата возвращает её целиком."""
# ruff: noqa: F811
from __future__ import annotations

from typing import Any

from skaz.knowledge.markdown.page import Block, Cite, PageDocument, PageMeta
from skaz.knowledge.wiki.history import history
from skaz.knowledge.wiki.pages_io import page_path
from tests.knowledge.chat_support import seed_library
from tests.knowledge.test_bb_chat_mcp import MAIN, client  # noqa: F401

from .test_actions_wiki import Chat, chat, make, run


async def undo(c: Chat, record: str) -> int:
    return (await c.http.post(f"{c.product}/{record}/undo", headers=MAIN)).status_code


async def delete(c: Chat, page: str) -> str:
    done, record = await run(c, "skaz_wiki_delete_page", {"page_id": page})
    assert done["status"] == "applied", done
    return record


def left_behind(kb: Any) -> dict[str, int]:
    with kb.db.read() as connection:
        return {name: connection.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0]
                for name in ("wiki_deleted", "wiki_suppressed")}


def words(kb: Any) -> str:
    return "\n".join(path.read_text(encoding="utf-8") for path in (kb.require().root / "Wiki").rglob("*.md"))


async def test_undo_returns_the_history(client: Any, kb_app: Any) -> None:
    kb, c = kb_app.state.runtime.kb, await chat(client)
    page = await make(c, "Маяк", "Первое утверждение.")
    await run(
        c, "skaz_wiki_edit_page", {"page_id": page, "changes": [{"op": "add", "text": "Второе утверждение."}]}
    )
    before, text = history(kb, page), page_path(kb, page)[1].read_bytes()
    assert len(before) == 2
    record = await delete(c, page)
    assert await undo(c, record) == 204
    assert [row["version"] for row in history(kb, page)] == [row["version"] for row in before]
    assert page_path(kb, page)[1].read_bytes() == text
    assert (await c.row(record))["status"] == "undone"


async def test_a_returned_page_is_no_longer_among_the_deleted(client: Any, kb_app: Any) -> None:
    runtime = kb_app.state.runtime
    page, c = seed_library(runtime.kb).concept, await chat(client)
    record = await delete(c, page)
    kept = left_behind(runtime.kb)
    assert kept["wiki_deleted"] == 1 and kept["wiki_suppressed"]
    assert await undo(c, record) == 204
    assert not runtime.kb_wiki.deleted_pages(), "страница есть, а окно предлагает вернуть её ещё раз"
    assert left_behind(runtime.kb) == {"wiki_deleted": 0, "wiki_suppressed": 0}, (
        "понятие запрещено собирать заново"
    )


async def test_links_of_other_pages_come_back(client: Any, kb_app: Any) -> None:
    kb, c = kb_app.state.runtime.kb, await chat(client)
    page = await make(c, "Маяк", "Стоит у моста.")
    other = await make(c, "Мост", "Рядом стоит [[Маяк]].")
    text = page_path(kb, other)[1].read_bytes()
    record = await delete(c, page)
    assert "[[Маяк" not in page_path(kb, other)[1].read_text(encoding="utf-8")
    assert await undo(c, record) == 204
    assert page_path(kb, other)[1].read_bytes() == text


async def test_a_page_already_returned_in_the_wiki_is_left_alone(client: Any, kb_app: Any) -> None:
    runtime = kb_app.state.runtime
    c = await chat(client)
    page = await make(c, "Маяк", "Стоит у моста.")
    record = await delete(c, page)
    [deleted] = runtime.kb_wiki.deleted_pages()
    runtime.kb_wiki.bring_back(deleted.undo_id)
    text = page_path(runtime.kb, page)[1].read_bytes()
    assert await undo(c, record) == 409
    assert page_path(runtime.kb, page)[1].read_bytes() == text and len(runtime.kb.pages()) == 1


async def test_a_deletion_without_a_kept_copy_is_undone_as_before(client: Any, kb_app: Any) -> None:
    """Копия живёт 30 дней, а у прежних удалений её нет вовсе."""
    kb, c = kb_app.state.runtime.kb, await chat(client)
    page = await make(c, "Маяк", "Стоит у моста.")
    text = page_path(kb, page)[1].read_bytes()
    record = await delete(c, page)
    with kb.db.write() as connection:
        connection.execute("UPDATE wiki_deleted SET deleted_at=1")
    assert await undo(c, record) == 204
    assert page_path(kb, page)[1].read_bytes() == text
    assert left_behind(kb) == {"wiki_deleted": 0, "wiki_suppressed": 0}


async def test_words_of_a_removed_source_do_not_return(client: Any, kb_app: Any) -> None:
    kb = kb_app.state.runtime.kb
    library, c = seed_library(kb), await chat(client)
    kb.create_page(PageDocument(
        meta=PageMeta(skaz_id="pg-two", kind="concept", title="Два источника", language="ru",
                      sources=(library.lecture, library.textbook)),
        parts=[Block.create("c-1", "from_source", "Беспорядок измерим.",
                            cites=(Cite(library.lecture, 1, "мера беспорядка системы"),)),
               Block.create("c-2", "explanation", "Общие слова без источника.")]))
    record = await delete(c, "pg-two")
    kb_app.state.runtime.kb_wiki.delete_material(library.lecture)
    code = await undo(c, record)
    assert code in (204, 409), code
    assert "Беспорядок измерим." not in words(kb)
    if code == 204:
        assert "Общие слова без источника." in words(kb)
