"""Account ownership, verification and ordered delivery to the selected agents."""
from __future__ import annotations

import asyncio
import logging
import re
import uuid
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Literal

from ..native_io import disk_call, drain_on_cancel
from .account_delivery import external_accounts, sync_agent
from .account_models import (
    AGENTS,
    AccountAgent,
    AccountReadiness,
    KbAccount,
    KbAccountCreate,
    KbAccountPatch,
    KbAccountProvider,
    KbAccounts,
    KbAgentAccounts,
)
from .account_providers import PROVIDERS, Delivery, DeliveryError, check_provider
from .account_routes import account_revision, credential, model_slot, route_issues, selected_accounts
from .account_signin import signin_state
from .account_store import AccountStore, Book, suffix
from .agents.shared_logins import legacy_shared_agents
from .agents.tool_delivery import _directory, _private_write

if TYPE_CHECKING:
    from ..runtime import Runtime


@dataclass(frozen=True)
class Detach:
    agent: AccountAgent
    logout: bool = True


Command = (KbAccountPatch | KbAgentAccounts | Detach
           | Literal["check", "remove", "direct", "disconnect_direct"])
_DIRECT = {"soniox", "openai", "openrouter", "openalex"}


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
    _require(len(ids) == len(set(ids)) and all(not i.startswith("external-") or i in attached for i in ids))
    ordered = [ident for ident in ids if ident not in attached]
    for ident in ordered:
        row = _record(book, ident)
        _require(agent in PROVIDERS[row.provider].agents)
    # Browser sessions use dedicated per-agent sign-in and disconnect actions.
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
        result.append(credential(row, values))
    return result


def _update_routes(before: Book, after: Book) -> None:
    for agent in AGENTS:
        previous = selected_accounts(before, agent)
        current = selected_accounts(after, agent)
        after.paused.update((agent, slot) for slot in previous.keys() - current.keys())
        after.paused.difference_update((agent, slot) for slot in current)
        for slot, ident in previous.items():
            if ident not in after.agents[agent] and slot in current:
                raise AccountError("Select another account before disconnecting the active one.", 409)


def _visible_external(book: Book, entries: list[KbAccount]) -> list[KbAccount]:
    managed = {
        (agent, book.accounts[ident].provider)
        for agent, ids in book.agents.items() for ident in ids if book.accounts[ident].kind == "signin"
    }
    return [row for row in entries if (row.external_agent, row.provider) not in managed
            or (row.external_count or 0) > 1]


def _with_signin_states(row: KbAccount, states: dict[AccountAgent, str]) -> KbAccount:
    checked = set(states.values()) - {"unchecked"}
    state = "ok" if "ok" in checked else "refused" if checked else "unchecked"
    return row.model_copy(update={"agent_states": states, "state": state,
                                  "checked_at": _now() if checked else None})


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

    async def _external(self) -> list[KbAccount]:
        entries = Counter(await external_accounts(self.runtime))
        result = []
        for agent in AGENTS:
            for provider in PROVIDERS.values():
                if (agent, provider.id) in entries:
                    result.append(KbAccount.model_validate({
                        "id": f"external-{agent}-{provider.id}", "provider": provider.id,
                        "label": provider.label, "kind": provider.kind, "base_url": None,
                        "external_count": entries[agent, provider.id],
                        "state": "unchecked", "key_last4": None, "checked_at": None, "external_agent": agent,
                    }))
        return result

    async def route_problem(self, agent: str, model: str | None = None) -> str | None:
        """Run this at dispatch, after leaving the queue. No repairs or fallback here."""
        if agent not in AGENTS:
            return None
        free = re.fullmatch(r"opencode/(?:free|.+-free)", model or "") is not None
        return (await self.readiness(agent, model_slot(agent, model), free=free)).problem

    async def route_revision(self) -> str | None:
        async with self.lock:
            return await disk_call(account_revision, self.runtime.config.data_dir)

    async def readiness(
        self, owner: AccountAgent, slot: str | None, *, free: bool = False,
    ) -> AccountReadiness:
        """Check one destination and read its revision under the same lock as delivery."""
        async with self.lock:
            revision = await disk_call(account_revision, self.runtime.config.data_dir)
            book = await disk_call(self.store.read)
            selected = selected_accounts(book, owner)
            optional = slot in ("ollama", "lmstudio") or (
                free and owner == "opencode" and slot == "opencode-zen"
            )
            if not slot or (slot not in selected and not optional and (owner, slot) not in book.paused):
                return AccountReadiness(ready=False, revision=revision,
                                        problem="Select an account for this provider before sending.")
            await self._refresh_signins(book, owner, selected, only=slot)
            values = await disk_call(self.runtime.secrets.stored_values)
            issues = await route_issues(self.runtime, book, owner, values, selected, only=slot)
            return AccountReadiness(ready=not issues, revision=revision,
                                    problem=next(iter(issues.values()), None))

    async def _refresh_signins(
        self, book: Book, agent: AccountAgent, selected: dict[str, str], *, only: str | None = None,
        checked: str | None = None,
    ) -> None:
        """Check previously verified logins for expiry without persisting an observation."""
        for slot, ident in selected.items():
            row = book.accounts[ident]
            if only is not None and slot != only:
                continue
            if (row.kind != "signin" or row.provider == checked
                    or row.agent_states.get(agent, row.state) != "ok"):
                continue
            result = await signin_state(self.runtime, agent, row.provider)
            if result is not True:
                states = {**row.agent_states, agent: "unchecked" if result is None else "refused"}
                book.accounts[ident] = _with_signin_states(row, states)

    async def _list(self, book: Book, external: list[KbAccount], values: dict[str, str],
                    *, checked: str | None = None) -> KbAccounts:
        agents = {a: ids.copy() for a, ids in book.agents.items()}
        active = {agent: selected_accounts(book, agent) for agent in AGENTS}
        issues: dict[AccountAgent, dict[str, str]] = {}
        applied: dict[AccountAgent, dict[str, str]] = {}
        for agent, selected in active.items():
            await self._refresh_signins(book, agent, selected, checked=checked)
            failures = await route_issues(self.runtime, book, agent, values, selected)
            applied[agent] = {slot: ident for slot, ident in selected.items() if slot not in failures}
            if failures:
                issues[agent] = failures
        entries = list(book.accounts.values())
        problems = {agent: next(iter(failures.values())) for agent, failures in issues.items()}
        for row in _visible_external(book, external):
            if row.external_agent:
                entries.append(row)
                agents[row.external_agent].append(row.id)
        providers = [KbAccountProvider.model_validate(p, from_attributes=True) for p in PROVIDERS.values()]
        previous = await disk_call(legacy_shared_agents, self.runtime.config.data_dir / "agents")
        assigned = {p: i for p, i in book.direct.items() if p in _DIRECT and i}
        direct = {p: i for p, i in assigned.items() if values.get("account:" + i)
                  and book.accounts[i].state != "refused"}
        revision = await disk_call(account_revision, self.runtime.config.data_dir)
        return KbAccounts(accounts=entries, providers=providers, agents=agents, problems=problems,
                          active=active, applied=applied, revision=revision, route_problems=issues,
                          direct=direct, direct_selected=assigned,
                          previous_shared=[a for a in AGENTS if a in previous])

    async def _signin(self, book: Book, row: KbAccount, adding: AccountAgent | None = None) -> KbAccount:
        agents = [a for a in AGENTS if a == adding or row.id in book.agents[a]]
        results = await asyncio.gather(*(signin_state(self.runtime, a, row.provider) for a in agents))
        if adding is not None and results[agents.index(adding)] is False:
            raise AccountError("Sign in to this account in the selected agent first.")
        states = {agent: "unchecked" if result is None else "ok" if result else "refused"
                  for agent, result in zip(agents, results, strict=True)}
        return _with_signin_states(row, states)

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
        if body.direct is not None:
            _require(row.kind == "key" and provider.id in _DIRECT)
            if body.direct:
                book.direct[provider.id] = row.id
            else:
                book.direct.setdefault(provider.id, None)
        book.add(row)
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
            if row.kind == "key" and not key:
                raise AccountError("Could not read the stored key. Restore or replace it first.", 503)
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
                      values: dict[str, str], *, retry: tuple[AccountAgent, str] | None = None,
                      logout: bool = True) -> None:
        _update_routes(before, after)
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
            if old != new or (retry and retry[0] == agent):
                changes.append((agent, old, new))
        changed_state = any(
            row.kind == "signin" and (previous_row := before.accounts.get(row.id)) is not None
            and previous_row.agent_states != row.agent_states for row in after.accounts.values()
        )
        completed = []
        try:
            for agent, old, new in changes:
                if retry and retry[0] == agent:
                    await sync_agent(self.runtime, agent, old, new, retry=retry[1])
                elif not logout:
                    await sync_agent(self.runtime, agent, old, new, logout=False)
                else:
                    await sync_agent(self.runtime, agent, old, new)
                completed.append((agent, old, new))
            if changes or changed_state:
                await disk_call(self._advance_revision)
            await disk_call(self.store.commit, before, after, change.ident if change else None,
                            previous, change.value if change else None)
        except (Exception, asyncio.CancelledError) as error:
            failed = False
            signed_out = False
            for agent, old, new in reversed(completed):
                signed_out |= logout and any(row.kind == "signin" and row not in new for row in old)
                try:
                    if any(row.kind == "signin" and row not in old for row in new):
                        await sync_agent(self.runtime, agent, new, old, logout=False)
                    elif old != new:
                        await sync_agent(self.runtime, agent, new, old)
                except Exception:
                    failed = True
            if changes:
                # A process could have observed the temporary credentials during delivery.
                try:
                    await disk_call(self._advance_revision)
                except OSError:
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

    def _advance_revision(self) -> None:
        path = _directory(self.runtime.config.data_dir, "agents") / "accounts-revision"
        _private_write(path, uuid.uuid4().hex.encode())

    async def legacy_key(self, provider: str, value: str, *, verify: bool = False) -> None:
        """The desktop quick form and headless client both target the selected direct account."""
        async with self.lock:
            await disk_call(self._migrate)
            before = await disk_call(self.store.read)
            after = before.copy()
            current = after.accounts.get(after.direct.get(provider) or "")
            if not current and not value:
                return
            ident = current.id if current else uuid.uuid4().hex
            values = await disk_call(self.runtime.secrets.stored_values)
            if value:
                row = KbAccount(
                    id=ident, provider=provider, kind="key", base_url=None, key_last4=suffix(value),
                    label=current.label if current else PROVIDERS[provider].label,
                    checked_at=None, state="unchecked",
                )
                if provider == "openalex":
                    if verify:  # only the science client can verify this provider
                        row = row.model_copy(update={"state": "ok", "checked_at": _now()})
                elif verify or current is not None:
                    _require(len(value) > 4 and value.isprintable() and not any(c.isspace() for c in value))
                    row = await self._check(row, value, require_ok=True)
                after.add(row)
                after.direct[provider] = ident
            else:
                after.remove(ident)
            await drain_on_cancel(self._commit(before, after, _Credential(ident, value or None), values))

    async def apply(self, command: Command | None = None, ident: str = "") -> KbAccounts:
        if command is not None:
            async with self.runtime.native_settings_lock:
                return await drain_on_cancel(self._apply(command, ident))
        return await self._apply(None, ident)

    async def _disable_removed(self, before: Book, after: Book) -> None:
        aliases = after.aliases()
        disabled = {p for p, name in before.aliases().items() if name and aliases.get(p) != name}
        if disabled:
            await asyncio.gather(*(
                stream.disable_provider() for stream in list(self.runtime.native_streams.values())
                if stream.api_key_provider in disabled
            ))

    async def _apply(self, command: Command | None, ident: str) -> KbAccounts:
        async with self.lock:
            if command is not None:
                await disk_call(self._migrate)
            before = await disk_call(self.store.read)
            external = _visible_external(before, await self._external())
            values = await disk_call(self.runtime.secrets.stored_values)
            if command is None:
                return await self._list(before, external, values)
            if ident.startswith("external-"):
                if any(row.id == ident for row in external):
                    raise AccountError("Manage this account in the agent that owns it.", 409)
                raise AccountError("Account not found.", 404)
            after = before.copy()
            if isinstance(command, KbAccountPatch) and command.label:
                _require(not any(key and key in command.label for key in values.values()))
            change = None
            retry = None
            checked = None
            if isinstance(command, KbAccountCreate):
                _require(command.provider != "openalex")
                change = await self._create(after, command)
                checked = command.provider
                if command.kind == "signin" and before.agents == after.agents:
                    retry = command.agents[0], command.provider
            elif isinstance(command, KbAgentAccounts):
                for agent in AGENTS:
                    if agent == ident:
                        _assign(after, agent, command.account_ids, external)
                        if command.select_id is not None:
                            selected = _record(after, command.select_id)
                            _require(before.agents == after.agents and selected.id in
                                     selected_accounts(after, agent).values())
                            if selected.kind == "key" and not values.get("account:" + selected.id):
                                raise AccountError("Restore or replace the missing key first.", 503)
                            retry = agent, selected.provider
                        break
                else:
                    raise AccountError("Unknown agent.")
            else:
                row = _record(after, ident)
                if isinstance(command, Detach):
                    _require(row.kind == "signin" and ident in after.agents[command.agent])
                    after.agents[command.agent].remove(ident)
                    if any(ident in ids for ids in after.agents.values()):
                        after.accounts[ident] = await self._signin(after, row)
                        checked = row.provider
                    else:
                        after.remove(ident)
                elif command == "disconnect_direct":
                    if row.provider not in _DIRECT or after.direct.get(row.provider) != ident:
                        raise AccountError("This is no longer the selected SKAZ account.", 409)
                    after.direct[row.provider] = None
                elif command == "direct":
                    _require(row.kind == "key" and row.provider in _DIRECT and row.state == "ok"
                             and values.get("account:" + ident))
                    after.direct[row.provider] = ident
                else:
                    if command == "remove" and row.kind == "signin" and sum(
                            ident in ids for ids in after.agents.values()) > 1:
                        raise AccountError("Choose one agent to sign out of.", 409)
                    if row.provider == "openalex" and command != "remove":
                        raise AccountError("Manage this key in OpenAlex settings.")
                    change = await self._edit(after, row, command, values)
                    if command == "check":
                        checked = row.provider
            try:
                await self._commit(before, after, change, values, retry=retry,
                                   logout=not isinstance(command, Detach) or command.logout)
            except AccountError:
                if (command == "check" and after.accounts[ident].kind == "key"
                        and after.accounts[ident].state == "refused"):
                    # The provider's refusal is a fact even when an offline agent cannot
                    # remove its copy. Persist it and block both direct and agent use.
                    await disk_call(self.store.commit, before, after, None, None, None)
                    await self._disable_removed(before, after)
                raise
            await self._disable_removed(before, after)
            saved = await disk_call(self.runtime.secrets.stored_values)
            return await self._list(after, await self._external(), saved, checked=checked)
