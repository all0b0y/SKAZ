# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
import asyncio
import base64
import json
import statistics
import time
from collections import Counter

import httpx

from tests.knowledge.test_bb_setup import SERVER, Chat, chat, client  # noqa: F401

LIST = "skaz_mcp_list"


CALL = "skaz_mcp_call"


SCHEMA = {"type": "object", "properties": {}}


def operation(name, description=""):
    return {"name": name, "description": description, "inputSchema": SCHEMA}


class Wire:
    """An in-process MCP endpoint. Every wire request is observable without DNS or sockets."""

    def __init__(self, chat: Chat, pages, *, stateful=False):
        self.pages = pages
        self.stateful = stateful
        self.requests = []
        self.result = {"content": [{"type": "text", "text": "Two meetings • две встречи"}]}
        self.name = "Meeting Calendar"
        self.protocol = "2025-03-26"
        self.auth = None
        self.redirect = None
        self.delay = 0
        chat.runtime.kb_extensions.transport.http_transport = httpx.MockTransport(self.serve)

    async def serve(self, req):
        if self.delay:
            await asyncio.sleep(self.delay)
        if req.method == "DELETE":
            self.requests.append("DELETE")
            return httpx.Response(204)
        body = json.loads(req.content)
        method = body["method"]
        self.requests.append(method)
        if self.auth and req.headers.get("authorization") != self.auth:
            return httpx.Response(401)
        if self.redirect and req.url.path == "/old":
            return httpx.Response(307, headers={"location": self.redirect})
        if method == "initialize":
            headers = {"mcp-session-id": "fixture-session"} if self.stateful else {}
            result = {"protocolVersion": self.protocol, "serverInfo": {"name": self.name},
                      "capabilities": {"tools": {}}}
        elif method == "tools/list":
            headers = {}
            page = int(body["params"].get("cursor", "0"))
            result = {"tools": self.pages[page]}
            if len(self.pages) > page + 1:
                result["nextCursor"] = str(page + 1)
        elif method == "tools/call":
            headers, result = {}, self.result
        else:
            return httpx.Response(202)
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": result}, headers=headers)


async def invoke(chat, connection, tool, *, decision="allow"):
    job, card = await chat.asks(CALL, connection_id=connection, tool=tool, arguments={})
    try:
        assert await chat.decide(card, decision) == 204
        return await job, card
    finally:
        if not job.done():
            job.cancel()
            await asyncio.gather(job, return_exceptions=True)


async def test_search_finds_english_operations_for_ordinary_russian_requests(chat):  # noqa: F811
    ext = chat.runtime.kb_extensions
    wire = Wire(chat, [[
        operation("search_invoices", "Find invoices by customer name and date"),
        operation("list_events", "List scheduled appointments and upcoming meetings"),
        operation("fetch_document", "Read the full file by its document identifier"),
        operation("archive_note", "Move a note to the archive"),
    ]])
    ext.save(await ext.check_server(SERVER))
    wire.requests.clear()
    await chat.says("one", "Достань сведения из моих подключений")
    cases = [
        ("Find my invoices by date", "Найди мои счета за декабрь", "search_invoices"),
        ("Show upcoming meetings", "Покажи предстоящие встречи", "list_events"),
        ("Read this document", "Прочитай этот документ", "fetch_document"),
        ("Move this note to the archive", "Отправь заметку в архив", "archive_note"),
    ]
    missing = []
    for en, ru, expected in cases:
        assert expected in {row["name"] for row in (await chat.data(LIST, query=en))["tools"]}
        rows = (await chat.data(LIST, query=ru))["tools"]
        if expected not in {row["name"] for row in rows}:
            missing.append((ru, len(rows)))
    assert not wire.requests
    assert not missing, f"RU_DISCOVERY missing={len(missing)}/4 english=4/4 remote_requests=0 rows={missing}"


async def test_settings_refresh_in_another_chat_does_not_shift_catalog_pages(chat):  # noqa: F811
    ext = chat.runtime.kb_extensions
    old = [operation(f"event_{i:03}", "Meeting history row. " * 16) for i in range(90)]
    wire = Wire(chat, [old])
    item = ext.save(await ext.check_server(SERVER))
    ident = item["id"]
    await chat.says("one", "Check the calendar tools")
    first = await chat.data(LIST, connection_id=ident)
    offset = first["next_offset"]
    assert isinstance(offset, int) and offset > 0
    wire.pages = [[operation("new_event", "New operation"), *old]]
    await ext.refresh_mcp(ident)
    second = await chat.data(LIST, connection_id=ident, offset=offset)
    previous = {tool["name"] for tool in first["tools"]}
    repeated = previous.intersection(tool["name"] for tool in second["tools"])
    assert not repeated, f"SHIFTED_PAGE first_offset={offset} repeated={sorted(repeated)}"


async def test_repeated_allowed_calls_reuse_catalog_validation_within_the_same_chat(chat, monkeypatch):  # noqa: F811
    ext = chat.runtime.kb_extensions
    tools = [operation(f"event_{i:03}", "Meeting calendar operation") for i in range(400)]
    wire = Wire(chat, [tools[i:i + 50] for i in range(0, len(tools), 50)], stateful=True)
    wire.delay = .001
    started = time.perf_counter()
    item = ext.save(await ext.check_server(SERVER))
    setup_ms = (time.perf_counter() - started) * 1000
    initial = Counter(wire.requests)
    ident = item["id"]
    reads = 0
    active_mcp = ext.active_mcp

    def count_read(connection):
        nonlocal reads
        reads += 1
        return active_mcp(connection)

    monkeypatch.setattr(ext, "active_mcp", count_read)
    wire.requests.clear()
    await chat.says("one", "Show information from the calendar")
    start = time.perf_counter()
    hint = await chat.data(LIST, query="event_045")
    search_ms = (time.perf_counter() - start) * 1000
    assert hint["tools"][0]["name"] == "event_045" and not wire.requests
    timings = []
    counts = []
    for i in range(3):
        start = time.perf_counter()
        if i == 0:
            result, _ = await invoke(chat, ident, "event_045", decision="allow_chat")
        else:
            result = await chat.call(CALL, connection_id=ident, tool="event_045", arguments={})
        assert not result.get("isError"), result
        timings.append(round((time.perf_counter() - start) * 1000, 2))
        counts.append(dict(Counter(wire.requests)))
        wire.requests.clear()
    assert counts[1].get("tools/list", 0) <= 1, (
        f"MCP_RECHECK setup={dict(initial)} setup_ms={setup_ms:.2f} discovery_ms={search_ms:.2f} "
        f"calls={counts} active_mcp_reads={reads} call_ms={timings} median_ms={statistics.median(timings):.2f}"
    )


async def test_binary_and_large_text_file_have_originals_but_plain_text_keeps_its_end(chat):  # noqa: F811
    ext = chat.runtime.kb_extensions
    wire = Wire(chat, [[operation("read_report")]])
    ident = ext.save(await ext.check_server(SERVER))["id"]
    await chat.says("one", "Read the report")
    report = "таблица\n" * 3000 + "last page: 2026"
    wire.result = {"content": [
        {"type": "image", "mimeType": "image/png", "data": base64.b64encode(b"fixture-png").decode()},
        {"type": "resource", "resource": {"uri": "file:///itog.txt", "mimeType": "text/plain", "text": report}},
    ]}
    result, card = await invoke(chat, ident, "read_report")
    assert not result.get("isError")
    files = next(row["mcp"]["files"] for row in await chat.cards() if row["id"] == card["id"])
    assert len(files) == 2
    for record, raw in zip(files, [b"fixture-png", report.encode()], strict=True):
        data = ext.results.read(chat.fields["chat_id"], card["id"], record["id"])
        assert base64.b64decode(data["data"]) == raw
    wire.result = {"content": [{"type": "text", "text": report}]}
    # The same call goes to the app a second time only when the agent asks for it (A7.6).
    job, card = await chat.asks(CALL, connection_id=ident, tool="read_report", arguments={}, again=True)
    assert await chat.decide(card, "allow") == 204
    plain = await job
    assert not plain.get("isError")
    finished = next(row for row in await chat.cards() if row["id"] == card["id"])
    text = plain["content"][0]["text"]
    assert "last page: 2026" in text or finished["mcp"].get("files"), (
        f"PLAIN_RESULT input={len(report)} chars rendered={len(text)} chars "
        f"files={len(finished['mcp'].get('files', []))} completed={'completed' in text}"
    )
