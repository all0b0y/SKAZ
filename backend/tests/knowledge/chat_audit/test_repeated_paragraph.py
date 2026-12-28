"""Поправка к A2: отказ из-за повтора называет абзац, чтобы агент убрал именно его."""
from __future__ import annotations

import asyncio
import json
from typing import Any

from tests.knowledge.chat_audit.test_actions_wiki import chat, doc, make
from tests.knowledge.test_bb_chat_mcp import client  # noqa: F401


async def test_the_refusal_names_the_repeated_paragraph(client: Any, kb_app: Any) -> None:  # noqa: F811
    c = await chat(client)
    page = await make(c, "Repeat", "Энтропия измеряет беспорядок системы.")
    before = [block.body for block in doc(kb_app.state.runtime, page).blocks()]
    reply = await asyncio.wait_for(c.start("skaz_wiki_edit_page", {"page_id": page, "changes": [
        {"op": "add", "text": "Совсем новый абзац."},
        {"op": "add", "text": "Энтропия измеряет беспорядок системы."},
    ]}), 5)
    said = json.dumps(reply.json(), ensure_ascii=False)
    assert "Энтропия измеряет беспорядок" in said, said
    assert "Совсем новый абзац" not in said
    assert [block.body for block in doc(kb_app.state.runtime, page).blocks()] == before
