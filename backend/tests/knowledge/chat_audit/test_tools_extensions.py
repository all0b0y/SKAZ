# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
import asyncio
import json
import re
from collections import Counter
from contextlib import asynccontextmanager
from time import perf_counter

import pytest

from tests.knowledge.test_bb_chat_mcp import MAIN, _control, _mcp, client  # noqa: F401
from tests.knowledge.test_bb_product_controls import _activate, _pending

CONNECTION = "ext-000000000001"


OPERATION = {
    "name": "create_note", "description": "Create a synthetic note.",
    "inputSchema": {"type": "object", "properties": {"copies": {"type": "integer", "minimum": 1}},
                    "required": ["copies"], "additionalProperties": False},
}


def seed(kb, ident, kind, details, url):
    with kb.db.write() as db:
        db.execute("INSERT INTO external_tools(id,kind,url,details,instructions) VALUES(?,?,?,?,?)",
                   (ident, kind, url, json.dumps({"kind": kind, **details}), ""))


@pytest.fixture
def adapter(kb_app, monkeypatch):
    runtime = kb_app.state.runtime
    assert runtime.kb.connect(None).state == "ready"
    url = "https://example.invalid/mcp"
    seed(runtime.kb, CONNECTION, "mcp",
         {"recipient": url, "name": "Audit app", "tools": [OPERATION], "revision": "audit-fixture"}, url)
    calls = Counter()
    settings = {"reply_length": 20, "duplicate": True}

    class Remote:
        async def tools(self):
            calls["tools/list"] += 1
            return [OPERATION]

        async def rpc(self, method, _input):
            calls[method] += 1
            value = {"note": "я" * settings["reply_length"]}
            return {
                "content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}],
                **({"structuredContent": value} if settings["duplicate"] else {}),
            }

    @asynccontextmanager
    async def open_session(_item, *, before_send=None):
        if before_send:
            before_send()
        calls["sessions"] += 1
        remote = Remote()
        remote.url = url
        yield remote

    monkeypatch.setattr(runtime.kb_extensions, "open", open_session)
    return calls, settings


async def call(client, fields, token, name, arguments):
    response = await _mcp(client, token, fields["thread_id"], "tools/call",
                          {"name": name, "arguments": arguments})
    return response.json()["result"]


def content(result):
    text = result["content"][0]["text"]
    for line in text.splitlines():
        if line.startswith("{"):
            return json.loads(line)
    raise AssertionError(text)


async def allow_first(client, fields, token, product):
    task = asyncio.create_task(call(client, fields, token, "skaz_mcp_call",
                                    {"connection_id": CONNECTION, "tool": "create_note",
                                     "arguments": {"copies": 1}}))
    try:
        item = await _pending(client, product, "mcp_call")
        response = await client.post(f"{product}/{item['id']}/decide", headers=MAIN,
                                     json={"decision": "allow_chat"})
        assert response.status_code == 204, response.text
        result = await asyncio.wait_for(task, 4)
        assert not result["isError"], result
        return result
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_required_type_is_validated_before_approval(client, adapter):
    fields, token, product = await _activate(client, "native-schema")
    calls, _ = adapter
    task = asyncio.create_task(call(client, fields, token, "skaz_mcp_call",
                                    {"connection_id": CONNECTION, "tool": "create_note",
                                     "arguments": {"copies": "two"}}))
    try:
        await asyncio.wait({task}, timeout=0.2)
        records = (await client.get(product, headers=MAIN)).json()["interactions"]
        assert not records, "An argument contradicts the listed schema but a decision card was created"
        assert task.done() and task.result()["isError"]
        assert "copies" in task.result()["content"][0]["text"]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_structured_result_is_not_truncated_due_to_duplicate_text(client, adapter):
    fields, token, product = await _activate(client, "duplicate-response")
    _, settings = adapter
    settings.update(reply_length=9_000, duplicate=False)
    control = await allow_first(client, fields, token, product)
    assert content(control)["status"] == "ok" and not content(control).get("truncated")
    settings["duplicate"] = True
    repeat = await call(client, fields, token, "skaz_mcp_call",
                        {"connection_id": CONNECTION, "tool": "create_note", "arguments": {"copies": 1}})
    assert not content(repeat).get("truncated")


async def test_identical_remote_write_after_lost_reply_is_idempotent(client, adapter):
    fields, token, product = await _activate(client, "mcp-retry")
    calls, _ = adapter
    await allow_first(client, fields, token, product)
    request = {"connection_id": CONNECTION, "tool": "create_note", "arguments": {"copies": 1}}
    await call(client, fields, token, "skaz_mcp_call", request)
    assert calls["tools/call"] == 1


async def test_schema_can_be_read_from_existing_catalog_without_another_session(client, adapter):
    fields, token, _ = await _activate(client, "discover")
    calls, _ = adapter
    listed = content(await call(client, fields, token, "skaz_mcp_list", {
        "query": "create_note", "connection_id": CONNECTION,
    }))
    assert "create_note" in json.dumps(listed)
    assert calls["sessions"] == 0
    query = {"connection_id": CONNECTION, "tool": "create_note"}
    start = perf_counter()
    first = await call(client, fields, token, "skaz_mcp_list", query)
    second = await call(client, fields, token, "skaz_mcp_list", query)
    elapsed = (perf_counter() - start) * 1000
    assert first == second and "integer" in content(first)["schema_json"]
    assert calls["sessions"] <= 1


async def test_own_skill_unknown_file_is_refused(client):
    fields, token, _ = await _activate(client, "skill-file")
    direct = await call(client, fields, token, "skaz_skill_read", {"skill_id": "visuals"})
    fallback = await call(client, fields, token, "skaz_answer_blocks", {"names": ["canvas", "self_check"]})
    got = content(direct)
    alt = content(fallback)
    assert not direct["isError"] and not fallback["isError"]
    shared = set(got["catalog"]) & set(alt)
    equal = sum(got["catalog"][key] == alt[key] for key in shared)
    bad = await call(client, fields, token, "skaz_skill_read",
                     {"skill_id": "visuals", "file": "missing.md", "offset": 99_999})
    assert bad["isError"]


async def test_unchanged_catalog_work_is_not_repeated(client, kb_app, adapter, monkeypatch):
    runtime = kb_app.state.runtime
    fields, _, _ = await _activate(client, "repeated-compose")
    for i in range(18):
        seed(runtime.kb, f"ext-{i+100:012x}", "skill",
             {"name": f"Навык {i}", "description": "A bilingual catalog entry. " * 8},
             f"https://example.invalid/skill/{i}")
    from skaz.knowledge.mcp import bb_compose
    read = Counter()

    def count(name, original):
        def wrapped(kb):
            read[name] += 1
            return original(kb)
        return wrapped

    for name in ("connected_operations", "installed_skills"):
        monkeypatch.setattr(bb_compose, name, count(name, getattr(bb_compose, name)))
    start = perf_counter()
    payloads = []
    for i in range(3):
        response = await _control(client, "compose", {
            **fields, "request_id": f"compose-{i}", "input": {"text": "Расскажи, что такое энтропия."},
        })
        assert response.is_success, response.text
        payloads.append(response.json()["text"])
    milliseconds = (perf_counter() - start) * 1000
    for name in ("connected operations", "installed skills"):
        blocks = [re.search(fr'<[^>]*label="{name}[^>]*>.*?</[^>]*>', text, re.S).group()
                  for text in payloads]
        assert len(set(blocks)) == 1
    assert sum(read.values()) <= 2
