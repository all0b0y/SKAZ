"""Share SKAZ keys with this profile's Hermes. Only Hermes reads or writes its credential store."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import tempfile
from collections import Counter
from pathlib import Path
from typing import TYPE_CHECKING
from weakref import WeakKeyDictionary

from ..account_delivery import only_leaving
from ..account_providers import PROVIDERS, Delivery, DeliveryError, first_local_model
from .hermes import HermesEngine
from .hermes_launchers import install_root
from .hermes_providers import SAFE_CREDENTIAL, Credential, parse_auth_list
from .model_prefs import ModelPrefs, hermes_provider
from .tool_delivery import BrowserBinding, _restore

if TYPE_CHECKING:
    from ...runtime import Runtime

_ALIASES = {"openai": "openai-api", "moonshot": "kimi-coding", "chatgpt": "openai-codex"}
_MANAGED = re.compile(r"SKAZ-[0-9a-f]{15}")
_ERROR = "Hermes could not update its accounts. Check the installation and try again."
_ROLLBACK = "Hermes could not restore its previous accounts. Check the copies in Hermes."
_Keys = dict[tuple[str, str], tuple[Delivery, int]]
_Stamp = tuple[tuple[int, int, int] | None, ...]
_metadata: WeakKeyDictionary[HermesEngine, tuple[_Stamp, list[tuple[str, Credential]]]] = WeakKeyDictionary()


def _stamp(home: Path) -> _Stamp:
    def version(path: Path) -> tuple[int, int, int] | None:
        try:
            st = path.stat()
        except FileNotFoundError:
            return None
        return st.st_ino, st.st_mtime_ns, st.st_size

    files = [home / name for name in ("auth.json", ".env", "config.yaml")]
    return tuple(version(file) for file in files)


def _provider(item: Delivery) -> str:
    return _ALIASES.get(item.provider, item.provider)


def _label(ident: str) -> str:
    return "SKAZ-" + hashlib.sha256(ident.encode()).hexdigest()[:15]


def _keys(items: list[Delivery]) -> _Keys:
    """Stable labels distinguish two keys of one provider. They contain no hint of the key."""
    keys: _Keys = {}
    positions: Counter[str] = Counter()
    for item in items:
        if item.kind == "key":
            if item.key == "" or (item.key and any(c in item.key for c in "\n\r\0")):
                raise DeliveryError("The key for Hermes is missing or invalid.")
            provider = _provider(item)
            keys[provider, _label(item.id)] = item, positions[provider]
            positions[provider] += 1
    return keys


def _write(path: Path, data: bytes | None) -> None:
    if data is None:
        path.unlink(missing_ok=True)
        return
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(data)
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _validate(engine: HermesEngine) -> None:
    try:
        engine._validate_profile()
    except ValueError:
        raise DeliveryError(_ERROR) from None


def _prepare(engine: HermesEngine) -> None:
    """Use the private launcher, or borrow only the installed Python dependencies for a source CLI."""
    _validate(engine)
    home = engine.home
    located = engine._locate("hermes")
    if not located:
        raise DeliveryError("Hermes is not installed.")
    engine.prepare()
    if located.binary == engine.private_binary:
        return
    user = engine._user_home or Path.home()
    root = install_root(located.binary, user)
    if root is None:
        return
    # Hermes PM keys its dependency facts by the canonical source directory, independently
    # of the profile. Never point HERMES_HOME or the writable PM state at a user's profile.
    install = hashlib.sha256(str(root.resolve()).encode()).hexdigest()[:16]
    target = home / "installs" / install
    if target.resolve() != target or (target / ".repair-incomplete").exists():
        raise DeliveryError(_ERROR)
    for parent in (root.parent, user / ".hermes"):
        current = parent / "installs" / install
        facts, envs = current / "facts.json", current / "environments"
        if not facts.is_file() or facts.is_symlink() or not envs.is_dir():
            continue
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        link = target / "environments"
        if not link.exists() and not link.is_symlink() and not (target / "facts.json").exists():
            link.symlink_to(envs, target_is_directory=True)
        if link.is_symlink() and link.resolve() == envs.resolve():
            dest = target / "facts.json"
            if dest.is_symlink() or not dest.is_file() or facts.stat().st_mtime_ns > dest.stat().st_mtime_ns:
                _write(dest, facts.read_bytes())
        break


async def _auth(engine: HermesEngine, *args: str, key: str | None = None) -> str:
    # A failed mutation can still have changed the pool. Verify from the CLI before rollback.
    _metadata.pop(engine, None)
    result = await engine.cli("auth", *args, stdin=(key + "\n").encode() if key else None)
    if result.returncode:
        # CLI errors and even successful output can echo stdin. Never forward them.
        raise DeliveryError(_ERROR)
    return result.stdout if args == ("list",) else ""


async def _list(engine: HermesEngine, *, display: bool = False) -> list[tuple[str, Credential]]:
    stamp = _stamp(engine.home)
    cached = _metadata.get(engine)
    # Mutations and sign-in checks always re-read the live pool, even on coarse timestamps.
    if display and cached is not None and cached[0] == stamp:
        return cached[1]
    text = await _auth(engine, "list")
    pools = parse_auth_list(text)
    rows = [(p.id, c) for p in pools for c in p.credentials]
    counts = re.findall(r"^[\w:.-]+ \((\d+) credentials?\):$", text, re.M)
    if (len(rows) != len(re.findall(r"^  #\d+  ", text, re.M))
            or sum(int(n) for n in counts) != len(rows)):
        raise DeliveryError("Hermes returned an unreadable account list.")
    if _stamp(engine.home) == stamp:
        _metadata[engine] = stamp, rows
    return rows


def _login(logins: list[Credential], binding: BrowserBinding) -> Credential | None:
    """The sign-in SKAZ confirmed, else the one Hermes itself would use next."""
    for row in logins:
        if binding.matches(row.id):
            return row
    usable = [row for row in logins if row.state != "signed_out"]
    current = [row for row in usable if row.current]
    return min(current or usable, key=lambda row: (row.priority, row.index), default=None)


async def hermes_external(runtime: Runtime) -> list[str]:
    """Import provider IDs only. No secret, OAuth token, email, or custom label crosses the API."""
    engine = runtime.kb_agents.registry.engines.get("hermes")
    if not isinstance(engine, HermesEngine) or not any(
        (engine.home / name).is_file() for name in ("auth.json", ".env", "config.yaml")
    ):
        return []
    try:
        _validate(engine)
        rows = await _list(engine, display=True)
    except Exception:
        return []
    names = {alias: provider for provider, alias in _ALIASES.items()}
    found: list[str] = []
    for provider, row in rows:
        entry = PROVIDERS.get(names.get(provider, provider))
        if entry is None or _MANAGED.fullmatch(row.label) or "hermes" not in entry.agents:
            continue
        if (entry.kind, row.auth_type) in {("key", "api_key"), ("signin", "oauth")}:
            found.append(entry.id)
    return sorted(found)


async def hermes_problems(runtime: Runtime, chosen: dict[str, Delivery]) -> dict[str, str]:
    engine = runtime.kb_agents.registry.engines.get("hermes")
    if not isinstance(engine, HermesEngine) or not chosen:
        return {}
    _validate(engine)
    if not engine.home.is_dir():
        return dict.fromkeys(chosen, "The selected Hermes profile is unavailable. Apply it again.")
    problems: dict[str, str] = {}
    rows: list[tuple[str, Credential]] = []
    if any(item.kind != "local" for item in chosen.values()):
        try:
            rows = await _list(engine, display=True)
        except (DeliveryError, OSError, ValueError, TimeoutError):
            problems.update({slot: "Could not verify the selected Hermes connection."
                             for slot, item in chosen.items() if item.kind != "local"})
    routes = _saved_routes(engine)
    for slot, item in chosen.items():
        if slot in problems:
            continue
        pool = [cred for provider, cred in rows if provider == _provider(item)]
        current = [row for row in pool if row.current]
        if item.kind == "local":
            if routes.get(_provider(item), {}).get("base_url") != _local_address(item):
                problems[slot] = "Hermes has a different local address. Apply the selected address again."
            continue
        if item.kind == "key":
            label = next(iter(_keys([item])))[1]
            selected = [row for row in pool if row.label == label and row.auth_type == "api_key"]
            if len(selected) != 1:
                problems[slot] = "Hermes is missing the selected key. Apply it again."
                continue
            if selected[0].priority != 0:
                problems[slot] = "Hermes gives another key priority. Apply the selected key again."
                continue
        else:
            binding = BrowserBinding(engine.policy_dir, item)
            logins = [row for row in pool if row.auth_type == "oauth"]
            selected = [row for row in logins if binding.matches(row.id)]
            if not logins:
                problems[slot] = "Hermes needs a browser sign-in for this provider."
                continue
            if not selected:
                problems[slot] = "Hermes has an unconfirmed browser sign-in. Choose it again."
                continue
        if selected[0].state != "ready":
            problems[slot] = "Hermes cannot use this account right now. Check the connection."
        elif current and current != selected:
            problems[slot] = "Hermes is using another account. Check the selection in Hermes."
        elif not current and any(row != selected[0] and row.priority <= selected[0].priority for row in pool):
            problems[slot] = "Hermes has another account at this priority. Choose one account in Hermes."
        elif _provider(item) not in routes:
            problems[slot] = "The selected provider is missing in Hermes. Apply the connection again."
    return problems


async def _managed(engine: HermesEngine) -> dict[tuple[str, str], Credential]:
    result: dict[tuple[str, str], Credential] = {}
    for provider, row in await _list(engine):
        pair = provider, row.label
        if _MANAGED.fullmatch(row.label):
            if pair in result or row.auth_type != "api_key":
                raise DeliveryError("Hermes returned an ambiguous account list.")
            result[pair] = row
    return result


async def _change(engine: HermesEngine, old: _Keys, new: _Keys) -> None:
    """Reconcile against the live list, including a command that wrote its change then failed."""
    rows = await _managed(engine)
    replace = {pair for pair in old.keys() & new.keys() if old[pair][0].key != new[pair][0].key}
    for pair in old:
        if pair in rows and (pair not in new or pair in replace):
            if not SAFE_CREDENTIAL.fullmatch(rows[pair].id):
                raise DeliveryError(_ERROR)
            await _auth(engine, "remove", pair[0], rows[pair].id)
    if replace and replace.intersection(await _managed(engine)):
        raise DeliveryError("Hermes did not remove its previous copy of the key.")
    for pair, (item, pos) in new.items():
        provider, label = pair
        if pair not in rows or pair in replace:
            if not item.key:
                raise DeliveryError("The key for Hermes is unavailable.")
            await _auth(engine, "add", provider, "--type", "api-key", "--label", label,
                        "--priority", str(pos), key=item.key)
        elif rows[pair].priority != pos:
            if not SAFE_CREDENTIAL.fullmatch(rows[pair].id):
                raise DeliveryError(_ERROR)
            await _auth(engine, "priority", provider, rows[pair].id, str(pos))
    current = await _managed(engine)
    if any(pair in current for pair in old.keys() - new.keys()):
        raise DeliveryError("Hermes did not remove its copy of the key.")
    if any(pair not in current or current[pair].priority != pos
           for pair, (_, pos) in new.items()):
        raise DeliveryError(_ERROR)


def _chosen(runtime: Runtime) -> dict[str, str]:
    """Use only models explicitly selected for Hermes. Do not choose a paid fallback."""
    settings = getattr(runtime.kb_agents.registry, "settings", None)
    if settings is None:
        return {}
    prefs = ModelPrefs(settings)
    data = prefs.raw()
    choices = [model for engine, model in prefs.favorites(data) if engine == "hermes"]
    for key, ids in data["provider_models"].items():
        if key.startswith("hermes::"):
            choices.extend(ids)
    selected: dict[str, str] = {}
    for choice in choices:
        provider, model = hermes_provider(choice)
        if provider and model and not prefs.blocked_route("hermes", choice, data):
            selected.setdefault(provider, model)
    return selected


def _saved_routes(engine: HermesEngine) -> dict[str, dict[str, str]]:
    try:
        config = json.loads(engine.account_routes.read_text(encoding="utf-8"))
        options = config.get("alternatives", config.get("fallback_providers", []))
        routes = [config.get("model"), *options]
    except (OSError, ValueError, TypeError, AttributeError):
        return {}
    return {route["provider"]: route for route in routes if isinstance(route, dict)
            and isinstance(route.get("provider"), str)}


def _local_address(item: Delivery) -> str:
    base = (item.base_url or "").rstrip("/")
    return base if base.endswith("/v1") else base + "/v1"


async def _routes(runtime: Runtime, items: list[Delivery], existing: dict[str, dict[str, str]],
                  retry: str | None) -> bytes | None:
    if not items:
        return None
    chosen = await asyncio.to_thread(_chosen, runtime)
    routes: list[dict[str, str]] = []
    for item in items:
        provider = _provider(item)
        if any(route["provider"] == provider for route in routes):
            continue
        route = {"provider": provider}
        model = chosen.get(provider)
        if item.kind == "local":
            route["base_url"] = _local_address(item)
            previous = existing.get(provider, {})
            if retry != item.provider and previous.get("base_url") == route["base_url"]:
                model = model or previous.get("model") or previous.get("default")
            if not model:
                model = await first_local_model(runtime.http, item.provider, item.base_url or "")
        if model and "$" not in model:
            route["model"] = model
        routes.append(route)
    main = routes.pop(0)
    if "model" in main:
        main["default"] = main.pop("model")
    return json.dumps({"model": main, "alternatives": routes}).encode()


async def _logout(engine: HermesEngine, item: Delivery) -> None:
    provider = _provider(item)
    rows = await _list(engine)
    logins = [c for name, c in rows if name == provider and c.auth_type == "oauth"]
    if not logins:
        return
    binding = BrowserBinding(engine.policy_dir, item)
    matches = [c for c in logins if binding.matches(c.id)]
    if len(matches) != 1 or not SAFE_CREDENTIAL.fullmatch(matches[0].id):
        raise DeliveryError("Hermes has a different sign-in. Disconnect without signing out.")
    await _auth(engine, "remove", provider, matches[0].id)
    if any(name == provider and c.id == matches[0].id for name, c in await _list(engine)):
        raise DeliveryError("Hermes did not remove its sign-in.")


async def remove_hermes(runtime: Runtime, provider_id: str, owned: list[Delivery], *, foreign: bool) -> None:
    """Remove entries of one provider from SKAZ's Hermes folder, keeping the accounts SKAZ still uses."""
    engine = runtime.kb_agents.registry.engines.get("hermes")
    if not isinstance(engine, HermesEngine):
        raise DeliveryError("Hermes is not installed.")
    name = _ALIASES.get(provider_id, provider_id)
    labels = {_label(item.id) for item in owned if item.kind == "key"}
    bindings = [BrowserBinding(engine.policy_dir, item) for item in owned if item.kind == "signin"]

    def unwanted(rows: list[tuple[str, Credential]]) -> list[Credential]:
        found = [row for provider, row in rows if provider == name]
        if PROVIDERS[provider_id].kind == "signin":
            return [row for row in found if row.auth_type == "oauth"
                    and not any(binding.matches(row.id) for binding in bindings)]
        return [row for row in found if row.auth_type == "api_key" and (
            not _MANAGED.fullmatch(row.label) if foreign
            else _MANAGED.fullmatch(row.label) and row.label not in labels)]

    try:
        _prepare(engine)
        rows = unwanted(await _list(engine))
        if any(not SAFE_CREDENTIAL.fullmatch(row.id) for row in rows):
            raise DeliveryError(_ERROR)
        for row in rows:
            await _auth(engine, "remove", name, row.id)
        if rows and unwanted(await _list(engine)):
            raise DeliveryError("Hermes kept this account. Try again.")
    except DeliveryError:
        raise
    except Exception:
        raise DeliveryError(_ERROR) from None
    runtime.kb_agents.registry.forget("hermes")


async def sync_hermes(runtime: Runtime, before: list[Delivery], after: list[Delivery],
                      *, retry: str | None = None, logout: bool = True) -> None:
    if before == after and retry is None:
        return
    engine = runtime.kb_agents.registry.engines.get("hermes")
    if not isinstance(engine, HermesEngine):
        raise DeliveryError("Hermes is not installed.")
    old, new = _keys(before), _keys(after)
    touched = {pair for pair in old.keys() | new.keys() if old.get(pair) != new.get(pair)}
    if retry:
        touched.update(pair for pair, (item, pos) in new.items() if item.provider == retry and pos == 0)
    old = {k: v for k, v in old.items() if k in touched}
    new = {k: v for k, v in new.items() if k in touched}
    if any(not item.key for item, _ in new.values()):
        raise DeliveryError("The key for Hermes is unavailable.")
    bind = [i for i in after if i.kind == "signin" and (i not in before or i.provider == retry)]
    removed = [i for i in before if i.kind == "signin" and i not in after]
    if logout and len(removed) > 1:
        raise DeliveryError("Remove one Hermes sign-in at a time.")
    # A missing program cannot use a copy. SKAZ removes the copy when the program is back.
    offline = retry is None and only_leaving(before, after) and engine._locate("hermes") is None
    try:
        if offline or (removed and not logout and not touched and not bind):
            # Detaching only stops SKAZ using the sign-in. The CLI can be offline or uninstalled.
            _validate(engine)
            engine.prepare()
        else:
            _prepare(engine)
        rows = await _list(engine) if bind else []
        file = engine.account_routes
        saved = file.read_bytes() if file.is_file() else None
        proposed = await _routes(runtime, after, _saved_routes(engine), retry)
        _write(file, proposed)
        changing_keys = False
        undo: dict[Path, bytes | None] = {}
        try:
            for item in bind:
                pool = [row for p, row in rows if p == _provider(item)]
                binding = BrowserBinding(engine.policy_dir, item)
                login = _login([row for row in pool if row.auth_type == "oauth"], binding)
                if login is None or not SAFE_CREDENTIAL.fullmatch(login.id):
                    raise DeliveryError("Finish the browser sign-in in Hermes and try again.")
                if any(row != login and row.priority <= login.priority for row in pool):
                    await _auth(engine, "priority", _provider(item), login.id, "0")
                binding.save(login.id, undo)
            engine.prepare()
            if not offline and (old != new or (retry and new)):
                changing_keys = True
                await _change(engine, old, new)
            for item in removed:
                if logout and not offline:
                    await _logout(engine, item)
                BrowserBinding(engine.policy_dir, item).save(None, undo)
        except (Exception, asyncio.CancelledError):
            try:
                try:
                    if changing_keys:
                        await _change(engine, new, old)
                finally:
                    _restore(undo)
                    _write(file, saved)
                    engine.prepare()
            except Exception:
                raise DeliveryError(_ROLLBACK) from None
            raise
    except DeliveryError:
        raise
    except Exception:
        raise DeliveryError(_ERROR) from None
    runtime.kb_agents.registry.forget("hermes")
