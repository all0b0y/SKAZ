"""Resolve the account for a concrete agent and model without modifying the agent."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

from .account_delivery import delivery_problems
from .account_models import AccountAgent, KbAccount
from .account_providers import Delivery
from .account_store import Book
from .agents.model_prefs import model_provider

if TYPE_CHECKING:
    from ..runtime import Runtime

_ALIASES = {
    "openai-codex": "chatgpt", "github-copilot": "copilot", "google": "gemini",
    "google-gemini": "gemini", "nousresearch": "nous", "lm-studio": "lmstudio",
    "lm_studio": "lmstudio", "moonshotai": "moonshot", "codex": "openai",
    "openai-api": "openai", "kimi-coding": "moonshot", "vercel": "ai-gateway",
    "nebius": "nebius-token-factory", "fireworks-ai": "fireworks", "novita-ai": "novita",
}


def slot_for(agent: AccountAgent, provider: str) -> str:
    return "openai" if provider == "chatgpt" and agent != "hermes" else provider


def model_slot(agent: AccountAgent, model: str | None) -> str | None:
    if agent == "codex":
        return "openai"
    if not model:
        return None
    name = model_provider(agent, model).lower()
    if agent == "opencode" and model.startswith("opencode/"):
        return "opencode-zen"
    if name == agent:
        return None
    return slot_for(agent, _ALIASES.get(name, name))


def selected_accounts(book: Book, agent: AccountAgent) -> dict[str, str]:
    selected: dict[str, str] = {}
    for ident in book.agents[agent]:
        row = book.accounts[ident]
        # A refused browser sign-in must continue to block an implicit switch to a paid key.
        if row.kind != "signin" and row.state == "refused":
            continue
        selected.setdefault(slot_for(agent, row.provider), ident)
    return selected


def credential(row: KbAccount, values: dict[str, str]) -> Delivery:
    key = values.get("account:" + row.id) if row.kind == "key" else None
    return Delivery(row.id, row.provider, row.kind, row.base_url, key)


async def route_issues(
    runtime: Runtime, book: Book, agent: AccountAgent, values: dict[str, str],
    selected: dict[str, str], *, only: str | None = None,
) -> dict[str, str]:
    """Report failures for the requested provider only, including intentionally disconnected routes."""
    failures = {
        slot: "This connection was disconnected in SKAZ. Choose an account before continuing."
        for owner, slot in book.paused if owner == agent and slot not in selected
        and (only is None or only == slot)
    }
    for ident in book.agents[agent]:
        row = book.accounts[ident]
        slot = slot_for(agent, row.provider)
        if slot not in selected and (only is None or only == slot):
            failures[slot] = "No working account is selected. Check or replace the refused key."
    chosen: dict[str, Delivery] = {}
    for slot, ident in selected.items():
        if only is not None and slot != only:
            continue
        row = book.accounts[ident]
        item = credential(row, values)
        state = row.agent_states.get(agent, row.state) if row.kind == "signin" else row.state
        if item.kind == "key" and not item.key:
            failures[slot] = "Could not read the selected account key from SKAZ."
        elif state == "refused":
            failures[slot] = "The selected sign-in was refused. Sign in again or choose another account."
        elif state != "ok":
            failures[slot] = "The selected account has not been verified. Check it before continuing."
        else:
            chosen[slot] = item
    if chosen:
        failures.update(await delivery_problems(runtime, agent, chosen))
    return failures


def account_revision(data: Path) -> str | None:
    folder = data / "agents"
    marker = folder / "accounts-revision"
    if folder.is_symlink() or marker.is_symlink():
        raise OSError("Invalid account revision.")
    try:
        with marker.open("rb") as stream:
            raw = stream.read(33)
    except FileNotFoundError:
        return None
    if len(raw) != 32 or any(byte not in b"0123456789abcdef" for byte in raw):
        raise OSError("Invalid account revision.")
    return raw.decode("ascii")
