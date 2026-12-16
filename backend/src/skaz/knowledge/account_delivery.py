"""Connect account changes to the CLI installations belonging to the current SKAZ profile."""

from __future__ import annotations

import asyncio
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


async def rehome_agents(runtime: Runtime, hermes: list[Delivery]) -> None:
    from .agents.hermes_delivery import rehome_hermes

    await rehome_hermes(runtime, hermes)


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
