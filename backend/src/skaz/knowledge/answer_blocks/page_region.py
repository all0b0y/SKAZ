"""An identified area of a page from a stored document."""
from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import Field, model_validator

from . import md
from .base import BlockSpec, Items, KbBlockItem, MediaIn, clean, envelope

_Ratio = Annotated[float, Field(strict=True, ge=0, le=1, allow_inf_nan=False)]


class PageRegionIn(MediaIn):
    type: Literal["page_region"]
    page: int = Field(strict=True, ge=1, description="One-based page number of the cited fragment.")
    box: list[_Ratio] = Field(min_length=4, max_length=4,
                              description="[left, top, width, height] as fractions of that page.")
    caption: str = Field(min_length=1, max_length=600, description="A short caption for the excerpt.")

    @model_validator(mode="after")
    def _fits(self) -> PageRegionIn:
        x, y, width, height = self.box
        if width <= 0 or height <= 0 or x + width > 1 or y + height > 1:
            raise ValueError("The box must have a positive area inside the page.")
        return self


class KbPageRegionBlock(KbBlockItem):
    kind: Literal["page_region"]
    title: str | None
    material_id: str
    page: int
    box: list[float]
    caption: str


def build(data: dict[str, Any], items: Items) -> KbPageRegionBlock:
    block: PageRegionIn = envelope(PageRegionIn, data)
    caption = clean(block.caption)
    ids = block.checked(items, lambda checker, i: bool(caption) and checker.page_region(
        i, block.material_id, block.page))
    return KbPageRegionBlock(**ids.out(), kind="page_region", title=block.title,
                             material_id=block.material_id, page=block.page, box=block.box, caption=caption)


def markdown(block: KbPageRegionBlock, refs: md.Refs) -> list[str]:
    return [*md.title(block.title), f"{md.line(block.caption)} (p. {block.page}){refs.of(block)}"]


SPEC = BlockSpec(
    name="page_region",
    when="a figure, table or paragraph taken directly from a cited document page",
    schema=PageRegionIn,
    example={"type": "page_region", "material_id": "mat-4d5e6f", "page": 76,
             "box": [0.12, 0.2, 0.76, 0.35], "caption": "Über das Gedächtnis, 1885",
             "cite": "m:mat-4d5e6f:2"},
    build=build,
    markdown=markdown,
)
