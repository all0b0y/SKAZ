"""Profile account endpoints. Never return a submitted request or untrusted exception text."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException

from ...routes.deps import RuntimeDep
from ..account_models import (
    AccountAgent,
    AccountId,
    KbAccountCreate,
    KbAccountPatch,
    KbAccounts,
    KbAgentAccounts,
)
from ..account_service import AccountError, Command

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
