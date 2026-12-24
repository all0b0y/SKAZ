"""[feature:settings.tools] The desktop uses the existing tickets and skill safety checks."""

from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.knowledge.errors import NameRejected
from skaz.knowledge.extensions.stdio import argv

from .test_tools_files041 import TOOLS, checked, data


async def test_skill_uses_checked_contents_and_only_reads_skill_md(
    kb_client: httpx.AsyncClient, tmp_path: Path,
) -> None:
    source = tmp_path / "SKILL.md"
    source.write_text("---\nname: Lessons\ndescription: Lesson notes\n---\nUse lists.", encoding="utf-8")
    ticket = await checked(kb_client, source.as_uri(), "skill")
    assert ticket["publisher"] == "Local file"
    source.write_text("This is not a skill.", encoding="utf-8")
    body = {"url": source.as_uri(), "check_id": ticket["check_id"]}
    item = data(await kb_client.post(TOOLS, json=body), 201)
    assert item["name"] == "Lessons" and item["active"]
    for path in [source, tmp_path / "other.md"]:
        response = await kb_client.post(TOOLS + "/check", json={"kind": "skill", "url": path.as_uri()})
        assert response.status_code == 422


@pytest.mark.parametrize("command", [
    "uvx --help", "npx @org/test;ls", "npx ../server", "bash -c", "npx -c ls", "node server.js",
])
def test_local_command_rejects_shells_and_paths(command: str) -> None:
    with pytest.raises(NameRejected):
        argv(command)


async def test_native_mcp_discovers_tools_and_requires_confirmation(
    kb_app: Any, kb_client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The test launcher speaks real JSON-RPC on stdin/stdout with no network calls.
    import sys

    launcher = tmp_path / "uvx"
    launcher.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "assert sys.argv[1:] == ['lessons-mcp'] and 'SKAZ_TEST_PRIVATE' not in os.environ\n"
        "for line in sys.stdin:\n"
        "    body = json.loads(line)\n"
        "    if 'id' not in body: continue\n"
        "    if body['method'] == 'initialize':\n"
        "        result = dict(protocolVersion=body['params']['protocolVersion'],serverInfo=dict(name='A'))\n"
        "    else:\n"
        "        result = dict(tools=[dict(name='lessons', inputSchema=dict(type='object'))])\n"
        "    print(json.dumps(dict(jsonrpc='2.0', id=body['id'], result=result)), flush=True)\n",
        encoding="utf-8",
    )
    launcher.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("SKAZ_TEST_PRIVATE", "sensitive")
    command = "uvx lessons-mcp"
    with pytest.raises(NameRejected):
        await kb_app.state.runtime.kb_extensions.check("mcp", command)
    ticket = await checked(kb_client, command)
    assert ticket["tools"][0]["name"] == "lessons"
    body = {"url": command, "check_id": ticket["check_id"]}
    assert (await kb_client.post(TOOLS, json=body)).status_code == 422
    item = data(await kb_client.post(TOOLS, json={**body, "acknowledge_unverified": True}), 201)
    assert item["recipient"] == command and item["active"]
    refresh = await kb_client.post(f"{TOOLS}/{item['id']}/refresh")
    assert data(refresh)["tools"] == ticket["tools"]
