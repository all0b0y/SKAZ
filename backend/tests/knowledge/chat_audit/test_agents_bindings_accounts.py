# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""SQLite and ASGI checks in disposable fixtures. No agent executables."""
from time import perf_counter

import pytest

from skaz.knowledge import account_service
from skaz.knowledge.mcp.bb_bindings import BbChatBindings
from skaz.knowledge.mcp.bb_models import AllSources, BbBind
from skaz.knowledge.permissions.search_rules import ChatRules
from tests.knowledge.test_agent_search_pages import FragmentInput


def root_request(ident="root"):
    return BbBind(
        chat_id=ident, thread_id="native-" + ident,
        project_id="project", host_id="host", provider_id="codex", scope=AllSources(kind="all"),
    )


@pytest.mark.parametrize("include_history", [True, False])
def test_material_addition_does_not_invalidate_existing_chat_link(ready, include_history):
    bindings = BbChatBindings(ready)
    ready.create_material("fld-inbox", "Протокол", "text", [FragmentInput(text="Утверждён первый вариант.")])
    request = root_request()
    bindings.bind(request)
    bindings.rules.set_chat("root", ChatRules(mode="materials", excluded=("excluded-sample",), web_mode="off"))
    parent = bindings.read("root")
    child, _ = bindings.bind(request.model_copy(update={
        "chat_id": "child", "thread_id": "native-child", "provider_id": "acp-opencode",
        "parent_chat_id": "root", "expected_parent_scope_revision": parent.scope_revision,
        "continuation": True, "continuation_version": "preview-fixture", "include_history": include_history,
    }))
    inherited = bindings.rules.chat("child")
    assert inherited.mode == "materials"
    assert inherited.excluded == ("excluded-sample",)
    assert inherited.web_mode == "off"
    ready.create_material("fld-inbox", "New report", "text", [FragmentInput(text="The second report.")])
    reread_parent = bindings.read("root")
    reread_child = bindings.read("child")
    assert reread_parent.scope == parent.scope == reread_child.scope
    assert reread_parent.continuation_leaf_id == "child"
    assert bindings.rules.chat("root").eligible > inherited.eligible
    assert len(inherited.eligible) == 1
    assert reread_parent.scope_revision == child.expected_parent_scope_revision, (
        "The existing continuation must still have a valid parent after adding an available document"
    )


def test_binding_list_reads_the_same_materials_once(ready):
    bindings = BbChatBindings(ready)
    for i in range(96):
        ready.create_material("fld-inbox", f"Audit source {i}", "text", [FragmentInput(text="Synthetic document.")])
    for i in range(32):
        request = root_request(f"chat-{i}")
        bindings.bind(request)
        bindings.rules.set_chat(request.chat_id, ChatRules(mode="materials"))
    statements = []
    with ready.db.read() as conn:
        conn.set_trace_callback(statements.append)
        start = perf_counter()
        try:
            views = bindings.list(include_archived=False)
        finally:
            elapsed = (perf_counter() - start) * 1000
            conn.set_trace_callback(None)
    material_scans = sum("SELECT id, folder_id FROM materials" in statement for statement in statements)
    assert len(views) == 32
    assert material_scans == 1


@pytest.fixture
def account_edges(monkeypatch):
    states = {"codex": True, "opencode": True, "hermes": True}
    calls = {"external": 0, "reconcile": 0, "signin": []}

    async def external(_runtime):
        calls["external"] += 1
        return []

    async def reconcile(_runtime, _accounts):
        calls["reconcile"] += 1
        return {}

    async def signin(_runtime, agent, provider):
        calls["signin"].append((agent, provider))
        return states[agent]

    async def delivery(_runtime, _agent, _before, _after):
        return None

    monkeypatch.setattr(account_service, "signin_state", signin)
    monkeypatch.setattr(account_service, "external_accounts", external)
    monkeypatch.setattr(account_service, "reconcile_agents", reconcile)
    monkeypatch.setattr(account_service, "sync_agent", delivery)
    return states, calls


async def test_expired_opencode_signin_does_not_refuse_ready_codex(kb_client, account_edges):
    states, calls = account_edges
    for agent in ("codex", "opencode"):
        answer = await kb_client.post("/kb/accounts", json={"provider": "chatgpt", "kind": "signin", "agents": [agent]})
        assert answer.status_code == 200
    data = answer.json()
    open_code = data["agents"]["opencode"][0]
    codex = data["agents"]["codex"][0]
    states["opencode"] = False
    answer = await kb_client.post(f"/kb/accounts/{open_code}/check")
    assert answer.status_code == 200
    accounts = {row["id"]: row for row in answer.json()["accounts"]}
    assert accounts[open_code]["agent_states"]["opencode"] == "refused"
    assert accounts[codex]["agent_states"]["codex"] == "ok"
    assert accounts[codex]["state"] == "ok", "запись целиком непригодна, хотя Codex работает"
    states["codex"] = False
    answer = await kb_client.post(f"/kb/accounts/{codex}/check")
    accounts = {row["id"]: row for row in answer.json()["accounts"]}
    assert accounts[codex]["agent_states"]["codex"] == "refused" and accounts[codex]["state"] == "refused"
