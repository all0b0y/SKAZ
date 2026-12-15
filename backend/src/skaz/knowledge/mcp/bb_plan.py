"""A plan travels in the ACP tool call itself. There is no separate plan store."""
from typing import Literal, Self

from pydantic import Field, model_validator

from ..agents.tools import SkazTool, _Args
from .bb_models import ProviderId


class _Step(_Args):
    text: str = Field(min_length=1, max_length=200)
    status: Literal["pending", "in_progress", "completed"]


class _Plan(_Args):
    steps: list[_Step] = Field(min_length=1, max_length=20)

    @model_validator(mode="after")
    def single_active_step(self) -> Self:
        if sum(step.status == "in_progress" for step in self.steps) > 1:
            raise ValueError("Only one step can be in progress.")
        return self


PLAN = SkazTool(
    "skaz_plan",
    "Show or update the full plan for this turn. Send all steps each time, at most one in progress.",
    _Plan, handler=lambda _kb, _args: {"ok": True}, own_data=True,
)

PLANNERS: dict[ProviderId, str] = {
    "codex": "update_plan",
    "acp-hermes-agent": PLAN.name,
    "acp-opencode": "todowrite",
}
