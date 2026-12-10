"""Group scope uses an immutable folder ID and only narrows with source rules."""
from __future__ import annotations

from typing import Any

import httpx

from tests.knowledge.test_bb_chat_mcp import _control, _mcp, _read, _recording, _tuple
from tests.knowledge.test_bb_chat_mcp import client as client


async def test_group_scope_intersects_inclusions_and_exclusions_after_rename(
    client: httpx.AsyncClient, kb_app: Any,
) -> None:
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Physics")
    other = kb.create_folder("Outside")
    kept = _recording(kb, folder.id, "Allowed material", "KEPT_PHYSICS")
    excluded = _recording(kb, folder.id, "Excluded material", "EXCLUDED_PHYSICS")
    unlisted = _recording(kb, folder.id, "Another material", "UNLISTED_PHYSICS")
    outside = _recording(kb, other.id, "Outside material", "OUTSIDE_PHYSICS")
    scope = {"kind": "group", "folder_id": folder.id}
    fields = _tuple(chat_id="group-chat", thread_id="group-thread")
    bound = await _control(client, "bind", {
        **fields, "scope": scope,
        "search_rules": {"sources_only": True, "sources": [kept, excluded, outside], "excluded": [excluded]},
    })
    assert bound.status_code == 200 and bound.json()["scope"] == scope
    kb.rename_folder(folder.id, "Renamed physics")
    activation = await _control(client, "activate", {
        **fields, "request_id": "after-folder-rename",
    })
    assert activation.status_code == 200 and activation.json()["binding"]["scope"] == scope
    token = activation.json()["grant"]
    allowed = await _mcp(client, token, fields["thread_id"], "tools/call", _read(kept))
    assert not allowed.json()["result"]["isError"] and "KEPT_PHYSICS" in allowed.text
    for material, marker in (
        (excluded, "EXCLUDED_PHYSICS"), (unlisted, "UNLISTED_PHYSICS"), (outside, "OUTSIDE_PHYSICS"),
    ):
        denied = await _mcp(client, token, fields["thread_id"], "tools/call", _read(material))
        assert denied.json()["result"]["isError"] and marker not in denied.text
        composed = await _control(client, "compose", {
            **fields, "input": {"text": "Compare these sources", "attachments": [material]},
        })
        assert composed.status_code == 409 and marker not in composed.text

    invalid = await _control(client, "bind", {
        **_tuple(chat_id="second-chat", thread_id="second-thread"),
        "scope": {"kind": "group", "folder_id": "missing-folder"},
    })
    assert invalid.status_code == 409 and invalid.json()["detail"] == "BB_SCOPE_REFERENCE_MISSING"
