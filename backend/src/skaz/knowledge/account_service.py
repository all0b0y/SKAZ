"""Account ownership, verification and ordered delivery to the selected agents."""
from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Literal

from ..native_io import disk_call, drain_on_cancel
from .account_delivery import external_accounts, reconcile_agents, remove_external, sync_agent
from .account_models import (
    AGENTS,
    AccountAgent,
    KbAccount,
    KbAccountCreate,
    KbAccountPatch,
    KbAccountProvider,
    KbAccounts,
    KbAgentAccounts,
)
from .account_providers import PROVIDERS, Delivery, DeliveryError, check_provider
from .account_signin import signin_state
from .account_store import AccountStore, Book, suffix

if TYPE_CHECKING:
    from ..runtime import Runtime

Command = KbAccountPatch | KbAgentAccounts | Literal["check", "remove"]


class AccountError(Exception):
    def __init__(self, detail: str, status: int = 422) -> None:
        super().__init__(detail)
        self.status = status


@dataclass(frozen=True)
class _Credential:
    ident: str
    value: str | None = field(repr=False)


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _require(accepted: object) -> None:
    if not accepted:
        raise AccountError("Invalid account request.")


def _record(book: Book, ident: str) -> KbAccount:
    account = book.accounts.get(ident)
    if account is None:
        raise AccountError("Account not found.", 404)
    return account


def _key(body: KbAccountPatch) -> str | None:
    if body.key is None:
        return None
    value = body.key.get_secret_value().strip()
    _require(len(value) > 4 and value.isprintable() and not any(c.isspace() for c in value))
    return value


def _label(label: str | None, default: str, key: str | None) -> str:
    name = label.strip() if label is not None else default
    _require(name and name.isprintable() and not (key and key in name))
    return name


def _assign(book: Book, agent: AccountAgent, ids: list[str], external: list[KbAccount]) -> None:
    attached = {row.id for row in external if row.external_agent == agent}
    _require(len(ids) == len(set(ids)) and attached.issubset(ids))
    ordered = [ident for ident in ids if ident not in attached]
    for ident in ordered:
        row = _record(book, ident)
        _require(agent in PROVIDERS[row.provider].agents)
    # Browser sessions are established one agent at a time and removed only via logout.
    for ident, row in book.accounts.items():
        if row.kind == "signin":
            _require((ident in ordered) == (ident in book.agents[agent]))
    book.agents[agent] = ordered


def _delivery(book: Book, agent: AccountAgent, values: dict[str, str]) -> list[Delivery]:
    result = []
    for ident in book.agents[agent]:
        row = book.accounts[ident]
        # Checking an expired browser login must not sign out the user's other agents.
        if row.state == "refused" and row.kind != "signin":
            continue
        key = values.get("account:" + ident) if row.kind == "key" else None
        if row.kind == "key" and not key:
            raise AccountError("Could not read an agent's account key.", 503)
        result.append(Delivery(ident, row.provider, row.kind, row.base_url, key))
    return result


def _visible_external(book: Book, entries: list[KbAccount]) -> list[KbAccount]:
    managed = {
        (agent, book.accounts[ident].provider)
        for agent, ids in book.agents.items() for ident in ids if book.accounts[ident].kind == "signin"
    }
    return [row for row in entries if (row.external_agent, row.provider) not in managed]


class AccountService:
    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime
        self.store = AccountStore(runtime.db, runtime.secrets)
        self.lock = asyncio.Lock()
        try:
            self._migrate()
        except OSError:
            # Preserve application startup on locked volumes. The next account request retries.
            logging.getLogger(__name__).warning("Could not migrate the local provider accounts.")

    def _migrate(self) -> None:
        self.store.migrate({p.id: p.label for p in PROVIDERS.values() if p.kind == "key"})

    async def _reconcile(self, book: Book) -> dict[AccountAgent, str]:
        try:
            values = await disk_call(self.runtime.secrets.stored_values)
            problems = await reconcile_agents(self.runtime, {
                agent: _delivery(book, agent, values) for agent in ("hermes", "opencode")})
        except Exception:
            # The saved keys stay in SKAZ. The next account request tries again.
            logging.getLogger(__name__).warning("Could not give the agents the keys saved in SKAZ.")
            return {}
        return {agent: problems[agent] for agent in AGENTS if agent in problems}

    async def _external(self) -> list[KbAccount]:
        entries = dict.fromkeys(await external_accounts(self.runtime))
        result = []
        for agent in AGENTS:
            for provider in PROVIDERS.values():
                if (agent, provider.id) in entries:
                    result.append(KbAccount.model_validate({
                        "id": f"external-{agent}-{provider.id}", "provider": provider.id,
                        "label": provider.label, "kind": provider.kind, "base_url": None,
                        "state": "unchecked", "key_last4": None, "checked_at": None, "external_agent": agent,
                    }))
        return result

    @staticmethod
    def _list(book: Book, external: list[KbAccount],
              problems: dict[AccountAgent, str] | None = None) -> KbAccounts:
        entries = list(book.accounts.values())
        for row in _visible_external(book, external):
            agent = row.external_agent
            if agent is None:
                continue
            entries.append(row)
            book.agents[agent].append(row.id)
        providers = [KbAccountProvider.model_validate(p, from_attributes=True) for p in PROVIDERS.values()]
        return KbAccounts(accounts=entries, providers=providers, agents=book.agents, problems=problems or {})

    async def _signin(self, book: Book, row: KbAccount, adding: AccountAgent | None = None) -> KbAccount:
        agents = [a for a in AGENTS if a == adding or row.id in book.agents[a]]
        results = await asyncio.gather(*(signin_state(self.runtime, a, row.provider) for a in agents))
        if adding is not None and results[agents.index(adding)] is False:
            raise AccountError("Sign in to this account in the selected agent first.")
        states = {agent: "unchecked" if result is None else "ok" if result else "refused"
                  for agent, result in zip(agents, results, strict=True)}
        checked = set(states.values()) - {"unchecked"}
        state = "ok" if "ok" in checked else "refused" if checked else "unchecked"
        return row.model_copy(update={"agent_states": states, "state": state,
                                      "checked_at": _now() if checked else None})

    async def _check(self, row: KbAccount, key: str | None, *, require_ok: bool) -> KbAccount:
        try:
            state = await check_provider(self.runtime.http, row.provider, key, row.base_url)
        except ValueError:
            raise AccountError("Invalid provider or local address.") from None
        if require_ok and state != "ok":
            if state == "refused" and row.kind == "key":
                name = PROVIDERS[row.provider].label
                raise AccountError(f"{name} refused this key. Copy it again from your account.")
            raise AccountError("Could not check this account. Try again.", 503)
        _require(state in ("ok", "unchecked", "refused"))
        if state == "unchecked" and row.state == "refused":
            # An offline check must not put a refused key back into the fallback queue.
            return row
        return row.model_copy(update={"state": state, "checked_at": _now() if state != "unchecked" else None})

    async def _create(self, book: Book, body: KbAccountCreate) -> _Credential | None:
        provider = PROVIDERS.get(body.provider)
        if provider is None or provider.kind != body.kind:
            raise AccountError("Unknown account type.")
        _require(len(set(body.agents)) == len(body.agents) and set(body.agents) <= set(provider.agents))
        key = _key(body)
        _require((body.kind == "key") == (key is not None))
        _require((body.kind == "local") == (body.base_url is not None))
        row = KbAccount(id=uuid.uuid4().hex, provider=provider.id, kind=body.kind,
                        label=_label(body.label, provider.label, key), base_url=body.base_url,
                        key_last4=suffix(key), checked_at=None, state="unchecked")
        if row.kind == "signin":
            _require(len(body.agents) == 1)
            row = next((r for r in book.accounts.values() if r.provider == provider.id), row)
            row = await self._signin(book, row, body.agents[0])
        else:
            row = await self._check(row, key, require_ok=True)
        book.accounts[row.id] = row
        for agent in body.agents:
            if row.id not in book.agents[agent]:
                book.agents[agent].append(row.id)
        return _Credential(row.id, key) if key else None

    async def _edit(self, book: Book, row: KbAccount, command: KbAccountPatch | Literal["check", "remove"],
                    values: dict[str, str]) -> _Credential | None:
        key = values.get("account:" + row.id)
        if command == "remove":
            book.remove(row.id)
            return _Credential(row.id, None) if row.kind == "key" else None
        if command == "check":
            book.accounts[row.id] = (await self._signin(book, row) if row.kind == "signin"
                                     else await self._check(row, key, require_ok=False))
            return None
        replacement = _key(command)
        _require(command.label is not None or replacement or command.base_url)
        _require(not replacement or row.kind == "key")
        _require(command.base_url is None or row.kind == "local")
        label = _label(command.label, row.label, key)
        row = row.model_copy(update={"label": _label(None, label, replacement)})
        if replacement or command.base_url is not None:
            row = row.model_copy(update={"key_last4": suffix(replacement), "base_url": command.base_url})
            row = await self._check(row, replacement, require_ok=True)
        book.accounts[row.id] = row
        return _Credential(row.id, replacement) if replacement else None

    async def _commit(self, before: Book, after: Book, change: _Credential | None,
                      values: dict[str, str]) -> list[AccountAgent]:
        updated = values.copy()
        previous = None
        if change:
            name = "account:" + change.ident
            previous = updated.pop(name, None)
            if change.value:
                updated[name] = change.value
        changes: list[tuple[AccountAgent, list[Delivery], list[Delivery]]] = []
        for agent in AGENTS:
            old, new = _delivery(before, agent, values), _delivery(after, agent, updated)
            if old != new:
                changes.append((agent, old, new))
        completed = []
        try:
            for agent, old, new in changes:
                await sync_agent(self.runtime, agent, old, new)
                completed.append((agent, old, new))
            await disk_call(self.store.commit, before, after, change.ident if change else None,
                            previous, change.value if change else None)
            return [agent for agent, _old, _new in changes]
        except (Exception, asyncio.CancelledError) as error:
            failed = False
            signed_out = False
            for agent, old, new in reversed(completed):
                signed_out |= any(row.kind == "signin" and row not in new for row in old)
                try:
                    await sync_agent(self.runtime, agent, new, old)
                except Exception:
                    failed = True
            if failed:
                msg = "Could not restore every agent copy. Check the affected agents."
                raise AccountError(msg, 503) from None
            if signed_out:
                msg = "Some agents signed out before removal failed. Sign in to those agents again."
                raise AccountError(msg, 503) from None
            if isinstance(error, DeliveryError):
                detail = str(error)
                if any(key and key in detail for key in (*values.values(), *updated.values())):
                    detail = "Could not update the agent copies. Check the affected agents."
                raise AccountError(detail, 503) from None
            raise

    async def legacy_key(self, provider: str, value: str) -> None:
        """Older SKAZ settings already validate their own requests and support offline key entry."""
        async with self.lock:
            await disk_call(self._migrate)
            before = await disk_call(self.store.read)
            after = before.copy()
            current = next((r for r in after.accounts.values() if r.provider == provider), None)
            if not current and not value:
                return
            ident = current.id if current else uuid.uuid4().hex
            if value:
                after.accounts[ident] = KbAccount(
                    id=ident, provider=provider, kind="key", base_url=None, key_last4=suffix(value),
                    label=current.label if current else PROVIDERS[provider].label,
                    checked_at=None, state="unchecked",
                )
            else:
                after.remove(ident)
            values = await disk_call(self.runtime.secrets.stored_values)
            await drain_on_cancel(self._commit(before, after, _Credential(ident, value or None), values))

    async def apply(self, command: Command | None = None, ident: str = "") -> KbAccounts:
        if command == "remove":
            # Serialize deletion with native stream startup and settings changes, as for PUT /settings.
            async with self.runtime.native_settings_lock:
                return await drain_on_cancel(self._apply(command, ident))
        return await self._apply(command, ident)

    async def _apply(self, command: Command | None, ident: str) -> KbAccounts:
        async with self.lock:
            await disk_call(self._migrate)
            before = await disk_call(self.store.read)
            problems = await self._reconcile(before)
            # Exclude a managed login from both PUT validation and the post-logout snapshot.
            external = _visible_external(before, await self._external())
            if command is None:
                return self._list(before, external, problems)
            if command == "remove" and ident.startswith("external-"):
                return await self._remove_external(before, external, problems, ident)
            after = before.copy()
            values = await disk_call(self.runtime.secrets.stored_values)
            if isinstance(command, KbAccountPatch) and command.label:
                _require(not any(key and key in command.label for key in values.values()))
            change = None
            if isinstance(command, KbAccountCreate):
                change = await self._create(after, command)
            elif isinstance(command, KbAgentAccounts):
                for agent in AGENTS:
                    if agent == ident:
                        _assign(after, agent, command.account_ids, external)
                        break
                else:
                    raise AccountError("Unknown agent.")
            else:
                change = await self._edit(after, _record(after, ident), command, values)
            synced = await drain_on_cancel(self._commit(before, after, change, values))
            if command == "remove" and change is not None:
                provider = before.accounts[ident].provider
                if before.aliases().get(provider) == "account:" + ident:
                    await asyncio.gather(*(
                        stream.disable_provider() for stream in list(self.runtime.native_streams.values())
                        if stream.api_key_provider == provider
                    ))
            if synced:
                # The delivery removed the agents' older keys of these providers: list what is left.
                external = _visible_external(after, await self._external())
            return self._list(after, external, {a: p for a, p in problems.items() if a not in synced})

    async def _remove_external(self, book: Book, external: list[KbAccount], problems: dict[AccountAgent, str],
                               ident: str) -> KbAccounts:
        """Remove a key or sign-in that the user added in the agent itself."""
        row = next((r for r in external if r.id == ident), None)
        if row is None or row.external_agent is None:
            raise AccountError("Account not found.", 404)
        try:
            await remove_external(self.runtime, row.external_agent, row.provider)
        except DeliveryError as error:
            raise AccountError(str(error), 503) from None
        external = _visible_external(book, await self._external())
        return self._list(book, external, {a: p for a, p in problems.items() if a != row.external_agent})
