"""A new native branch inherits its parent's validated source restrictions."""
from __future__ import annotations

from typing import Any

import pytest

from skaz.knowledge.mcp.bb_bindings import BbBindingConflict
from skaz.knowledge.mcp.bb_models import AllSources, BbBind
from skaz.knowledge.permissions.search_rules import ChatRules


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
