"""Check only the CLI's account metadata in this SKAZ profile. Never read sign-in files."""
from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING

from ..gateways import codex_locate
from .account_models import AccountAgent
from .agents.hermes import HermesEngine
from .agents.hermes_providers import parse_auth_list
from .agents.opencode import OpenCodeEngine, is_browser_login
from .agents.runtime_mode import bb_desktop_mode
from .install.system import run_capture

if TYPE_CHECKING:
    from ..runtime import Runtime


async def _codex(runtime: Runtime) -> bool | None:
    connection = runtime.codex_connection
    root = runtime.config.data_dir.resolve() / "codex" / "account"
    if connection.root.resolve() != root or any(
        (root / part).is_symlink() for part in ("home", "profile", "work", "tmp")
    ):
        return None
    location = (connection.locate() if bb_desktop_mode()
                else connection.location or codex_locate.locate_codex())
    if location is None:
        return None
    # Explicit browser profile even when another OpenAI API key is first in the queue.
    env = connection.environment(browser=True)
    env["PATH"] = location.child_path()
    result = await run_capture([location.binary, "login", "status"], env=env, cwd=connection.cwd, timeout=12)
    status = (result.stdout + "\n" + result.stderr).strip().casefold()
    if result.returncode == 0 and status == "logged in using chatgpt":
        return True
    if status == "not logged in" and result.returncode in (0, 1):
        return False
    return None


async def _hermes(engine: HermesEngine, provider: str) -> bool | None:
    name = "openai-codex" if provider == "chatgpt" else "nous"
    result = await engine.cli("auth", "list", name, timeout=12)
    if result.returncode:
        return None
    pools = [pool for pool in parse_auth_list(result.stdout) if pool.id == name]
    header = re.search(rf"^{name} \((\d+) credentials?\):$", result.stdout, re.M)
    if len(pools) != 1 or not header or len(pools[0].credentials) != int(header[1]):
        return None
    # Several sign-ins can stay in this folder. Delivery checks the one SKAZ confirmed.
    return any(item.auth_type == "oauth" and not (item.detail or "").startswith("auth failed")
               for item in pools[0].credentials)


def _opencode_status(text: str, provider: str) -> bool | None:
    rows = json.loads(text)
    if not isinstance(rows, list):
        return None
    name = "openai" if provider == "chatgpt" else "github-copilot"
    logins = 0
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str):
            return None
        if row["id"] != name:
            continue
        connections = row.get("connections")
        if not isinstance(connections, list):
            return None
        for entry in connections:
            if not isinstance(entry, dict) or not isinstance(entry.get("type"), str):
                return None
            if entry["type"] != "credential":
                continue
            method = entry.get("method")
            if is_browser_login(name, method):
                logins += 1
            elif method not in ("api", "api_key", "key"):
                return None
    return None if logins > 1 else bool(logins)


async def signin_state(runtime: Runtime, agent: AccountAgent, provider: str) -> bool | None:
    """None means unavailable or ambiguous. Never forward raw command output or errors."""
    try:
        if agent == "codex":
            return await _codex(runtime)
        engine = runtime.kb_agents.registry.engines.get(agent)
        root = runtime.config.data_dir.resolve() / "agents"
        if isinstance(engine, HermesEngine) and engine.home.resolve() == root / "hermes-home":
            return await _hermes(engine, provider)
        if isinstance(engine, OpenCodeEngine) and engine.root.resolve() == root / "opencode":
            located = engine._locate("opencode")
            if located is not None:
                result = await run_capture(
                    [str(located.binary), "auth", "list", "--format", "json", "--standalone"],
                    env=engine.environment(located), cwd=engine.home, timeout=12,
                )
                if result.returncode == 0:
                    return _opencode_status(result.stdout, provider)
    except Exception:
        return None
    return None
