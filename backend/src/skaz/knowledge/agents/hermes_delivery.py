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

from ..account_providers import PROVIDERS, Delivery, DeliveryError, first_local_model
from ..install.system import run_capture
from .hermes import HermesEngine, ensure_private_home
from .hermes_launchers import install_root
from .hermes_providers import SAFE_CREDENTIAL, Credential, parse_auth_list
from .model_prefs import ModelPrefs, hermes_provider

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
    if home.parent.name == "profiles":
        files.append(home.parents[1] / "auth.json")  # a profile reads the main profile's sign-ins too
    return tuple(version(file) for file in files)


def _provider(item: Delivery) -> str:
    return _ALIASES.get(item.provider, item.provider)


def _keys(items: list[Delivery]) -> _Keys:
    """Stable labels distinguish two keys of one provider. They contain no hint of the key."""
    keys: _Keys = {}
    positions: Counter[str] = Counter()
    for item in items:
        if item.kind == "key":
            if not item.key or any(c in item.key for c in "\n\r\0"):
                raise DeliveryError("The key for Hermes is missing or invalid.")
            provider = _provider(item)
            label = "SKAZ-" + hashlib.sha256(item.id.encode()).hexdigest()[:15]
            keys[provider, label] = item, positions[provider]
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


def _prepare(engine: HermesEngine) -> None:
    """Use the private launcher, or borrow only the installed Python dependencies for a source CLI."""
    shared = engine.shared
    home = shared.path if shared is not None else ensure_private_home(engine.home, home=engine._user_home)
    if ((shared is None and home != engine.agents_dir.resolve() / "hermes-home")
            or engine.agents_dir.is_symlink()
            or engine.policy_dir.is_symlink() or engine.account_routes.is_symlink()
            or any((home / name).is_symlink() for name in ("auth.json", ".env", "config.yaml"))):
        raise DeliveryError(_ERROR)
    located = engine._locate("hermes")
    if not located:
        raise DeliveryError("Hermes is not installed.")
    engine.prepare()
    if shared is not None or located.binary == engine.private_binary:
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
    if len(rows) != len(re.findall(r"^  #\d+  ", text, re.M)):
        raise DeliveryError("Hermes returned an unreadable account list.")
    if _stamp(engine.home) == stamp:
        _metadata[engine] = stamp, rows
    return rows


async def hermes_external(runtime: Runtime) -> list[str]:
    """Import provider IDs only. No secret, OAuth token, email, or custom label crosses the API."""
    engine = runtime.kb_agents.registry.engines.get("hermes")
    if not isinstance(engine, HermesEngine) or not any(
        (engine.home / name).is_file() for name in ("auth.json", ".env", "config.yaml")
    ):
        return []
    try:
        _prepare(engine)
        rows = await _list(engine, display=True)
    except Exception:
        return []
    names = {alias: provider for provider, alias in _ALIASES.items()}
    found: set[str] = set()
    for provider, row in rows:
        entry = PROVIDERS.get(names.get(provider, provider))
        if entry is None or _MANAGED.fullmatch(row.label) or "hermes" not in entry.agents:
            continue
        if (entry.kind, row.auth_type) in {("key", "api_key"), ("signin", "oauth")}:
            found.add(entry.id)
    return sorted(found)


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
            await _auth(engine, "remove", *pair)
    if replace and replace.intersection(await _managed(engine)):
        raise DeliveryError("Hermes did not remove its previous copy of the key.")
    for pair, (item, pos) in new.items():
        provider, label = pair
        if pair not in rows or pair in replace:
            await _auth(engine, "add", provider, "--type", "api-key", "--label", label,
                        "--priority", str(pos), key=item.key)
        elif rows[pair].priority != pos:
            await _auth(engine, "priority", provider, label, str(pos))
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


async def _routes(runtime: Runtime, items: list[Delivery]) -> bytes | None:
    if not items:
        return None
    chosen = await asyncio.to_thread(_chosen, runtime)
    routes: list[dict[str, str]] = []
    for item in items:
        provider = _provider(item)
        route = {"provider": provider}
        model = chosen.get(provider)
        if item.kind == "local":
            base = (item.base_url or "").rstrip("/")
            local = await first_local_model(runtime.http, item.provider, base)
            model = model or local
            route["base_url"] = base if base.endswith("/v1") else base + "/v1"
        if model and "$" not in model:
            route["model"] = model
        if route not in routes:
            routes.append(route)
    main = routes.pop(0)
    if "model" in main:
        main["default"] = main.pop("model")
    return json.dumps({"model": main, "fallback_providers": routes, "fallback_model": None}).encode()


async def _of_user(engine: HermesEngine, provider: str, ident: str) -> bool:
    """The sign-in belongs to the user's main Hermes profile; SKAZ's profile only reads it."""
    shared, located = engine.shared, engine._locate("hermes")
    if shared is None or located is None:
        return False
    env = {**engine.environment(located), "HERMES_HOME": str(shared.path.parents[1])}
    del env["HERMES_MANAGED_DIR"]
    result = await run_capture([str(located.binary), "-p", "default", "auth", "list", provider], env=env,
                               cwd=shared.path, timeout=20)
    if result.returncode:
        raise DeliveryError(_ERROR)
    return any(c.id == ident for pool in parse_auth_list(result.stdout) if pool.id == provider
               for c in pool.credentials)


async def rehome_hermes(runtime: Runtime, accounts: list[Delivery]) -> None:
    """Hermes moved to the user's own installation (or back): give it the keys saved in SKAZ again."""
    engine = runtime.kb_agents.registry.engines.get("hermes")
    if not isinstance(engine, HermesEngine):
        return
    marker, home = engine.agents_dir / "hermes-keys-home", str(engine.home)
    last = marker.read_text(encoding="utf-8") if marker.is_file() else str(engine.private_home)
    if last == home:
        return
    if keys := _keys(accounts):
        _prepare(engine)
        await _change(engine, {}, keys)
    _write(marker, home.encode())


async def _logout(engine: HermesEngine, provider: str) -> None:
    rows = await _list(engine)
    matches = [c for name, c in rows if name == provider and c.auth_type == "oauth"]
    if not matches:
        return
    if len(matches) != 1 or not SAFE_CREDENTIAL.fullmatch(matches[0].id):
        raise DeliveryError("Choose the sign-in to remove in Hermes.")
    if await _of_user(engine, provider, matches[0].id):
        return  # only SKAZ forgets it: the user's own Hermes stays signed in
    await _auth(engine, "remove", provider, matches[0].id)
    if any(name == provider and c.id == matches[0].id for name, c in await _list(engine)):
        raise DeliveryError("Hermes did not remove its sign-in.")


async def sync_hermes(runtime: Runtime, before: list[Delivery], after: list[Delivery]) -> None:
    if before == after:
        return
    engine = runtime.kb_agents.registry.engines.get("hermes")
    if not isinstance(engine, HermesEngine):
        raise DeliveryError("Hermes is not installed.")
    old, new = _keys(before), _keys(after)
    old_logins = {_provider(i) for i in before if i.kind == "signin"}
    new_logins = {_provider(i) for i in after if i.kind == "signin"}
    sign_out = old_logins - new_logins
    if len(sign_out) > 1:
        raise DeliveryError("Remove one Hermes sign-in at a time.")
    try:
        _prepare(engine)
        if new_logins - old_logins:
            sessions = {name for name, row in await _list(engine) if row.auth_type == "oauth"}
            if new_logins - old_logins - sessions:
                raise DeliveryError("Finish signing in to Hermes and try again.")
        file = engine.account_routes
        saved = file.read_bytes() if file.is_file() else None
        proposed = await _routes(runtime, after)
        _write(file, proposed)
        changing_keys = False
        try:
            engine.prepare()
            if old != new:
                changing_keys = True
                await _change(engine, old, new)
            if sign_out:
                await _logout(engine, sign_out.pop())
        except (Exception, asyncio.CancelledError):
            try:
                try:
                    if changing_keys:
                        await _change(engine, new, old)
                finally:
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
