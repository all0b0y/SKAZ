"""Connect account changes to the CLI installations belonging to the current SKAZ profile."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

from .account_models import AccountAgent
from .account_providers import PROVIDERS, Delivery, DeliveryError

if TYPE_CHECKING:
    from ..runtime import Runtime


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
