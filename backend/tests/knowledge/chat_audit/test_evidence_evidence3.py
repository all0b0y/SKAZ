# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Новый материал в папке (или в режиме Materials) посреди ответа: не должен отбирать доступ."""
from __future__ import annotations

from typing import Any

import httpx
import pytest

from skaz.knowledge.permissions.search_rules import ChatRules

from .test_evidence_evidence import client, fields, material, post  # noqa: F401


@pytest.mark.parametrize("how", ["group chat", "focus materials", "focus folder"])
async def test_a_new_material_does_not_end_the_running_answer(
    client: httpx.AsyncClient, kb_app: Any, how: str,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    kb = runtime.kb
    old = material(kb, "Старая", ["Альфа альфа альфа альфа."])
    folder = kb.material_repo.get(old).folder_id
    f = fields()
    scope = {"kind": "group", "folder_id": folder} if how == "group chat" else {"kind": "all"}
    assert (await post(client, "bind", {**f, "scope": scope, "model": "x/y"})).status_code == 200
    if how == "focus materials":
        runtime.kb_search_rules.set_chat(f["chat_id"], ChatRules(mode="materials"))
    if how == "focus folder":
        runtime.kb_search_rules.set_chat(f["chat_id"], ChatRules(sources_only=True, sources=(folder,)))
    composed = await post(client, "compose", {**f, "request_id": "req-1", "input": {"text": "Вопрос"}})
    assert composed.status_code == 200, composed.text
    grant = (await post(client, "activate", {**f, "request_id": "req-1"})).json()["grant"]

    async def read() -> int:
        return (await client.post(f"/kb/mcp/bb/{f['thread_id']}", headers={"Authorization": f"Bearer {grant}"},
                                  json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
                                      "name": "skaz_get_fragment",
                                      "arguments": {"material_id": old, "seg": 1}}})).status_code

    assert await read() == 200
    # человек (или идущая запись, импорт, сборка вики) кладёт новый материал в ту же папку
    kb.create_material(folder, "Новая", "text", [])
    status = await read()
    inputs = (await post(client, "turn-inputs", {**f, "request_ids": ["req-1"]})).json()
    assert status == 200 and not inputs.get("withheld")
