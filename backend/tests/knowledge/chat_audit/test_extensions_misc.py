# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
import time

from tests.knowledge.test_bb_chat_mcp import MAIN
from tests.knowledge.test_bb_setup import SERVER, Chat, chat, client  # noqa: F401
from tests.knowledge.test_tools_files041 import TOOLS

from .test_extensions_mcp import Wire, operation


async def test_settings_list_does_not_send_unused_mcp_input_schemas_to_the_window(chat):  # noqa: F811
    ext = chat.runtime.kb_extensions
    tools = [{**operation(f"report_{i:03}", "Read one report"), "inputSchema": {
        "type": "object", "properties": {"range": {"type": "string", "description": "Fixture " * 190}}
    }} for i in range(400)]
    wire = Wire(chat, [tools[i:i + 50] for i in range(0, len(tools), 50)])
    ext.save(await ext.check_server(SERVER))
    wire.requests.clear()
    start = time.perf_counter()
    read = await chat.client.get(TOOLS, headers=MAIN)
    elapsed = (time.perf_counter() - start) * 1000
    assert read.is_success and not wire.requests
    rows = read.json()["mcp"][0]["tools"]
    assert len(rows) == 400
    assert all(not (row.get("inputSchema") or {}) for row in rows), (
        f"SETTINGS_CATALOG operations={len(rows)} http_calls=1 remote_calls=0 bytes={len(read.content)} ms={elapsed:.2f}"
    )
