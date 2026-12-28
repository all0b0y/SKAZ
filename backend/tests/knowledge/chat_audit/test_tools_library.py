# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
from tests.knowledge.test_bb_chat_mcp import _binding, _control, _mcp, _tuple, client  # noqa: F401


async def test_scoped_folder_error_points_to_available_tool(client, kb_app):
    folder = kb_app.state.runtime.kb.create_folder("Русская папка English")
    fields = _tuple()
    await _binding(client, fields, {"kind": "group", "folder_id": folder.id})
    activated = await _control(client, "activate", {**fields, "request_id": "audit-scope"})
    assert activated.is_success
    token = activated.json()["grant"]
    listing = await _mcp(client, token, fields["thread_id"], "tools/list")
    tools = {entry["name"] for entry in listing.json()["result"]["tools"]}
    assert "skaz_list_folders" not in tools
    response = await _mcp(client, token, fields["thread_id"], "tools/call", {
        "name": "skaz_list_materials", "arguments": {"folder": "wrong folder"},
    })
    result = response.json()["result"]
    assert result["isError"]
    message = result["content"][0]["text"]
    assert "skaz_list_folders" not in message
