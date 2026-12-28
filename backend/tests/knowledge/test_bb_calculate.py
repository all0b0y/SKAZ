"""BB discovery, request isolation and transport, including real isolated Monty calculations."""
from __future__ import annotations

import asyncio
import json
import sys
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.tools import TOOL_NAMES

from .test_bb_chat_mcp import MAIN, _binding, _control, _mcp, _recording, _tuple, client  # noqa: F401

NAME = "skaz_calculate"
MODULE = "skaz.knowledge.agents.calculation"


async def _live(http: httpx.AsyncClient, provider: str, scope: dict[str, str],
                suffix: str) -> tuple[dict[str, str], dict[str, Any]]:
    fields = {**_tuple("calc-" + suffix, "thread-" + suffix), "provider_id": provider}
    await _binding(http, fields, scope)
    response = await _control(http, "activate", {**fields, "request_id": "grant",
                                                "dispatch_message_id": "turn-1"})
    assert response.is_success, response.text
    return fields, dict(response.json())


async def _call(http: httpx.AsyncClient, fields: dict[str, str], grant: dict[str, Any],
                **arguments: object) -> dict[str, Any]:
    response = await _mcp(http, grant["grant"], fields["thread_id"], "tools/call", {
        "name": NAME, "arguments": arguments,
    })
    assert response.is_success
    return dict(response.json()["result"])


@pytest.mark.parametrize("provider", ["codex", "acp-opencode"])
async def test_bb_discovery_and_checked_execution(client: httpx.AsyncClient, provider: str) -> None:  # noqa: F811
    fields, grant = await _live(client, provider, {"kind": "all"}, "checks-" + provider)
    listed = await _mcp(client, grant["grant"], fields["thread_id"], "tools/list")
    [entry] = [t for t in listed.json()["result"]["tools"] if t["name"] == NAME]
    schema = entry["inputSchema"]
    assert schema["required"] == ["code"]
    checks = schema["properties"]["checks"]
    assert checks["maxItems"] == 16 and checks["items"]["maxLength"] == 512
    assert "independent" in checks["description"] and "guess" in checks["description"]
    assert "python" in entry["description"].lower() and "constraints" in entry["description"].lower()
    code = "import json\nvalues = json.loads('[2,3,5]')\nvalues"
    outcome = await _call(client, fields, grant, code=code, checks=["max(values)==5", "sum(values)==10"])
    assert not outcome["isError"]
    assert json.loads(outcome["content"][0]["text"]) == {
        "ok": True, "output": "[2, 3, 5]", "truncated": False, "checks_passed": 2,
    }
    outcome = await _call(client, fields, grant, code=code, checks=["True", "7 in values"])
    assert outcome["isError"]
    failure = json.loads(outcome["content"][0]["text"])
    assert failure["failed_check"] == 2 and not failure["output"] and "line" not in failure
    outcome = await _call(client, fields, grant, code="a=2\nassert a==3")
    assert outcome["isError"] and json.loads(outcome["content"][0]["text"])["line"] == 2


async def test_bb_private_checks_and_invalid_inputs(client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
                                                    caplog: pytest.LogCaptureFixture) -> None:
    fields, grant = await _live(client, "codex", {"kind": "all"}, "private-checks")
    marker = "PRIVATE_ASSERTION_TEXT"
    for checks in [
        [f"open('{marker}')"], [f"int('{marker}') > 0"], [f"'{marker}'"], [marker], [marker] * 17,
        [marker * 32], [True], [None], [" "], marker, None, {marker: True},
    ]:
        outcome = await _call(client, fields, grant, code="1+1", checks=checks)
        assert outcome["isError"] and marker not in str(outcome)
    assert marker not in caplog.text
    with kb_app.state.runtime.kb.db.read() as connection:
        assert all(marker not in statement for statement in connection.iterdump())


async def test_bb_rejects_incomplete_or_invalid_check_receipts(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    fields, grant = await _live(client, "acp-opencode", {"kind": "all"}, "receipt")
    marker = "UNVERIFIED_CHECK_OUTPUT"
    response: dict[str, object] = {"ok": True, "output": marker}

    async def invalid(_code: str, *, checks: list[str]) -> dict[str, object]:
        assert checks == ["True"]
        return response

    monkeypatch.setitem(sys.modules, MODULE, SimpleNamespace(calculate=invalid, SAFE_ERRORS=frozenset()))
    for receipt in [None, 0, True, 2, marker]:
        response["checks_passed"] = receipt
        result = await _call(client, fields, grant, code="1", checks=["True"])
        assert result["isError"] and marker not in str(result)
    response.update(ok=False, error=marker, line=marker, failed_check=23)
    result = await _call(client, fields, grant, code="1", checks=["True"])
    assert result["isError"] and marker not in str(result)
    parsed = json.loads(result["content"][0]["text"])
    assert "line" not in parsed and "failed_check" not in parsed and not parsed["output"]


async def test_real_monty_chain_in_each_chat_mode_and_finding(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    from .test_fx3_explore_discuss import seed_finding

    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    runtime = kb_app.state.runtime
    for provider in ("codex", "acp-hermes-agent", "acp-opencode"):
        for mode in ("agent", "library", "wiki", "materials", "finding"):
            prefix = f"{provider}-{mode}"
            fields = {**_tuple("chat-" + prefix, "thread-" + prefix), "provider_id": provider}
            if mode == "finding":
                finding = seed_finding(runtime, title=prefix)
                shell = await client.post(f"/kb/explore/findings/{finding}/discuss", headers=MAIN)
                assert shell.is_success, shell.text
                fields["chat_id"] = shell.json()["chat_id"]
                binding = await _control(client, "bind", {
                    **fields, "scope": {"kind": "finding", "finding_id": finding},
                })
            else:
                binding = await _control(client, "bind", {
                    **fields, "scope": {"kind": "all"}, "search_rules": {"mode": mode},
                })
            assert binding.is_success, binding.text
            assert mode == "finding" or runtime.kb_search_rules.chat(fields["chat_id"]).mode == mode
            request = {**fields, "request_id": "turn", "input": {"text": "Посчитай сумму квадратов."}}
            prepared = await _control(client, "compose", request)
            assert prepared.is_success and NAME not in prepared.json()["text"]
            activated = await _control(client, "activate", {
                **fields, "request_id": "grant", "dispatch_message_id": "turn",
            })
            assert activated.is_success
            grant = activated.json()
            listed = await _mcp(client, grant["grant"], fields["thread_id"], "tools/list")
            assert NAME in {item["name"] for item in listed.json()["result"]["tools"]}
            result = await _call(client, fields, grant, code="sum(i*i for i in range(1, 11))")
            assert not result["isError"], (provider, mode, result)
            assert json.loads(result["content"][0]["text"]) == {"ok": True, "output": "385",
                                                               "truncated": False}
            assert (await _control(client, "revoke", {
                **fields, "activation_id": grant["activation_id"],
            })).is_success
            expired = await _mcp(client, grant["grant"], fields["thread_id"], "tools/call",
                                 {"name": NAME, "arguments": {"code": "1+1"}})
            assert expired.status_code == 401


async def test_real_monty_errors_never_expose_inputs_or_partial_prints(
    client: httpx.AsyncClient, kb_app: Any, caplog: pytest.LogCaptureFixture,  # noqa: F811
) -> None:
    fields, grant = await _live(client, "codex", {"kind": "all"}, "errors")
    marker = "PRIVATE_CALCULATION_MARKER"
    for source in (
        f"print('{marker}')\n1 / 0",
        f"int('{marker}')",
        f"raise ValueError('{marker}')",
        f"assert False, '{marker}'",
        f"print('{marker}'",
        "import os",
    ):
        outcome = await _call(client, fields, grant, code=source)
        assert outcome["isError"] and marker not in str(outcome)
        failed = json.loads(outcome["content"][0]["text"])
        assert not failed["ok"] and not failed["output"] and failed["error"]
    assert marker not in caplog.text
    with kb_app.state.runtime.kb.db.read() as connection:
        assert all(marker not in statement for statement in connection.iterdump())
    valid = await _call(client, fields, grant, code="print('я' * 6000)")
    result = json.loads(valid["content"][0]["text"])
    assert result["ok"] and result["truncated"] and len(result["output"].encode()) == 8192


async def test_modern_calculation_works_after_library_reads_are_spent(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    from skaz.knowledge.agents.library_reads import MAX_LIBRARY_READS

    from .test_mcp import modern

    fields, grant = await _live(client, "codex", {"kind": "all"}, "modern")
    runtime = kb_app.state.runtime
    with runtime.kb.db.write() as connection:
        connection.execute(
            "INSERT INTO bb_chat_read_counts (chat_id, message_id, reads) VALUES (?, ?, ?)",
            (fields["chat_id"], "turn-1", MAX_LIBRARY_READS),
        )
    path = f"/kb/mcp/bb/{fields['thread_id']}"
    body, headers = modern("tools/list", token=grant["grant"])
    listed = (await client.post(path, headers=headers, json=body)).json()["result"]
    assert listed["cacheScope"] == "private" and NAME in {t["name"] for t in listed["tools"]}
    body, headers = modern("tools/call", {
        "name": NAME, "arguments": {"code": "import math\nmath.factorial(6)"},
    }, token=grant["grant"], name=NAME)
    outcome = (await client.post(path, headers=headers, json=body)).json()["result"]
    assert outcome["resultType"] == "complete" and not outcome["isError"]
    assert json.loads(outcome["content"][0]["text"])["output"] == "720"
    with runtime.kb.db.read() as connection:
        assert connection.execute("SELECT reads FROM bb_chat_read_counts").fetchone()[0] == MAX_LIBRARY_READS


async def test_calculator_discovery_and_authorized_use_for_all_providers_and_chat_scopes(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Local")
    item = _recording(kb, folder.id, "Source", "Local source")
    scopes = [{"kind": "all"}, {"kind": "session", "material_id": item},
              {"kind": "material", "material_id": item}, {"kind": "group", "folder_id": folder.id}]
    assert NAME not in TOOL_NAMES  # No tool grant to unattended background processing.
    code = "  \nvalue = 4\nvalue * 2\n"
    received = []
    result = {"ok": True, "output": "8", "truncated": False}

    async def fake(source: str) -> dict[str, object]:
        received.append(source)
        return dict(result)

    monkeypatch.setitem(sys.modules, MODULE, SimpleNamespace(calculate=fake))
    for provider in ("codex", "acp-hermes-agent", "acp-opencode"):
        for scope in scopes:
            fields, grant = await _live(client, provider, scope, provider + "-" + scope["kind"])
            assert NAME not in grant["instructions"]
            listed = await _mcp(client, grant["grant"], fields["thread_id"], "tools/list")
            [entry] = [t for t in listed.json()["result"]["tools"] if t["name"] == NAME]
            assert entry["annotations"] == {"readOnlyHint": True, "destructiveHint": False,
                                            "idempotentHint": True, "openWorldHint": False}
            schema = entry["inputSchema"]
            assert schema["additionalProperties"] is False and schema["required"] == ["code"]
            assert schema["properties"]["code"]["maxLength"] == 12_000
            outcome = await _call(client, fields, grant, code=code)
            assert not outcome["isError"] and json.loads(outcome["content"][0]["text"]) == result
    assert received == [code] * 12
    with kb.db.read() as connection:
        assert not connection.execute("SELECT 1 FROM bb_chat_read_counts").fetchone()


async def test_calculator_budget_validation_and_error_privacy(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
    caplog: pytest.LogCaptureFixture,
) -> None:
    fields, grant = await _live(client, "codex", {"kind": "all"}, "quota")
    marker = "CODE_MUST_NOT_ENTER_LOGS"
    received: list[str] = []
    error = {"ok": False, "output": marker, "error": "ValueError: " + marker, "truncated": False}

    async def fake(source: str) -> dict[str, object]:
        received.append(source)
        if source == marker:
            raise RuntimeError(marker)
        if len(source) == 12_000:
            return {"ok": True, "output": "\x01" * 8192, "truncated": True}
        return dict(error)

    monkeypatch.setitem(sys.modules, MODULE, SimpleNamespace(calculate=fake, SAFE_ERRORS=frozenset()))
    for args in ({}, {"code": ""}, {"code": "  "}, {"code": "X" * 12_001}, {"code": 3},
                 {"code": marker, "input": "ignored"}):
        invalid = await _call(client, fields, grant, **args)
        assert invalid["isError"] and marker not in str(invalid)
    assert not received
    raised = await _call(client, fields, grant, code=marker)
    assert raised["isError"] and marker not in str(raised) and marker not in caplog.text
    invalid = await _call(client, fields, grant, code="invalid")
    assert invalid["isError"] and marker not in str(invalid)
    assert json.loads(invalid["content"][0]["text"]) == {
        "ok": False, "error": "Calculation failed.", "output": "", "truncated": False,
    }
    boundary = await _call(client, fields, grant, code="X" * 12_000)
    assert not boundary["isError"] and json.loads(boundary["content"][0]["text"])["truncated"]
    runtime = kb_app.state.runtime
    tokens = runtime.kb_bb_mcp.server.tokens
    monkeypatch.setattr(tokens, "_max_calls", 1)
    tokens.reset_run_calls(grant["activation_id"])
    await _call(client, fields, grant, code="first")
    spent = await _call(client, fields, grant, code="second")
    assert spent["isError"] and "Too many tool calls" in str(spent)
    assert received[-1] == "first"
    with runtime.kb.db.read() as connection:
        assert all(marker not in statement for statement in connection.iterdump())


@pytest.mark.parametrize("change", ["dispatch", "session", "timeout"])
async def test_calculation_never_publishes_after_a_turn_change(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, change: str,  # noqa: F811
) -> None:
    fields, grant = await _live(client, "codex", {"kind": "all"}, "late")
    started, stopped = asyncio.Event(), asyncio.Event()

    async def delayed(_source: str) -> dict[str, object]:
        started.set()
        try:
            await asyncio.sleep(30)
            return {"ok": True, "output": "OLD_RESULT", "truncated": False}
        finally:
            stopped.set()

    monkeypatch.setitem(sys.modules, MODULE, SimpleNamespace(calculate=delayed))
    if change == "timeout":
        monkeypatch.setattr("skaz.knowledge.mcp.bb_calculation._TIMEOUT_S", 0.3)
    task = asyncio.create_task(_mcp(client, grant["grant"], fields["thread_id"], "tools/call", {
        "name": NAME, "arguments": {"code": "first"},
    }))
    try:
        await asyncio.wait_for(started.wait(), 3)
        if change == "session":
            assert (await _control(client, "revoke", {
                **fields, "activation_id": grant["activation_id"],
            })).is_success
        if change != "timeout":
            sent = await _control(client, "activate", {
                **fields, "request_id": "grant" if change == "dispatch" else "new-grant",
                "dispatch_message_id": "turn-2",
            })
            assert sent.is_success
        result = await asyncio.wait_for(task, 2)
        assert stopped.is_set() and "OLD_RESULT" not in result.text
        if change == "session":
            assert result.status_code == 401
        else:
            assert result.json()["result"]["isError"]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_cancel_notification_is_bound_to_exact_grant_and_request(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    fields, grant = await _live(client, "codex", {"kind": "all"}, "cancel")
    other, another = await _live(client, "codex", {"kind": "all"}, "other")
    started, stopped = asyncio.Event(), asyncio.Event()

    async def waiting(_code: str) -> dict[str, object]:
        started.set()
        try:
            await asyncio.sleep(30)
            return {"ok": True, "output": "OLD_RESULT", "truncated": False}
        finally:
            stopped.set()

    async def cancel(identity: int | str, thread: str, token: str) -> int:
        response = await client.post(f"/kb/mcp/bb/{thread}", headers={"Authorization": f"Bearer {token}"},
                                     json={"jsonrpc": "2.0", "method": "notifications/cancelled",
                                           "params": {"requestId": identity}})
        return response.status_code

    monkeypatch.setitem(sys.modules, MODULE, SimpleNamespace(calculate=waiting))
    task = asyncio.create_task(_call(client, fields, grant, code="first"))
    try:
        await asyncio.wait_for(started.wait(), 3)
        assert await cancel(1, other["thread_id"], another["grant"]) == 202
        assert await cancel(1, fields["thread_id"], another["grant"]) == 401
        assert await cancel("1", fields["thread_id"], grant["grant"]) == 202
        assert not stopped.is_set()
        assert await cancel(1, fields["thread_id"], grant["grant"]) == 202
        result = await asyncio.wait_for(task, 2)
        assert result["isError"] and stopped.is_set() and "cancelled" in str(result).lower()
        assert await cancel(1, fields["thread_id"], grant["grant"]) == 202
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
