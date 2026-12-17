"""Connect account changes to the CLI installations belonging to the current SKAZ profile."""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

from .account_providers import PROVIDERS, Delivery, DeliveryError

if TYPE_CHECKING:
    from ..runtime import Runtime


async def sync_agent(runtime: Runtime, agent: str, before: list[Delivery], after: list[Delivery]) -> None:
    if agent not in {"hermes", "opencode", "codex"} or any(
        account.provider not in PROVIDERS
        or agent not in PROVIDERS[account.provider].agents
        or account.kind != PROVIDERS[account.provider].kind
        for account in after
    ):
        raise DeliveryError("This agent cannot use the selected account.")
    if before == after:
        return
    if agent == "hermes":
        from .agents.hermes_delivery import sync_hermes

        await sync_hermes(runtime, before, after)
    else:
        from .agents.tool_delivery import sync_tool

        await sync_tool(runtime, agent, before, after)


async def reconcile_agents(runtime: Runtime, accounts: dict[str, list[Delivery]]) -> dict[str, str]:
    """Make Hermes and OpenCode use exactly the keys saved in SKAZ. Returns what failed, per agent."""
    from .agents.hermes_delivery import reconcile_hermes
    from .agents.opencode import OpenCodeEngine
    from .agents.tool_delivery import reconcile_opencode

    async def opencode() -> None:
        engine = runtime.kb_agents.registry.engines.get("opencode")
        if isinstance(engine, OpenCodeEngine) and any(a.kind == "key" for a in accounts.get("opencode", [])):
            await reconcile_opencode(engine, accounts["opencode"])

    results = await asyncio.gather(reconcile_hermes(runtime, accounts.get("hermes", [])), opencode(),
                                   return_exceptions=True)
    problems: dict[str, str] = {}
    for agent, result in zip(("hermes", "opencode"), results, strict=True):
        if isinstance(result, DeliveryError):
            problems[agent] = str(result)
        elif isinstance(result, BaseException):
            name = "Hermes" if agent == "hermes" else "OpenCode"
            logging.getLogger(__name__).warning(
                "%s could not check its keys: %s", name, type(result).__name__)
            problems[agent] = f"{name} could not check its keys. Check {name} and try again."
    return problems


async def remove_external(runtime: Runtime, agent: str, provider: str) -> None:
    """Remove an account that was added in the agent itself."""
    if agent == "hermes":
        from .agents.hermes_delivery import remove_hermes_external

        await remove_hermes_external(runtime, provider)
    elif agent == "opencode":
        from .agents.tool_delivery import remove_opencode_external

        await remove_opencode_external(runtime, provider)
    else:
        raise DeliveryError("Remove this account in the agent itself.")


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
