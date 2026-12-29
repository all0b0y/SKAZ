"""Deliver SKAZ account selections to its own OpenCode and Codex profiles.

OpenCode and Codex manage browser sessions themselves. We never open their sign-in
files. Only SKAZ's separate, replaceable key copies belong to this transaction.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import stat
import tempfile
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

from ...native_io import disk_call
from ..account_delivery import only_leaving, program_missing
from ..account_providers import PROVIDERS, Delivery, DeliveryError, local_models
from .opencode import OpenCodeEngine, ensure_private_folder, is_browser_login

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


_SKAZ_LABEL = re.compile(r"SKAZ-[0-9a-f]{15}")
_SAFE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
_KEPT = "OpenCode kept an older key. Remove it in OpenCode."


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
            if hasattr(os, "fchmod"):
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


def _owned_copy(path: Path) -> bytes | None:
    """Only read a regular file in this profile, never a linked file or a CLI sign-in store."""
    if path.resolve() != path:
        raise OSError("Redirected account file.")
    try:
        meta = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1:
        raise OSError("Unexpected tool file.")
    return path.read_bytes()


@dataclass(frozen=True)
class BrowserBinding:
    """Bind a SKAZ account to one opaque CLI credential id, without retaining names or tokens."""

    folder: Path
    account: Delivery

    @property
    def path(self) -> Path:
        return self.folder / f"browser-{self.account.provider}.id"

    def _digest(self, credential: str) -> bytes:
        return hashlib.sha256(f"{self.account.id}\0{credential}".encode()).hexdigest().encode()

    def matches(self, credential: str) -> bool:
        return _owned_copy(self.path) == self._digest(credential)

    def save(self, credential: str | None, undo: dict[Path, bytes | None]) -> None:
        old = _owned_copy(self.path)
        value = self._digest(credential) if credential is not None else None
        if old != value:
            _private_write(self.path, value)
            undo[self.path] = old


def _selection(items: list[Delivery]) -> dict[str, Delivery]:
    selected: dict[str, Delivery] = {}
    for item in items:
        selected.setdefault(_OPEN_CODE_IDS.get(item.provider, item.provider), item)
    return selected


def _targets(before: list[Delivery], after: list[Delivery], retry: str | None) -> set[str]:
    if retry is not None:
        return {_OPEN_CODE_IDS.get(retry, retry)}
    old, new = _selection(before), _selection(after)
    # Removing a browser assignment does not change any SKAZ key or provider override.
    return {name for name in old.keys() | new.keys() if old.get(name) != new.get(name)
            and (name in new or old[name].kind != "signin")}


def _opencode(
    data: Path, accounts: list[Delivery], models: dict[str, list[str]], targets: set[str],
) -> dict[Path, bytes | None]:
    ensure_private_folder(data / "agents" / "opencode")
    keys = _directory(data, "agents", "opencode", "keys")
    changes: dict[Path, bytes | None] = {}
    config_path = keys.parent / "accounts.json"
    previous = _owned_copy(config_path)
    config = json.loads(previous) if previous is not None else {}
    providers = config.get("provider", {}) if isinstance(config, dict) else None
    if not isinstance(providers, dict):
        raise ValueError
    for name in targets:
        providers.pop(name, None)
    for name, account in _selection(accounts).items():
        if name not in targets:
            continue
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
    if providers:
        config["provider"] = providers
    else:
        config.pop("provider", None)
    changes[config_path] = json.dumps(config, ensure_ascii=False).encode()
    for name in targets:
        changes.setdefault(keys / f"{name}.key", None)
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
    undo: dict[Path, bytes | None], targets: set[str],
) -> None:
    """Replace keys, then publish references, then remove superseded keys."""
    changes = _opencode(data, accounts, models, targets) if agent == "opencode" else _codex(data, accounts)
    for path, value in changes.items():
        old = _owned_copy(path)
        if old == value and (old is None or stat.S_IMODE(path.stat().st_mode) == 0o600):
            continue
        _private_write(path, value)
        undo[path] = old


async def codex_problems(runtime: Runtime, chosen: dict[str, Delivery]) -> dict[str, str]:
    """The browser store belongs to Codex. Only compare SKAZ's own API-key copy."""
    selected = chosen.get("openai")
    if selected is None:
        return {}
    path = runtime.config.data_dir.resolve() / "codex/account/key-profile/auth.json"
    try:
        raw = await disk_call(_owned_copy, path)
        if selected.kind == "signin" and raw is not None:
            return {"openai": "Codex still uses an API key instead of ChatGPT. Apply ChatGPT again."}
        if selected.kind == "key":
            if raw is None:
                return {"openai": "Codex is in browser mode. Apply the selected API key again."}
            if json.loads(raw) != {"OPENAI_API_KEY": selected.key} or not selected.key:
                return {"openai": "Codex has a different API key. Apply the selected key again."}
    except (OSError, ValueError):
        return {"openai": "Could not verify the Codex API key copy. Check the profile."}
    return {}


def _wanted(accounts: list[Delivery]) -> dict[str, tuple[str, str, str] | None]:
    """Per OpenCode provider: SKAZ's key as (credential id, label, key), or ``None`` for a sign-in first.

    The id changes with the key. The label names the SKAZ account only.
    """
    wanted: dict[str, tuple[str, str, str] | None] = {}
    for account in accounts:
        name = _OPEN_CODE_IDS.get(account.provider, account.provider)
        if name in wanted:
            continue
        if account.kind == "key" and account.key:
            mark = hashlib.sha256(f"{account.id}\0{account.key}".encode()).hexdigest()[:16]
            label = "SKAZ-" + hashlib.sha256(account.id.encode()).hexdigest()[:15]
            wanted[name] = ("cred_skaz" + mark, label, account.key)
        else:
            wanted[name] = None
    return wanted


def _stored(listed: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    """Stored credentials per provider, the active one first (as OpenCode lists them)."""
    result: dict[str, list[dict[str, Any]]] = {}
    for item in listed:
        name = item.get("id")
        if not isinstance(name, str) or not _SAFE_ID.fullmatch(name):
            continue
        records = item.get("connections")
        if not isinstance(records, list) or name in result:
            result[name] = [{}]  # an incomplete or duplicate provider is ambiguous
            continue
        result[name] = [row if isinstance(row, dict) else {} for row in records
                        if not isinstance(row, dict) or row.get("type") in (None, "credential")]
    return result


def _rows(stored: dict[str, list[dict[str, Any]]], name: str) -> list[dict[str, Any]]:
    """Never drop an unidentifiable active row and promote the next one in our view."""
    rows = stored.get(name, [])
    ids = [row.get("id") for row in rows]
    if any(not isinstance(i, str) or not _SAFE_ID.fullmatch(i) for i in ids) or len(set(ids)) != len(ids):
        raise DeliveryError("OpenCode could not identify one connection. Check this provider in OpenCode.")
    return rows


_Key = tuple[str, str, str]


def _owns(row: dict[str, Any], key: _Key) -> bool:
    return row["id"] == key[0] and row.get("label") == key[1] and row.get("method") == "key"


async def _import(engine: OpenCodeEngine, name: str, key: _Key) -> None:
    entry = {"id": key[0], "integrationID": name, "label": key[1], "active": True,
             "value": {"type": "key", "key": key[2]}}
    await engine.change_credentials("import", stdin=json.dumps([entry]).encode())


@dataclass
class _UndoCredentials:
    """Only undo commands we actually attempted, preserving the pre-existing selection."""

    active: dict[str, str] = field(default_factory=dict)
    imported: dict[str, _Key] = field(default_factory=dict, repr=False)
    retired: dict[str, _Key] = field(default_factory=dict, repr=False)

    async def restore(self, engine: OpenCodeEngine) -> None:
        if not self.imported and not self.active and not self.retired:
            return
        listed = await engine.connections()
        if listed is None:
            raise DeliveryError(_KEPT)
        current = _stored(listed)
        for name, key in self.retired.items():
            if not any(row["id"] == key[0] for row in _rows(current, name)):
                await _import(engine, name, key)
        for name, ident in self.active.items():
            if not _rows(current, name) or current[name][0]["id"] != ident:
                await engine.change_credentials("switch", name, ident)
        for name, key in self.imported.items():
            if any(_owns(row, key) for row in _rows(current, name)):
                await engine.change_credentials("logout", name, key[0])


async def reconcile_opencode(
    engine: OpenCodeEngine, before: list[Delivery], after: list[Delivery], *, retry: str | None = None,
    undo: _UndoCredentials | None = None,
) -> None:
    """Only retire a copy explicitly identified by this profile's previous delivery."""
    previous, wanted = _wanted(before), _wanted(after)
    changed = sorted(_targets(before, after, retry))
    if not changed:
        return
    listed = await engine.connections()
    if listed is None:
        return  # before v2 the configured key is enough
    stored = _stored(listed)
    rollback = undo or _UndoCredentials()
    active: dict[str, str] = {}
    for name in changed:
        rows = _rows(stored, name)
        old, want = previous.get(name), wanted.get(name)
        if want:
            if any(row["id"] == want[0] and not _owns(row, want) for row in rows):
                raise DeliveryError("OpenCode could not identify the selected key.")
            active[name] = want[0]
        elif name in wanted and name in {"openai", "github-copilot"}:
            sessions = [row["id"] for row in rows if is_browser_login(name, row.get("method"))]
            if len(sessions) > 1 or (not sessions and (old or rows or retry)):
                raise DeliveryError("Choose one browser sign-in in OpenCode first.")
            if sessions:
                active[name] = sessions[0]
    for name in changed:
        rows = stored.get(name, [])
        old, want = previous.get(name), wanted.get(name)
        if name in active and (not rows or rows[0]["id"] != active[name]):
            if rows:
                rollback.active[name] = rows[0]["id"]
            if want and not any(_owns(row, want) for row in rows):
                rollback.imported[name] = want
                await _import(engine, name, want)
            await engine.change_credentials("switch", name, active[name])
        if old and old != want and any(_owns(row, old) for row in rows):
            rollback.retired[name] = old
            if rows[0]["id"] == old[0]:
                rollback.active[name] = rows[0]["id"]
            await engine.change_credentials("logout", name, old[0])
    if not rollback.retired and not active:
        return
    updated = await engine.connections()
    if updated is None:
        raise DeliveryError("Could not confirm the selected OpenCode account.")
    current = _stored(updated)
    for name, ident in active.items():
        rows = _rows(current, name)
        key = wanted.get(name)
        if not rows or rows[0]["id"] != ident or (key and not _owns(rows[0], key)):
            raise DeliveryError("OpenCode did not switch to the selected account.")
    if any(row["id"] == key[0] for name, key in rollback.retired.items() for row in _rows(current, name)):
        raise DeliveryError(_KEPT)


async def _bind_opencode(
    engine: OpenCodeEngine, before: list[Delivery], after: list[Delivery], retry: str | None,
    undo: dict[Path, bytes | None],
) -> None:
    adding = [a for a in after if a.kind == "signin" and (a not in before or a.provider == retry)]
    if not adding:
        return
    listed = await engine.connections()
    if listed is None:
        return
    stored = _stored(listed)
    for item in adding:
        name = _OPEN_CODE_IDS[item.provider]
        sessions = [r["id"] for r in _rows(stored, name) if is_browser_login(name, r.get("method"))]
        if len(sessions) > 1:
            raise DeliveryError("Choose one browser sign-in in OpenCode first.")
        if sessions:
            BrowserBinding(engine.root, item).save(sessions[0], undo)


async def _logout(runtime: Runtime, agent: _Tool, item: Delivery, *, offline: bool = False) -> None:
    if agent == "codex":
        if not offline:
            await runtime.codex_connection.logout()
    else:
        engine = runtime.kb_agents.registry.engines["opencode"]
        if not isinstance(engine, OpenCodeEngine):
            raise DeliveryError("OpenCode is unavailable. Could not sign out.")
        name = _OPEN_CODE_IDS[item.provider]
        listed = await engine.connections()
        if listed is None:
            if not offline:
                await engine.logout_provider(name)
            return
        rows = _rows(_stored(listed), name)
        logins = [r["id"] for r in rows if is_browser_login(name, r.get("method"))]
        if not logins:
            return
        if len(logins) != 1 or not BrowserBinding(engine.root, item).matches(logins[0]):
            raise DeliveryError("OpenCode has a different sign-in. Disconnect without signing out.")
        await engine.change_credentials("logout", name, logins[0])
        updated = await engine.connections()
        if updated is None or any(r["id"] == logins[0] for r in _rows(_stored(updated), name)):
            raise DeliveryError("OpenCode did not remove its sign-in.")


async def remove_opencode(
    runtime: Runtime, provider_id: str, owned: list[Delivery], *, foreign: bool,
) -> None:
    """Remove entries of one provider from SKAZ's OpenCode folder, keeping the accounts SKAZ still uses."""
    engine = runtime.kb_agents.registry.engines.get("opencode")
    if not isinstance(engine, OpenCodeEngine):
        raise DeliveryError("OpenCode is not installed.")
    name = _OPEN_CODE_IDS.get(provider_id, provider_id)
    browser = PROVIDERS[provider_id].kind == "signin"
    keys = [key for key in _wanted(owned).values() if key]
    bindings = [BrowserBinding(engine.root, item) for item in owned if item.kind == "signin"]

    def ours(row: dict[str, Any]) -> bool:
        return (row.get("method") == "key" and str(row["id"]).startswith("cred_skaz")
                and _SKAZ_LABEL.fullmatch(str(row.get("label") or "")) is not None)

    def unwanted(listed: list[dict[str, Any]]) -> list[str]:
        rows = _rows(_stored(listed), name)
        if browser:
            return [row["id"] for row in rows if is_browser_login(name, row.get("method"))
                    and not any(binding.matches(row["id"]) for binding in bindings)]
        return [row["id"] for row in rows if row.get("method") == "key" and (
            not ours(row) if foreign else ours(row) and not any(_owns(row, key) for key in keys))]

    try:
        listed = await engine.connections()
        if listed is None:
            if not browser or engine._locate("opencode") is None:
                raise DeliveryError("Update OpenCode to remove its accounts from SKAZ.")
            await engine.logout_provider(name)
        else:
            found = unwanted(listed)
            for ident in found:
                await engine.change_credentials("logout", name, ident)
            if found and unwanted(await engine.connections() or []):
                raise DeliveryError("OpenCode kept this account. Try again.")
    except DeliveryError:
        raise
    except Exception:
        raise DeliveryError("OpenCode could not remove this account. Try again.") from None
    runtime.kb_agents.registry.forget("opencode")
    engine.reset_cache()


async def sync_tool(runtime: Runtime, agent: str, before: list[Delivery], after: list[Delivery],
                    *, retry: str | None = None, logout: bool = True) -> None:
    if agent not in ("opencode", "codex"):
        raise DeliveryError("Unknown account destination.")
    tool = cast(_Tool, agent)
    name = _NAMES[tool]
    data = runtime.config.data_dir
    removed = [a for a in before if a.kind == "signin" and a not in after]
    if logout and len(removed) > 1:
        raise DeliveryError("Choose one sign-in to remove at a time.")
    offline = retry is None and only_leaving(before, after) and program_missing(runtime, tool)
    undo: dict[Path, bytes | None] = {}
    credentials = _UndoCredentials()
    applied = stored = False
    engine = None
    try:
        models: dict[str, list[str]] = {}
        targets = _targets(before, after, retry)
        if retry is not None and retry not in {a.provider for a in after}:
            raise ValueError
        for account in (*before, *after):
            provider = PROVIDERS.get(account.provider)
            if not provider or tool not in provider.agents or provider.kind != account.kind:
                raise ValueError
        for slot, account in _selection(after).items():
            if slot in targets and tool == "opencode" and account.kind == "local" and account.base_url:
                models[account.id] = await local_models(runtime.http, account.provider, account.base_url)
        if targets:
            await disk_call(_apply, data, tool, after, models, undo, targets)
        engine = runtime.kb_agents.registry.engines.get("opencode")
        if tool == "opencode" and isinstance(engine, OpenCodeEngine):
            stored = True
            engine.reset_cache()
            await _bind_opencode(engine, before, after, retry, undo)
            # If the vault is unavailable, a checked profile copy can still identify the old CLI row.
            prior = []
            for row in before:
                slot = _OPEN_CODE_IDS.get(row.provider, row.provider)
                if row.kind == "key" and not row.key and slot in targets:
                    old = undo.get(engine.root / "keys" / f"{slot}.key")
                    if old:
                        row = replace(row, key=old.decode())
                prior.append(row)
            await reconcile_opencode(engine, prior, after, retry=retry, undo=credentials)
        applied = True
        for item in removed:
            if logout:
                await _logout(runtime, tool, item, offline=offline)
            if tool == "opencode" and isinstance(engine, OpenCodeEngine):
                BrowserBinding(engine.root, item).save(None, undo)
    except (Exception, asyncio.CancelledError) as error:
        # disk_call drains a write before forwarding cancellation to us.
        if undo:
            try:
                await disk_call(_restore, undo)
            except Exception:
                raise DeliveryError(f"Could not restore the previous {name} account files.") from None
        if stored and isinstance(engine, OpenCodeEngine):
            try:
                await credentials.restore(engine)
            except Exception:
                raise DeliveryError(
                    "Could not restore the previous OpenCode keys. Check them in OpenCode.") from None
        if isinstance(error, (DeliveryError, asyncio.CancelledError)):
            raise
        if stored and not applied:
            raise DeliveryError(
                "OpenCode could not save the key from SKAZ. Check OpenCode and try again.") from None
        if applied:
            raise DeliveryError(f"Could not sign out of {name}. Try again.") from None
        raise DeliveryError(f"Could not update or remove the {name} account files. Try again.") from None
    registry = runtime.kb_agents.registry
    registry.forget(tool)
    reset = getattr(registry.engines.get(tool), "reset_cache", None)
    if callable(reset):
        reset()


def _opencode_copy_problem(engine: OpenCodeEngine, item: Delivery, current: dict[str, Any]) -> str:
    name = _OPEN_CODE_IDS.get(item.provider, item.provider)
    path = engine.root / "keys" / f"{name}.key"
    if item.kind == "signin":
        return "OpenCode still has a key override. Apply the sign-in again." if name in current else ""
    if item.kind == "local":
        base = (item.base_url or "").rstrip("/")
        address = base if base.endswith("/v1") else base + "/v1"
        if current.get(name, {}).get("options", {}).get("baseURL") != address:
            return "OpenCode has a different local address. Apply the selected address again."
    elif current.get(name) != {"options": {"apiKey": "{file:" + path.as_posix() + "}"}}:
        return "OpenCode is not configured for the selected SKAZ key. Apply it again."
    elif not item.key or _owned_copy(path) != item.key.encode():
        return "OpenCode has a different or missing key copy. Apply the selected key again."
    return ""


def _provider_names(names: list[str]) -> list[str]:
    aliases: dict[str, str] = {}
    for provider in PROVIDERS.values():
        if "opencode" in provider.agents:
            for name in (provider.id, provider.label, _OPEN_CODE_IDS.get(provider.id, provider.id)):
                aliases.setdefault(name.casefold(), provider.id)
    return [aliases[name.casefold()] for name in names if name.casefold() in aliases]


async def opencode_problems(runtime: Runtime, chosen: dict[str, Delivery]) -> dict[str, str]:
    """Verify each SKAZ-owned override and the CLI's active metadata without applying changes."""
    engine = runtime.kb_agents.registry.engines.get("opencode")
    if not isinstance(engine, OpenCodeEngine) or not chosen:
        return {}
    if not engine.root.is_dir():
        return dict.fromkeys(chosen, "The selected OpenCode profile is unavailable. Apply it again.")
    problems: dict[str, str] = {}
    try:
        current = await disk_call(engine._managed_providers)
    except OSError:
        return dict.fromkeys(chosen, "OpenCode could not read its SKAZ account settings.")
    try:
        remote = any(a.kind != "local" for a in chosen.values())
        listed = await engine.connections() if remote else None
        if remote and listed is None:
            # v1 can report a stored provider, but cannot establish which key wins.
            legacy = _provider_names(list(await engine.stored_credentials()))
            for slot, account in chosen.items():
                if account.kind != "local" and engine._locate("opencode") is None:
                    problems[slot] = "OpenCode is unavailable. Check the installation."
                elif account.kind == "key" and account.provider in legacy:
                    problems[slot] = "OpenCode has a separate connection. Choose one account in OpenCode."
        stored = _stored(listed or [])
    except (OSError, ValueError, TimeoutError):
        listed, stored = None, {}
        problems.update({slot: "Could not verify the selected OpenCode connection."
                         for slot, item in chosen.items() if item.kind != "local"})
    expected = _wanted(list(chosen.values()))
    for slot, item in chosen.items():
        name = _OPEN_CODE_IDS.get(item.provider, item.provider)
        key = expected.get(name)
        try:
            rows = _rows(stored, name)
            problem = await disk_call(_opencode_copy_problem, engine, item, current)
            if problem:
                problems[slot] = problem
            elif key and listed is not None and (not rows or not _owns(rows[0], key)):
                if not rows:
                    problems[slot] = "The selected key is missing in OpenCode. Apply it again."
                elif is_browser_login(name, rows[0].get("method")):
                    problems[slot] = "OpenCode uses a browser sign-in. Apply the selected API key again."
                else:
                    problems[slot] = "OpenCode uses a different key. Apply the selected key again."
            elif item.kind == "signin":
                sessions = [r for r in rows if is_browser_login(name, r.get("method"))]
                if len(sessions) != 1:
                    problems[slot] = "OpenCode needs one verified browser sign-in for this provider."
                elif sessions[0] != rows[0]:
                    problems[slot] = "OpenCode is using a key instead of the selected sign-in."
                elif not BrowserBinding(engine.root, item).matches(sessions[0]["id"]):
                    problems[slot] = "OpenCode has an unconfirmed browser sign-in. Choose it again."
        except DeliveryError as error:
            problems[slot] = str(error)
        except (AttributeError, OSError):
            problems[slot] = "Could not verify the selected OpenCode account files."
    return problems


async def opencode_external(runtime: Runtime) -> list[str]:
    """Read only names from OpenCode's credential list, never credentials or key files."""
    engine = runtime.kb_agents.registry.engines.get("opencode")
    if not isinstance(engine, OpenCodeEngine) or not (engine.data_home / "opencode").is_dir():
        return []
    try:
        listed = await engine.connections()
        if listed is None:
            names = list(await engine.stored_credentials(account_names=True))
        else:
            names = []
            for name, rows in _stored(listed).items():
                for row in rows:
                    if (row.get("method") == "key" and str(row.get("id", "")).startswith("cred_skaz")
                            and _SKAZ_LABEL.fullmatch(str(row.get("label") or ""))):
                        continue  # SKAZ's own key, shown as the SKAZ account
                    browser = name == "openai" and is_browser_login(name, row.get("method"))
                    names.append("chatgpt" if browser else name)
    except (OSError, TimeoutError, ValueError):
        return []
    return _provider_names(names)
