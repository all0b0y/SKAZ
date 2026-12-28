"""Questions the available sources leave open, each with an Explore search query."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator

from . import md
from .base import BlockIn, BlockSpec, ItemIn, Items, KbBlockItem, envelope

MAX_GAPS = 12


class GapIn(ItemIn):
    text: str = Field(min_length=1, max_length=300, description="What the sources did not answer.")
    query: str = Field(min_length=1, max_length=300, description="A standalone search query for Explore.")

    @model_validator(mode="after")
    def _missing_evidence(self) -> GapIn:
        # Identifying a gap is the agent's observation. Never invent a citation for absent evidence.
        if self.cite is None:
            self.basis = "agent"
        return self


class GapsEnvelope(BlockIn):
    type: Literal["gaps"]
    items: list[Any] = Field(min_length=1, max_length=MAX_GAPS)


class GapsIn(GapsEnvelope):
    items: list[GapIn] = Field(min_length=1, max_length=MAX_GAPS)


class KbGapItem(KbBlockItem):
    text: str
    query: str


class KbGapsBlock(BaseModel):
    kind: Literal["gaps"]
    title: str | None
    items: list[KbGapItem]


def build(data: dict[str, Any], items: Items) -> KbGapsBlock:
    block = envelope(GapsEnvelope, data)
    gaps = [KbGapItem(**ids.out(), text=gap.text, query=gap.query)
            for ids, gap in items.many(GapIn, block.items, "g")]
    return KbGapsBlock(kind="gaps", title=block.title, items=gaps)


def markdown(block: KbGapsBlock, refs: md.Refs) -> list[str]:
    return [*md.title(block.title),
            *(f"- {md.text(gap.text)} ({md.text(gap.query)}){refs.of(gap)}" for gap in block.items)]


SPEC = BlockSpec(
    name="gaps",
    when="questions the library does not answer, with a search query for each missing topic",
    schema=GapsIn,
    example={
        "type": "gaps",
        "title": "В библиотеке об этом нет",
        "items": [
            {"text": "Сколько ответов нужно FSRS для подстройки", "query": "FSRS minimum review history"},
            {"text": "Работает ли это для музыкальных навыков", "query": "retrieval practice music skills"},
        ],
    },
    build=build,
    markdown=markdown,
)
