"""Decision models on OpenRouter, from its public catalogue (no key, no user data in the request).

The list changes every week, so SKAZ keeps none of its own. Left out are moving aliases (``~…-latest``:
a new release must not change decisions by itself), models that are about to be switched off, and
detectors that answer one fixed question.
"""
from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any

import httpx

CATALOG_URL = "https://openrouter.ai/api/v1/models?output_modalities=decisions"
KEEP_S = 3600.0
TIMEOUT_S = 15.0
#: Not general deciders: an AI-text detector, and classifiers without the choice question.
UNSUITABLE = ("morph/prism", "respan/")
UNAVAILABLE = "SKAZ couldn't load OpenRouter's list of decision models. Try again later."


class CatalogUnavailable(Exception):
    def __init__(self) -> None:
        super().__init__(UNAVAILABLE)
        self.message = UNAVAILABLE


@dataclass(frozen=True)
class CloudModel:
    id: str
    name: str
    #: US dollars per million input tokens; ``None`` when the catalogue doesn't say.
    price: float | None
    context: int


def _price(value: Any) -> float | None:
    try:
        return round(float(value) * 1_000_000, 4)
    except (TypeError, ValueError):
        return None


def read_catalog(body: Any) -> list[CloudModel]:
    """The usable models of a catalogue answer, by name. Entries of another shape are skipped."""
    rows = body.get("data") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        raise CatalogUnavailable()
    models: list[CloudModel] = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str):
            continue
        model_id = row["id"]
        architecture, pricing = row.get("architecture"), row.get("pricing")
        outputs = architecture.get("output_modalities") if isinstance(architecture, dict) else None
        if (model_id.startswith("~") or model_id.startswith(UNSUITABLE) or row.get("expiration_date")
                or not isinstance(outputs, list) or "decisions" not in outputs):
            continue
        context = row.get("context_length")
        models.append(CloudModel(
            id=model_id, name=str(row.get("name") or model_id),
            price=_price(pricing.get("prompt")) if isinstance(pricing, dict) else None,
            context=context if isinstance(context, int) else 0))
    return sorted(models, key=lambda model: model.name.casefold())


class DecisionCatalog:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self._http = http
        self._kept: tuple[float, list[CloudModel]] | None = None

    async def models(self) -> list[CloudModel]:
        if self._kept is not None and time.monotonic() - self._kept[0] < KEEP_S:
            return self._kept[1]
        try:
            response = await self._http.get(CATALOG_URL, timeout=TIMEOUT_S)
            body = response.json() if response.status_code == 200 else None
        except (httpx.HTTPError, ValueError) as error:
            raise CatalogUnavailable() from error
        models = read_catalog(body)
        self._kept = (time.monotonic(), models)
        return models
