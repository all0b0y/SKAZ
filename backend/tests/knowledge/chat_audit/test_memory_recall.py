# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Замер подстановки памяти на выдуманных 72 чатах и 40 вопросах (без модели)."""
from __future__ import annotations

from skaz.knowledge.chats.history import record_question
from skaz.knowledge.memory.recall import memory_block


def test_the_more_is_known_about_something_the_less_is_recalled(ready) -> None:
    """Одно и то же имя в четырёх чатах — вопрос о нём не получает ничего."""
    kb = ready
    library = kb.view().library_id or ""
    got = []
    with kb.db.write() as c:
        for n, about in enumerate(("Плюшка не ест корм", "Плюшка чихает", "Переноска для Плюшки",
                                   "Прививка Плюшке", "Когтеточка для Плюшки", "Плюшка поправилась"), 1):
            chat = f"p{n}"
            c.execute("INSERT INTO chat_threads(id,title,engine,created_at,updated_at) VALUES (?,?,'codex','x','x')",
                      (chat, about))
            record_question(c, chat, chat, f"2026-10-0{n}T10:00:00Z", about)
            ex = c.execute("SELECT id FROM chat_exchanges WHERE chat_id=?", (chat,)).fetchone()[0]
            c.execute("INSERT INTO memory_episodes(chat_id,exchange_id,happened_at,about,outcome,manner,words)"
                      " VALUES (?,?,?,?,'','','')", (chat, ex, f"2026-10-0{n}T10:00:00Z", about))
            block = memory_block(c, library, "2026-12-27", "а что там с Плюшкой?", whole=False, chat_id="now")
            got.append(block.count("[chat_id"))
    assert all(got)
