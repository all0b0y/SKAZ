"""A science stop as the contract's HTTP answer, for routes and services that answer a request directly."""

from __future__ import annotations

from typing import TYPE_CHECKING

from .protocols import ScienceConsentRequired, ScienceDailyLimit, ScienceStop

if TYPE_CHECKING:
    from ..api.contract_routes import ContractFailure


def stop_failure(stop: ScienceStop) -> ContractFailure:
    """403 consent, 429 the OpenAlex day limit, else 502 provider unavailable (never another provider)."""
    # Loading the API registers the science routes, which import this function.
    from ..api.contract_routes import ContractFailure

    if isinstance(stop, ScienceConsentRequired):
        return ContractFailure(403, "consent_required")
    if isinstance(stop, ScienceDailyLimit):
        return ContractFailure(429, "openalex_daily_limit")
    return ContractFailure(502, "provider_unavailable")
