"""Connect account changes to the CLI installations belonging to the current SKAZ profile."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

from ..gateways.codex_locate import locate_codex
from .account_models import AccountAgent
from .account_providers import PROVIDERS, Delivery, DeliveryError
from .agents.runtime_mode import bb_desktop_mode

if TYPE_CHECKING:
    from ..runtime import Runtime


def program_missing(runtime: Runtime, agent: str) -> bool:
    """The agent's program is not there at all. One that fails or refuses is not missing."""
    if agent == "codex":
        connection = runtime.codex_connection
        return (connection.locate() if bb_desktop_mode() else connection.location or locate_codex()) is None
    engine = next((item for name, item in runtime.kb_agents.registry.engines.items() if name == agent), None)
    locate = getattr(engine, "_locate", None)
    return callable(locate) and locate(agent) is None


def only_leaving(before: list[Delivery], after: list[Delivery]) -> bool:
    """Nothing new, replaced or reordered: the agent only loses accounts."""
    return len(after) < len(before) and after == [item for item in before if item in after]


def bound_login(runtime: Runtime, agent: AccountAgent, item: Delivery) -> bool:
    """SKAZ already confirmed one sign-in for this account. Another one is the user's to choose."""
    from .agents.hermes import HermesEngine
    from .agents.opencode import OpenCodeEngine
    from .agents.tool_delivery import BrowserBinding

    engine = runtime.kb_agents.registry.engines.get(agent)
    if isinstance(engine, HermesEngine):
        return BrowserBinding(engine.policy_dir, item).path.is_file()
    return isinstance(engine, OpenCodeEngine) and BrowserBinding(engine.root, item).path.is_file()


async def remove_copies(runtime: Runtime, agent: AccountAgent, provider: str, owned: list[Delivery],
                        *, foreign: bool) -> None:
    """Remove one provider's entries from the agent's folder inside this SKAZ profile.

    ``foreign``: entries added in the agent. Otherwise SKAZ's own copies of accounts it no longer has.
    ``owned`` are the accounts SKAZ still delivers to this agent. Theirs always stay.
    """
    entry = PROVIDERS.get(provider)
    if entry is None or agent not in entry.agents:
        raise DeliveryError("This agent cannot use the selected account.")
    if agent == "hermes":
        from .agents.hermes_delivery import remove_hermes

        await remove_hermes(runtime, provider, owned, foreign=foreign)
    elif agent == "opencode":
        from .agents.tool_delivery import remove_opencode

        await remove_opencode(runtime, provider, owned, foreign=foreign)
    elif entry.kind == "signin" and not any(item.kind == "signin" for item in owned):
        try:
            await runtime.codex_connection.logout()
        except Exception:
            raise DeliveryError("Could not sign out of Codex. Try again.") from None


async def sync_agent(runtime: Runtime, agent: str, before: list[Delivery], after: list[Delivery],
                     *, retry: str | None = None, logout: bool = True) -> None:
    if agent not in {"hermes", "opencode", "codex"} or any(
        account.provider not in PROVIDERS
        or agent not in PROVIDERS[account.provider].agents
        or account.kind != PROVIDERS[account.provider].kind
        for account in after
    ):
        raise DeliveryError("This agent cannot use the selected account.")
    if before == after and retry is None:
        return
    if agent == "hermes":
        from .agents.hermes_delivery import sync_hermes

        await sync_hermes(runtime, before, after, retry=retry, logout=logout)
    else:
        from .agents.tool_delivery import sync_tool

        await sync_tool(runtime, agent, before, after, retry=retry, logout=logout)


async def external_accounts(runtime: Runtime) -> list[tuple[str, str]]:
    from .agents.hermes_delivery import hermes_external
    from .agents.tool_delivery import opencode_external

    results = await asyncio.gather(
        hermes_external(runtime), opencode_external(runtime), return_exceptions=True
    )
    return [
        (agent, provider)
        for agent, rows in zip(("hermes", "opencode"), results, strict=True)
        if isinstance(rows, list)
        for provider in rows
        if provider in PROVIDERS
    ]


async def delivery_problems(
    runtime: Runtime, agent: AccountAgent, chosen: dict[str, Delivery],
) -> dict[str, str]:
    """Read profile-owned metadata without starting a repair or reading a login file."""
    from .agents.hermes_delivery import hermes_problems
    from .agents.tool_delivery import codex_problems, opencode_problems

    if not chosen:
        return {}
    try:
        if agent == "hermes":
            return await hermes_problems(runtime, chosen)
        if agent == "opencode":
            return await opencode_problems(runtime, chosen)
        return await codex_problems(runtime, chosen)
    except Exception:
        return dict.fromkeys(chosen, "Unable to verify the selected agent connection. Check the agent.")
