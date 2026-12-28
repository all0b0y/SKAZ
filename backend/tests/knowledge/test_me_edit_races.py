"""Public ChatService edits with real SQLite, vault and the local test engine."""
from __future__ import annotations

import sqlite3
from typing import Any

import pytest

from skaz.knowledge.chats.model import MessageInput
from skaz.knowledge.errors import KnowledgeError
from skaz.knowledge.me import MeNotFound
from skaz.knowledge.me.prompt import EDIT_TOOL
from tests.knowledge.chat_support import finished
from tests.knowledge.test_chats_api import Env
from tests.knowledge.test_me_graph_api import graph_env as graph_env
from tests.knowledge.test_n6_me_chat import agent


async def _declared(env: Env) -> tuple[str, str, str]:
    chat = (await env.chat())["id"]
    text = "Always explain each unit."
    engine = agent(env)
    engine.calls = [(EDIT_TOOL, {"text": text, "kind": "instruction"})]
    reply = await env.answered(chat, text)
    assert not engine.outcomes[-1].is_error
    message = env.chats.repo.message(chat, reply["id"])
    assert message and message.reply_to
    return chat, message.reply_to, reply["id"]


async def test_failed_rewrite_preserves_receipt_and_history(graph_env: Env) -> None:
    chat, source, answer = await _declared(graph_env)
    graph = graph_env.runtime.kb_me_graph
    repo = graph_env.chats.repo
    before = graph.open()
    with repo.db.write() as db:
        db.execute("""CREATE TRIGGER block_rewrite BEFORE UPDATE OF input ON chat_messages
                      BEGIN SELECT RAISE(ABORT, 'interrupted rewrite'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="interrupted rewrite"):
        await graph_env.chats.edit(chat, source, MessageInput("Rewrite the question"))
    assert graph.retry() == before
    original = repo.message(chat, source)
    assert original is not None and original.me_source == source
    assert repo.message(chat, answer) is not None
    with repo.db.write() as db:
        db.execute("DROP TRIGGER block_rewrite")
    await graph_env.chats.edit(chat, source, MessageInput("A different question"))
    await finished(graph_env.chats)
    assert not graph.retry().entries
    with pytest.raises(MeNotFound):
        graph.remember(text="Late", area="chat", chat_id=chat, source_id=source,
                       answer_id=answer, epoch=graph.current_epoch())


async def test_competing_edit_cannot_replace_a_newer_source(
    graph_env: Env, monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat, source, answer = await _declared(graph_env)
    repo = graph_env.chats.repo
    rewrite = repo.rewrite_from

    def competing(*args: Any, **kwargs: Any) -> Any:
        with repo.db.write() as db:
            db.execute("UPDATE chat_messages SET source_version = ? WHERE id = ?", ("newer", source))
        return rewrite(*args, **kwargs)

    monkeypatch.setattr(repo, "rewrite_from", competing)
    with pytest.raises(KnowledgeError) as caught:
        await graph_env.chats.edit(chat, source, MessageInput("An obsolete edit"))
    assert caught.value.status_code == 409
    current = repo.message(chat, source)
    assert current is not None and current.me_source == "newer"
    assert repo.message(chat, answer) is not None


async def test_replayed_tool_yields_one_visible_change(graph_env: Env) -> None:
    chat = (await graph_env.chat())["id"]
    text = "Always give a short explanation."
    engine = agent(graph_env)
    engine.calls = [(EDIT_TOOL, {"text": text, "kind": "instruction"})] * 2
    reply = await graph_env.answered(chat, text)
    assert len(engine.outcomes) == 2
    assert all(not result.is_error for result in engine.outcomes)
    assert len([p for p in reply["parts"] if p["type"] == "memory"]) == 1
    assert len(graph_env.runtime.kb_me_graph.open().edits) == 1
