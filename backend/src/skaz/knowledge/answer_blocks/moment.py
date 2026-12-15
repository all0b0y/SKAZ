"""One playable interval of a cited recording with a verbatim excerpt."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import Field, model_validator

from ..markdown.text import format_timestamp
from . import md
from .base import BlockSpec, Items, KbBlockItem, MediaIn, clean, envelope


class MomentIn(MediaIn):
    type: Literal["moment"]
    start_ms: int = Field(strict=True, ge=0, description="Start in milliseconds within the cited fragment.")
    end_ms: int = Field(strict=True, gt=0, description="End in milliseconds within the same fragment.")
    text: str = Field(min_length=1, max_length=1000, description="Verbatim words from the transcript.")

    @model_validator(mode="after")
    def _ordered(self) -> MomentIn:
        if self.start_ms >= self.end_ms:
            raise ValueError("The recording must end after its start.")
        return self


class KbMomentBlock(KbBlockItem):
    kind: Literal["moment"]
    title: str | None
    material_id: str
    start_ms: int
    end_ms: int
    text: str


def build(data: dict[str, Any], items: Items) -> KbMomentBlock:
    block: MomentIn = envelope(MomentIn, data)
    text = clean(block.text)
    ids = block.checked(items, lambda checker, i: bool(text) and checker.moment(
        i, block.material_id, block.start_ms, block.end_ms, text))
    return KbMomentBlock(**ids.out(), kind="moment", title=block.title, material_id=block.material_id,
                         start_ms=block.start_ms, end_ms=block.end_ms, text=text)


def markdown(block: KbMomentBlock, refs: md.Refs) -> list[str]:
    times = f"{format_timestamp(block.start_ms)}–{format_timestamp(block.end_ms)}"
    return [*md.title(block.title), f"> {md.text(block.text)}", ">", f"> {times}{refs.of(block)}"]


SPEC = BlockSpec(
    name="moment",
    when="a short playable passage of a recording with the exact words from its transcript",
    schema=MomentIn,
    example={"type": "moment", "material_id": "mat-1a2b3c", "start_ms": 1_102_000, "end_ms": 1_120_000,
             "text": "Вспоминать труднее, чем перечитывать, и именно поэтому это работает.",
             "cite": "m:mat-1a2b3c:41"},
    build=build,
    markdown=markdown,
)
