"""Extra checks for pre-upgrade data and queued BB context."""
from __future__ import annotations

import sqlite3
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from skaz.db import Database
from skaz.knowledge.account_store import AccountStore
from skaz.knowledge.chats.history import record_answer, record_question
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.bb_bindings import BbChatBindings
from skaz.knowledge.mcp.bb_models import AllSources, BbBind, BbSavedInput
from skaz.knowledge.mcp.bb_sources import source_revision
from skaz.knowledge.memory.reading import social_exchange
from skaz.knowledge.permissions.search_rules import ChatRules
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.store.database import KnowledgeDatabase
from skaz.knowledge.store.schema import MODULES, bb_chat_bindings, chat_context
from skaz.secrets import FileSecretStore
from tests.knowledge.test_bb_chat_mcp import _binding, _control, _tuple, client  # noqa: F401
from tests.knowledge.test_chat_history import _ask, _open, _rows


def test_upgrade_and_rollback(tmp_path: Path) -> None:
    path = tmp_path / "before.sqlite"
    previous = SimpleNamespace(
        NAME=bb_chat_bindings.NAME, VERSION=8,
        SQL=bb_chat_bindings.SQL.replace("    open_stamps TEXT,\n", "").replace(
            "    release_bytes INTEGER,\n", ""),
    )
    modules = [previous if m is bb_chat_bindings else m for m in MODULES if m is not chat_context]
    db = KnowledgeDatabase(path, modules=modules)
    try:
        with db.write() as conn:
            conn.execute("INSERT INTO folders VALUES('books','Books','books',0,'2025')")
            conn.execute("INSERT INTO materials(id,folder_id,kind,status,title,rel_dir,"
                         "source_file,created_at)"
                         " VALUES('entry','books','text','ready','Entry','entry','original','2025')")
            conn.execute("INSERT INTO fragments(material_id,seg,ordinal,text) VALUES('entry',1,0,'coal')")
            conn.execute("INSERT INTO pages(id,kind,title,rel_path,language,file_sha256,indexed_at)"
                         " VALUES('memo','concept','Memo','memo','en','old','2025')")
            conn.execute("INSERT INTO chat_threads(id,title,engine,created_at,updated_at)"
                         " VALUES('first','First','codex','2025','2025')")
            conn.execute("INSERT INTO bb_chat_bindings VALUES"
                         "('first','t','p','h','codex','l','{}','abc',NULL)")
            conn.execute("INSERT INTO bb_chat_turn_inputs(chat_id,request_id,user_input,open_context,"
                         "profile_hash,scope_revision,composed_at) VALUES"
                         "('first','q','{}','{}','a','b','2025')")
    finally:
        db.close()
    db = KnowledgeDatabase(path)
    try:
        versions = db.schema_versions()
        assert versions[bb_chat_bindings.NAME] == bb_chat_bindings.VERSION
        with db.read() as conn:
            row = conn.execute("SELECT * FROM bb_chat_turn_inputs WHERE request_id='q'").fetchone()
            assert row["open_stamps"] is None and row["release_bytes"] is None
            before = conn.execute("SELECT version FROM chat_materials_versions").fetchone()[0]
            page = conn.execute("SELECT version FROM chat_pages_versions").fetchone()[0]
        with pytest.raises(RuntimeError, match="rollback"), db.transaction() as conn:
            conn.execute("UPDATE fragments SET text='sand'")
            assert before != conn.execute("SELECT version FROM chat_materials_versions").fetchone()[0]
            raise RuntimeError("rollback")
        with db.write() as conn:
            assert before == conn.execute("SELECT version FROM chat_materials_versions").fetchone()[0]
            for change in ("ordinal=2", "speaker='person'", "page=3", "start_ms=8", "text='lime'"):
                conn.execute(f"UPDATE fragments SET {change}")
                after = conn.execute("SELECT version FROM chat_materials_versions").fetchone()[0]
                assert before != after
                before = after
            conn.execute("UPDATE folders SET name='Archive'")
            assert before != conn.execute("SELECT version FROM chat_materials_versions").fetchone()[0]
            conn.execute("UPDATE pages SET title='Plan'")
            assert page != conn.execute("SELECT version FROM chat_pages_versions").fetchone()[0]
    finally:
        db.close()


def test_revision_with_distinct_material_names(ready: KnowledgeService) -> None:
    bindings = BbChatBindings(ready)
    request = BbBind(chat_id="main", thread_id="native", project_id="local", host_id="mac",
                     provider_id="codex", scope=AllSources(kind="all"))
    bindings.bind(request)
    old = {bindings.read("main").scope_revision}
    for i, rule in enumerate((ChatRules(mode="materials"), ChatRules(mode="materials", excluded=("hidden",)),
                              ChatRules(mode="wiki"), ChatRules(sources_only=True, sources=("books",)))):
        bindings.rules.set_chat("main", rule)
        before = bindings.read("main").scope_revision
        assert before not in old
        old.add(before)
        ready.create_material("fld-inbox", f"Paper {i}", "text", [FragmentInput("Sample.")])
        assert bindings.read("main").scope_revision == before


async def test_queued_material_refresh_and_removal(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    kb = kb_app.state.runtime.kb
    key = kb.create_material("fld-inbox", "Plan", "text", [FragmentInput("Line A.")]).manifest.id
    chat = _tuple()
    await _binding(client, chat, {"kind": "all"})
    base = {**chat, "defer_profile": True,
            "input": {"text": "Summarize.", "context": {"open_material_id": key}}}
    for name in ("edited", "deleted"):
        packet = await _control(client, "compose", {**base, "request_id": name})
        again = await _control(client, "compose", {**base, "request_id": name})
        assert packet.json()["text"] == again.json()["text"]
        assert "Line A." in packet.json()["text"]
    with kb.db.write() as conn:
        conn.execute("UPDATE fragments SET text='Line B.' WHERE material_id=?", (key,))
    release = {**chat, "release_profile": True}
    reply = await _control(client, "check-dispatch", {**release, "request_id": "edited"})
    assert "Line B." in reply.json()["text"] and "replaces" in reply.json()["text"]
    with kb.db.write() as conn:
        conn.execute("DELETE FROM materials WHERE id=?", (key,))
    gone = await _control(client, "check-dispatch", {**release, "request_id": "deleted"})
    assert key in gone.json()["text"] and "Line B." not in gone.json()["text"]


async def test_tight_window_includes_the_release(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    kb = kb_app.state.runtime.kb
    key = kb.create_material("fld-inbox", "Record", "text", [FragmentInput("À propos. " * 500)]).manifest.id
    chat = _tuple()
    await _binding(client, chat, {"kind": "all"})
    question = "Что изменилось?"
    receipt = {**chat, "request_id": "small"}
    limit = 448
    message = await _control(client, "compose", {
        **receipt, "defer_profile": True, "available_tokens": limit,
        "input": {"text": question, "context": {"open_material_id": key}},
    })
    with kb.db.write() as conn:
        conn.execute("DELETE FROM materials WHERE id=?", (key,))
    release = await _control(client, "check-dispatch", {**receipt, "release_profile": True})
    early, late = message.json()["text"], release.json()["text"]
    assert key in early and key in late and "unavailable" in late
    assert len("\n\n".join((question, early, late)).encode()) <= limit


async def test_resending_a_held_question_after_history_loss(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    kb = kb_app.state.runtime.kb
    old, _ = await _open(client, "origin")
    chat, grant = await _open(client, "destination")
    fact = "I've named the bicycle Mira."
    with kb.db.write() as conn:
        when = "2025-03-02T08:10:00Z"
        record_question(conn, old["chat_id"], "old", when, fact)
        record_answer(conn, old["chat_id"], "old", "OK.")
        exchange = conn.execute("SELECT id FROM chat_exchanges WHERE chat_id=?", (old["chat_id"],)).fetchone()
        cursor = conn.execute("INSERT INTO memory_facts(kind, text, since) VALUES('fact',?,?)", (fact, when))
        conn.execute("INSERT INTO memory_sources(fact_id, exchange_id, chat_id, said_at) VALUES(?,?,?,?)",
                     (cursor.lastrowid, exchange[0], old["chat_id"], when))
    await _ask(client, chat, grant, "start", "Hello", "Welcome")
    message = {**chat, "input": {"text": "My bicycle?"}, "request_id": "held"}
    assert fact not in (await _control(client, "compose", message)).json()["text"]
    repeated = await _control(client, "compose", {**message, "context_reset": True})
    assert repeated.json()["text"].count(fact) == 1
    assert (await _control(client, "compose", message)).json()["text"] == repeated.json()["text"]
    await _ask(client, chat, grant, "held", "My bicycle?", None)
    assert await _rows(client, chat, grant, "SELECT chat_id FROM facts") == [{"chat_id": old["chat_id"]}]
    kb_app.state.runtime.kb_memory.switch(False)
    assert not await _rows(client, chat, grant, "SELECT chat_id FROM facts")


def test_only_a_complete_courtesy_exchange_is_free() -> None:
    assert social_exchange("Огромное спасибо вам!", "Рад помочь.")
    assert social_exchange("Please continue!", "Sure.")
    assert not social_exchange("Go", "Yes.")
    assert not social_exchange("продолжи", "Следующий этап поездки займёт восемь дней.")
    assert not social_exchange("Thanks. The code is called Quartz.", "OK.")


def test_old_shared_account_records_check_results_across_reopens(tmp_path: Path) -> None:
    path = tmp_path / "profile.db"
    legacy = sqlite3.connect(path)
    try:
        with legacy:
            legacy.execute("CREATE TABLE provider_accounts(id TEXT PRIMARY KEY, provider TEXT, label TEXT,"
                           " kind TEXT, base_url TEXT, key_last4 TEXT, state TEXT, checked_at TEXT)")
            legacy.execute("INSERT INTO provider_accounts VALUES('shared','chatgpt','ChatGPT','signin',"
                           "NULL,NULL,'ok',NULL)")
    finally:
        legacy.close()
    vault = FileSecretStore(tmp_path, env={})
    states = {"codex": "ok", "opencode": "refused"}
    db = Database(path)
    try:
        store = AccountStore(db, vault)
        before = store.read()
        assert before.accounts["shared"].agent_states == {}
        after = before.copy()
        after.accounts["shared"] = before.accounts["shared"].model_copy(update={"agent_states": states})
        store.commit(before, after, None, None, None)
    finally:
        db.close()
    reopened = Database(path)
    try:
        assert AccountStore(reopened, vault).read().accounts["shared"].agent_states == states
    finally:
        reopened.close()


async def test_recompose_authorized_legacy_queue_only(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    kb = kb_app.state.runtime.kb
    chat = _tuple()
    await _binding(client, chat, {"kind": "all"})
    key = kb.create_material("fld-inbox", "Table", "text", [FragmentInput("East.")]).manifest.id
    message = {"text": "Summarize", "attachments": [key], "mentions": [], "quotes": []}
    for name in ("same", "different"):
        receipt = await _control(client, "compose", {**chat, "request_id": name, "input": message})
        assert receipt.is_success
    with kb.db.write() as conn:
        previous = source_revision(conn, BbSavedInput.model_validate(message), kb=kb, legacy=True)
        conn.execute("UPDATE bb_chat_turn_inputs SET open_stamps=NULL, "
                     "user_input=json_set(user_input,'$.sources_revision',?)", (previous,))
    view = await _control(client, "turn-inputs", {**chat, "request_ids": ["same"]})
    draft = view.json()["inputs"]["same"]
    assert draft["sources_revision"] != previous
    rebuilt = await _control(client, "compose", {**chat, "request_id": "same", "input": draft})
    assert rebuilt.is_success
    with kb.db.write() as conn:
        conn.execute("UPDATE fragments SET text='West.' WHERE material_id=?", (key,))
    for name in ("same", "different"):
        reply = await _control(client, "check-dispatch", {
            **chat, "request_id": name, "release_profile": True,
        })
        assert reply.status_code == 409 and reply.json()["detail"] == "BB_SOURCES_CHANGED"
