"""Verified but unpublished Wiki blocks, kept separately from page and checkpoint data."""
from __future__ import annotations

from pydantic import BaseModel

from ..markdown.page import BlockKind


class PartialWikiBlock(BaseModel):
    id: str
    kind: BlockKind
    section: str | None
    text: str
    quotes: tuple[tuple[int, str], ...]
