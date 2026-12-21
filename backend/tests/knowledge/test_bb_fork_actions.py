"""A new native branch inherits its parent's validated source restrictions."""
from __future__ import annotations

from typing import Any

import httpx
import pytest

from skaz.knowledge.mcp.bb_bindings import BbBindingConflict
from skaz.knowledge.mcp.bb_models import AllSources, BbBind
from skaz.knowledge.permissions.search_rules import ChatRules

from .test_bb_chat_mcp import CONTROL, MAIN, _control, _tuple, client  # noqa: F401


async def test_bb_titled_fork_metadata_round_trip(client: httpx.AsyncClient) -> None:  # noqa: F811
    fields = {**_tuple(), "scope": {"kind": "all"}, "title": "First question", "title_auto": True}
    result = await _control(client, "bind", fields)
    assert result.status_code == 200 and result.json()["title_auto"] is True
    listed = await client.get(f"{CONTROL}/bindings", headers=MAIN)
    assert listed.status_code == 200 and listed.json()["bindings"][0]["title_auto"] is True
    rename = await _control(client, "sync-chat", {"chat_id": fields["chat_id"], "title": "Manual title"})
    assert rename.status_code == 204
    after = await client.get(f"{CONTROL}/bindings/{fields['chat_id']}", headers=MAIN)
    assert after.status_code == 200
    assert after.json()["title_auto"] is False and after.json()["title"] == "Manual title"


def test_bb_automatic_title_survives_binding_until_manual_rename(kb_app: Any) -> None:
    runtime = kb_app.state.runtime
    assert runtime.kb.connect(None).state == "ready"
    bindings = runtime.kb_bb_mcp.bindings
    source = BbBind(
        chat_id="source", thread_id="native-source", project_id="project", host_id="host",
        provider_id="codex", scope=AllSources(kind="all"), title="Original", title_auto=True,
    )
    parent, _ = bindings.bind(source)
    assert parent.title_auto
    child = source.model_copy(update={
        "chat_id": "child", "thread_id": "native-child", "parent_chat_id": "source",
        "expected_parent_scope_revision": parent.scope_revision, "title": "Updated topic",
    })
    bindings.bind(child)
    assert bindings.read("child").title_auto
    assert bindings.read("source").title == "Original"
    bindings.sync_chat("child", title="Branch of mathematics")
    renamed = bindings.read("child")
    assert renamed.title == "Branch of mathematics" and not renamed.title_auto


def test_bb_fork_binding_checks_parent_and_copies_rules(kb_app: Any) -> None:
    runtime = kb_app.state.runtime
    assert runtime.kb.connect(None).state == "ready"
    bindings = runtime.kb_bb_mcp.bindings
    request = BbBind(
        chat_id="parent", thread_id="native-parent", project_id="project", host_id="host",
        provider_id="codex", scope=AllSources(kind="all"),
    )
    bindings.bind(request)
    rules = ChatRules(sources_only=True, sources=("mat-allowed",), excluded=("mat-excluded",),
                      everywhere_once=True)
    runtime.kb_search_rules.set_chat("parent", rules)
    view = bindings.read("parent")
    child = request.model_copy(update={
        "chat_id": "child", "thread_id": "native-child", "parent_chat_id": "parent",
        "expected_parent_scope_revision": view.scope_revision,
    })
    with pytest.raises(BbBindingConflict, match="BB_BINDING_MISMATCH"):
        bindings.bind(child.model_copy(update={"host_id": "other"}))
    with pytest.raises(BbBindingConflict, match="BB_SCOPE_CHANGED"):
        bindings.bind(child.model_copy(update={"expected_parent_scope_revision": "0" * 64}))
    with pytest.raises(BbBindingConflict, match="BB_LIBRARY_MISMATCH"):
        bindings.bind(child.model_copy(update={"expected_library_id": "library-stale"}))
    bound, created = bindings.bind(child)
    assert created and bound.chat_id == "child"
    inherited = runtime.kb_search_rules.chat("child")
    assert inherited.library_sources == rules.library_sources and not inherited.everywhere_once
    with runtime.kb.db.read() as connection:
        scoped = bindings.resolve(connection, child).sources
    assert scoped is not None and scoped.allows("mat-allowed")
    assert not scoped.allows("mat-excluded") and not scoped.allows("mat-other")
