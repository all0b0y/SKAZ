"""Profile account endpoints. Never return a submitted request or untrusted exception text."""
from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, HTTPException, Query

from ...routes.deps import RuntimeDep
from ..account_models import (
    AccountAgent,
    AccountId,
    AccountReadiness,
    KbAccountCreate,
    KbAccountPatch,
    KbAccounts,
    KbAgentAccounts,
)
from ..account_service import AccountError, Command, Detach

router = APIRouter(prefix="/kb", tags=["kb"])


async def _run(runtime: RuntimeDep, command: Command | None = None, ident: str = "") -> KbAccounts:
    try:
        return await runtime.accounts.apply(command, ident)
    except AccountError as error:
        raise HTTPException(error.status, str(error)) from None
    except Exception:
        raise HTTPException(503, "Could not access the provider accounts. Try again.") from None


@router.get("/accounts")
async def list_accounts(runtime: RuntimeDep) -> KbAccounts:
    return await _run(runtime)


@router.get("/accounts/route/{agent}", include_in_schema=False)
async def check_route(
    runtime: RuntimeDep, agent: AccountAgent,
    provider: Annotated[str | None, Query(pattern=r"^[A-Za-z0-9_.-]{1,80}$")] = None,
    free: bool = False,
) -> AccountReadiness:
    """Electron main only. No credential material, unrelated catalogs or external account lists."""
    try:
        return await runtime.accounts.readiness(agent, "openai" if agent == "codex" else provider, free=free)
    except Exception:
        raise HTTPException(503, "Could not confirm the selected account.") from None


@router.post("/accounts")
async def add_account(runtime: RuntimeDep, body: KbAccountCreate) -> KbAccounts:
    return await _run(runtime, body)


@router.patch("/accounts/{id}")
async def change_account(runtime: RuntimeDep, id: AccountId, body: KbAccountPatch) -> KbAccounts:
    return await _run(runtime, body, id)


@router.delete("/accounts/{id}")
async def remove_account(runtime: RuntimeDep, id: AccountId) -> KbAccounts:
    return await _run(runtime, "remove", id)


@router.post("/accounts/{id}/check")
async def check_account(runtime: RuntimeDep, id: AccountId) -> KbAccounts:
    return await _run(runtime, "check", id)


@router.put("/agents/{agent}/accounts")
async def assign_accounts(runtime: RuntimeDep, agent: AccountAgent, body: KbAgentAccounts) -> KbAccounts:
    return await _run(runtime, body, agent)


@router.delete("/agents/{agent}/accounts/{id}")
async def sign_out(runtime: RuntimeDep, agent: AccountAgent, id: AccountId) -> KbAccounts:
    return await _run(runtime, Detach(agent), id)


@router.put("/accounts/{id}/direct")
async def select_direct(runtime: RuntimeDep, id: AccountId) -> KbAccounts:
    return await _run(runtime, "direct", id)

@router.delete("/accounts/{id}/direct")
async def disconnect_direct(runtime: RuntimeDep, id: AccountId) -> KbAccounts:
    return await _run(runtime, "disconnect_direct", id)

@router.delete("/agents/{agent}/accounts/{id}/assignment")
async def disconnect_signin(runtime: RuntimeDep, agent: AccountAgent, id: AccountId) -> KbAccounts:
    return await _run(runtime, Detach(agent, logout=False), id)
