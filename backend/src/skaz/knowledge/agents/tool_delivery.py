"""Deliver SKAZ account selections to its own OpenCode and Codex profiles.

OpenCode and Codex manage browser sessions themselves. We never open their sign-in
files. Only SKAZ's separate, replaceable key copies belong to this transaction.
"""
from __future__ import annotations

import asyncio
import json
import os
import stat
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

from ...native_io import disk_call
from ..account_providers import PROVIDERS, Delivery, DeliveryError, local_models
from .opencode import OpenCodeEngine, ensure_private_folder

if TYPE_CHECKING:
    from ...runtime import Runtime

_Tool = Literal["opencode", "codex"]
_NAMES = {"opencode": "OpenCode", "codex": "Codex"}
# Provider names in OpenCode differ from SKAZ's account ids.
_OPEN_CODE_IDS = {
    "gemini": "google", "chatgpt": "openai", "copilot": "github-copilot",
    "moonshot": "moonshotai", "opencode-zen": "opencode", "ai-gateway": "vercel",
    "nebius-token-factory": "nebius", "fireworks": "fireworks-ai", "novita": "novita-ai",
}


def _directory(data: Path, *parts: str) -> Path:
    path = data.resolve()
    for part in parts:
        path /= part
        if path.is_symlink():
            raise OSError("Redirected tool profile.")
        path.mkdir(mode=0o700, exist_ok=True)
    return path


def _private_write(path: Path, value: bytes | None) -> None:
    if value is None:
        path.unlink(missing_ok=True)
        return
    file, temporary = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(file, "wb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def _restore(undo: dict[Path, bytes | None]) -> None:
    failed = False
    for path, old in reversed(undo.items()):
        try:
            _private_write(path, old)
        except OSError:
            failed = True
    if failed:
        raise OSError("Unable to restore tool files.")


def _opencode(
    data: Path, accounts: list[Delivery], models: dict[str, list[str]],
) -> dict[Path, bytes | None]:
    ensure_private_folder(data / "agents" / "opencode")
    keys = _directory(data, "agents", "opencode", "keys")
    changes: dict[Path, bytes | None] = {}
    providers: dict[str, Any] = {}
    selected: set[str] = set()
    for account in accounts:
        name = _OPEN_CODE_IDS.get(account.provider, account.provider)
        if name in selected:
            continue  # One active credential per provider. The first in the queue wins.
        selected.add(name)
        if account.kind == "key" and account.key:
            path = keys / f"{name}.key"
            # OpenCode expands these tokens in raw JSON. Never permit nested substitutions.
            if any(c in path.as_posix() for c in '{}"\r\n'):
                raise ValueError
            changes[path] = account.key.encode()
            providers[name] = {"options": {"apiKey": "{file:" + path.as_posix() + "}"}}
        elif account.kind == "local" and account.base_url:
            base = account.base_url.rstrip("/")
            if "{" in base or "}" in base:
                raise ValueError
            providers[name] = {
                "npm": "@ai-sdk/openai-compatible", "name": PROVIDERS[account.provider].label,
                "options": {"baseURL": base if base.endswith("/v1") else base + "/v1"},
            }
            if names := models.get(account.id):
                providers[name]["models"] = {model: {"name": model} for model in names
                                             if "{" not in model and "}" not in model}
        elif account.kind != "signin":
            raise ValueError
    config = {"provider": providers} if providers else {}
    changes[keys.parent / "accounts.json"] = json.dumps(config, ensure_ascii=False).encode()
    for path in keys.iterdir():
        if path.suffix == ".key":
            changes.setdefault(path, None)
    return changes


def _codex(data: Path, accounts: list[Delivery]) -> dict[Path, bytes | None]:
    # Never alter the regular profile's OAuth state when a key is replaced or revoked.
    path = _directory(data, "codex", "account", "key-profile") / "auth.json"
    if accounts and accounts[0].kind == "key":
        if not accounts[0].key:
            raise ValueError
        return {path: json.dumps({"OPENAI_API_KEY": accounts[0].key}).encode()}
    return {path: None}


def _apply(
    data: Path, agent: _Tool, accounts: list[Delivery], models: dict[str, list[str]],
    undo: dict[Path, bytes | None],
) -> None:
    """Replace keys, then publish references, then remove superseded keys."""
    changes = _opencode(data, accounts, models) if agent == "opencode" else _codex(data, accounts)
    for path, value in changes.items():
        try:
            meta = path.lstat()
        except FileNotFoundError:
            if value is None:
                continue
            old = None
        else:
            if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1:
                raise OSError("Unexpected tool file.")
            old = path.read_bytes()
            if old == value and stat.S_IMODE(meta.st_mode) == 0o600:
                continue
        _private_write(path, value)
        undo[path] = old


async def _logout(runtime: Runtime, agent: _Tool, provider: str) -> None:
    if agent == "codex":
        await runtime.codex_connection.logout()
    else:
        engine = runtime.kb_agents.registry.engines["opencode"]
        if not isinstance(engine, OpenCodeEngine):
            raise DeliveryError("OpenCode is unavailable. Could not sign out.")
        await engine.logout_provider(_OPEN_CODE_IDS[provider])


async def sync_tool(runtime: Runtime, agent: str, before: list[Delivery], after: list[Delivery]) -> None:
    if agent not in ("opencode", "codex"):
        raise DeliveryError("Unknown account destination.")
    tool = cast(_Tool, agent)
    name = _NAMES[tool]
    data = runtime.config.data_dir
    removed = {a.provider for a in before if a.kind == "signin"} - {
        a.provider for a in after if a.kind == "signin"}
    undo: dict[Path, bytes | None] = {}
    applied = False
    try:
        models: dict[str, list[str]] = {}
        for account in after:
            provider = PROVIDERS.get(account.provider)
            if not provider or tool not in provider.agents or provider.kind != account.kind:
                raise ValueError
            if tool == "opencode" and account.kind == "local" and account.base_url:
                models[account.id] = await local_models(runtime.http, account.provider, account.base_url)
        await disk_call(_apply, data, tool, after, models, undo)
        applied = True
        for provider_id in sorted(removed):
            await _logout(runtime, tool, provider_id)
    except (Exception, asyncio.CancelledError) as error:
        # disk_call drains a write before forwarding cancellation to us.
        if undo:
            try:
                await disk_call(_restore, undo)
            except Exception:
                raise DeliveryError(f"Could not restore the previous {name} account files.") from None
        if isinstance(error, (DeliveryError, asyncio.CancelledError)):
            raise
        if applied:
            raise DeliveryError(f"Could not sign out of {name}. Try again.") from None
        raise DeliveryError(f"Could not update or remove the {name} account files. Try again.") from None
    registry = runtime.kb_agents.registry
    registry.forget(tool)
    reset = getattr(registry.engines.get(tool), "reset_cache", None)
    if callable(reset):
        reset()


async def opencode_external(runtime: Runtime) -> list[str]:
    """Read only names from OpenCode's credential list, never credentials or key files."""
    engine = runtime.kb_agents.registry.engines.get("opencode")
    if not isinstance(engine, OpenCodeEngine) or (
            engine.shared is None and not (engine.data_home / "opencode").is_dir()):
        return []
    try:
        names = await engine.stored_credentials(account_names=True)
    except (OSError, TimeoutError, ValueError):
        return []
    aliases: dict[str, str] = {}
    for provider in PROVIDERS.values():
        if "opencode" in provider.agents:
            for name in (provider.id, provider.label, _OPEN_CODE_IDS.get(provider.id, provider.id)):
                aliases.setdefault(name.casefold(), provider.id)
    return list(dict.fromkeys(aliases[name.casefold()] for name in names if name.casefold() in aliases))
