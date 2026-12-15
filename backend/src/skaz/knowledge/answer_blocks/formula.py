"""A TeX expression with individually checked explanations of its symbols."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from . import md
from .base import BlockError, BlockIn, BlockSpec, ItemIn, Items, KbBlockItem, clean, envelope

MAX_SYMBOLS = 30


class FormulaSymbolIn(ItemIn):
    symbol: str = Field(min_length=1, max_length=80, description="The symbol as it appears in the formula.")
    text: str = Field(min_length=1, max_length=300, description="Its meaning and unit, if any.")


class FormulaEnvelope(BlockIn):
    type: Literal["formula"]
    tex: str = Field(min_length=1, max_length=1200, description="One TeX expression without math delimiters.")
    symbols: list[Any] = Field(min_length=1, max_length=MAX_SYMBOLS)


class FormulaIn(FormulaEnvelope):
    symbols: list[FormulaSymbolIn] = Field(min_length=1, max_length=MAX_SYMBOLS,
                                           description="Explain each symbol in the formula.")


class KbFormulaSymbol(KbBlockItem):
    symbol: str
    text: str


class KbFormulaBlock(BaseModel):
    kind: Literal["formula"]
    title: str | None
    tex: str
    symbols: list[KbFormulaSymbol]


def build(data: dict[str, Any], items: Items) -> KbFormulaBlock:
    block = envelope(FormulaEnvelope, data)
    tex = clean(block.tex)
    if not tex:
        raise BlockError("Invalid block data: tex: the formula cannot be empty.")
    symbols = [KbFormulaSymbol(**ids.out(), symbol=entry.symbol, text=entry.text)
               for ids, entry in items.many(FormulaSymbolIn, block.symbols, "s")]
    return KbFormulaBlock(kind="formula", title=block.title, tex=tex, symbols=symbols)


def markdown(block: KbFormulaBlock, refs: md.Refs) -> list[str]:
    return [*md.title(block.title), md.line(block.tex), "",
            *(f"- **{md.text(entry.symbol)}** — {md.text(entry.text)}{refs.of(entry)}"
              for entry in block.symbols)]


SPEC = BlockSpec(
    name="formula",
    when="a formula with each symbol explained in words",
    schema=FormulaIn,
    example={
        "type": "formula",
        "title": "Следующий интервал в SM-2",
        "tex": r"I_n = I_{n-1} \cdot EF",
        "symbols": [
            {"symbol": "I_n", "text": "новый интервал, в днях", "cite": "m:mat-doc:1"},
            {"symbol": "I_{n-1}", "text": "прошлый интервал, в днях", "cite": "m:mat-doc:1"},
            {"symbol": "EF", "text": "фактор лёгкости, не меньше 1,3", "cite": "m:mat-doc:1"},
        ],
    },
    build=build,
    markdown=markdown,
)
