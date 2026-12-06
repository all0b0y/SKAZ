"""Display-only installation instructions at the real SKAZ catalog and selection routes."""
from __future__ import annotations

import asyncio
import platform
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any, Never

import httpx
import pytest
from fastapi import FastAPI

from skaz.knowledge.install.terminal import TerminalLauncher
from tests.knowledge.test_local_acp_catalog import kb_app as kb_app

# Expected bytes and official docs are the acceptance data, not the backend's mapping.
HINTS = {
    "pi": (b"curl -fsSL https://pi.dev/install.sh | sh", "https://docs.pi.dev/latest/quickstart"),
    "cursor": (b"curl https://cursor.com/install -fsS | bash",
               "https://docs.grok.com/build/agents-window/help/ai-features/self-hosted-machines"),
    "omp": (b"curl -fsSL https://omp.sh/install | sh", "https://github.com/can1357/oh-my-pi#install"),
    "grok": (b"curl -fsSL https://x.ai/cli/unified/install.sh | bash", "https://docs.grok.com/build/overview"),
}
BUILT_INS = {
    "codex": ("curl -fsSL https://chatgpt.com/codex/install.sh | sh",
              "https://developers.openai.com/codex/cli", "2026-10-15"),
    "claude_code": ("curl -fsSL https://claude.ai/install.sh | bash",
                    "https://code.claude.com/docs/en/setup", "2026-10-15"),
    "hermes": ("curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
               "https://hermes-agent.nousresearch.com/docs/getting-started/installation", "2026-10-15"),
    "opencode": ("curl -fsSL https://opencode.ai/install | bash", "https://opencode.ai/docs/", "2026-10-21"),
}


@pytest.fixture(autouse=True)
def no_effects(kb_app: FastAPI, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    attempts: list[str] = []

    def forbidden(*args: object, **kwargs: object) -> Never:
        attempts.append("process, install, sign-in or outbound request")
        raise AssertionError(attempts[-1])

    runtime = kb_app.state.runtime
    monkeypatch.setattr(subprocess, "Popen", forbidden)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", forbidden)
    monkeypatch.setattr(asyncio, "create_subprocess_shell", forbidden)
    monkeypatch.setattr(TerminalLauncher, "open_steps", forbidden)
    monkeypatch.setattr(runtime.http, "send", forbidden)
    monkeypatch.setattr(runtime.kb_agents.installs, "start", forbidden)
    monkeypatch.setattr(runtime.kb_agents.registry, "login", forbidden)
    yield
    assert not attempts, attempts  # also fails if an adapter swallowed the sentinel


def host(monkeypatch: pytest.MonkeyPatch, os_name: str, architecture: str) -> None:
    monkeypatch.setattr(sys, "platform", os_name)
    monkeypatch.setattr(platform, "machine", lambda: architecture)


def rows(response: httpx.Response) -> dict[str, dict[str, Any]]:
    response.raise_for_status()
    return {row["id"]: row for row in response.json()["agents"]}


async def selected(client: httpx.AsyncClient, engine: str) -> dict[str, Any]:
    result = await client.put("/kb/agents/default", json={"engine": engine})
    catalog = rows(result)
    assert result.json()["default"] == engine
    return catalog[engine]


def still_unavailable(row: dict[str, Any]) -> None:
    assert (row["state"], row["action"]) == ("unavailable", "check")
    assert row["installed"] is row["signed_in"] is False
    assert row["install"] is row["install_task"] is None
    assert "approved ACP command" in row["reason"]


async def test_curated_install_text_is_copy_only_on_apple_silicon(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    host(monkeypatch, "darwin", "arm64")
    catalog = rows(await kb_client.get("/kb/agents"))
    for engine, (command, source) in HINTS.items():
        choice = await selected(kb_client, engine)
        checked = (await kb_client.post(f"/kb/agents/{engine}/check")).raise_for_status().json()
        for path, row in (("catalog", catalog[engine]), ("selection", choice), ("check", checked)):
            still_unavailable(row)
            hint = row.get("manual_install")
            assert hint is not None, (path, engine)
            assert (hint["platform"], hint["architecture"]) == ("darwin", "arm64")
            assert hint["docs_url"] == source and hint["checked_on"] == "2026-12-03"
            assert hint["command"].encode("utf-8") == command
            assert "run it yourself in Terminal" in hint["message"]
            assert "does not register it in SKAZ" in hint["message"]


@pytest.mark.parametrize(("os_name", "architecture"), [
    ("unknown-os", "arm64"), ("linux", "arm64"), ("darwin", "x86_64"), ("darwin", ""),
])
async def test_unsupported_host_gets_the_limitation_instead_of_a_command(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, os_name: str, architecture: str,
) -> None:
    host(monkeypatch, os_name, architecture)
    catalog = rows(await kb_client.get("/kb/agents"))
    for engine in HINTS:
        for row in (catalog[engine], await selected(kb_client, engine)):
            still_unavailable(row)
            hint = row.get("manual_install")
            assert hint is not None, engine
            assert (hint["platform"], hint["architecture"]) == ("darwin", "arm64")
            assert hint["command"] is None
            assert "No installation command has been verified for this platform" in hint["message"]
            assert "macOS" in hint["message"] and "arm64" in hint["message"]


async def test_built_in_options_stay_separate_and_no_install_or_login_is_added(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    host(monkeypatch, "darwin", "arm64")
    catalog = rows(await kb_client.get("/kb/agents"))
    assert set(catalog) == set(BUILT_INS) | set(HINTS)
    for engine, (command, source, checked_on) in BUILT_INS.items():
        view = catalog[engine]
        assert view["install"] == {"manual_command": command, "docs_url": source, "checked_on": checked_on}
        assert "manual_install" not in view
    for engine in HINTS:
        for route, payload in (("install", {"action": "install"}), ("login", {"consent": True})):
            response = await kb_client.post(f"/kb/agents/{engine}/{route}", json=payload)
            assert response.status_code == 422, (engine, route, response.text)
        still_unavailable(await selected(kb_client, engine))


async def test_a_named_slot_uses_the_separate_explicit_acp_registration(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    host(monkeypatch, "darwin", "arm64")
    # Header-only, non-runnable fixture. This checks registration, not a harness launch.
    binary = tmp_path / "fixture-acp"
    binary.write_bytes(bytes.fromhex("cffaedfe"))
    binary.chmod(0o700)
    payload = {"name": "Pi", "slot": "pi", "executable": str(binary), "arguments": ["literal argument"]}
    still_unavailable(await selected(kb_client, "pi"))
    assert (await kb_client.post("/kb/agents/acp", json=payload)).status_code == 422
    installer_as_path = {**payload, "executable": HINTS["pi"][0].decode(), "confirm_local_execution": True}
    denied = await kb_client.post("/kb/agents/acp", json=installer_as_path)
    assert denied.status_code == 422 and "absolute executable path" in denied.text
    still_unavailable(await selected(kb_client, "pi"))

    accepted = await kb_client.post("/kb/agents/acp", json={**payload, "confirm_local_execution": True})
    assert accepted.status_code == 201, accepted.text
    for row in (accepted.json(), await selected(kb_client, "pi")):
        assert row["id"] == "pi" and row["installed"] is True and row["signed_in"] is False
        assert row["install"] is None and "manual_install" not in row

    assert (await kb_client.delete("/kb/agents/acp/pi")).status_code == 204
    row = await selected(kb_client, "pi")
    still_unavailable(row)
    assert row["manual_install"]["command"].encode() == HINTS["pi"][0]
