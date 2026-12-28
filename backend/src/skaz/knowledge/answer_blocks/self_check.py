"""One multiple-choice question with a checked explanation."""
from __future__ import annotations

from string import ascii_uppercase
from typing import Annotated, Any, Literal

from pydantic import Field, model_validator

from ..study.wording import reword
from . import md
from .base import MAX_CITES, BlockIn, BlockSpec, ItemIn, Items, KbBlockItem, clean, required, tokens


class SelfCheckIn(BlockIn, ItemIn):
    type: Literal["self_check"]
    question: str = Field(min_length=1, max_length=1_000)
    options: list[Annotated[str, Field(min_length=1, max_length=1_000)]] = Field(
        min_length=2, max_length=6, description="Distinct choices in display order. Only one is correct.")
    answer: int = Field(strict=True, ge=0, description="Zero-based index of the correct choice.")
    why: str = Field(min_length=1, max_length=1_000, description="Explain the answer. Cite its source.")

    @model_validator(mode="after")
    def _choices(self) -> SelfCheckIn:
        if self.answer >= len(self.options):
            raise ValueError("The answer must identify one of the options.")
        # Items extracts references from scalar text. Include the nested options as well.
        if self.cite is None:
            refs = [ref for value in (self.question, *self.options, self.why) for ref in tokens(value)]
            if refs:
                self.cite = refs[:MAX_CITES]
                self.basis = None
            else:
                self.basis = "agent"
        # An answer is not refused over its wording; the introduction («Согласно лекции…») just goes.
        self.question = reword(self.question) or self.question
        self.options = [clean(value) for value in self.options]
        if not all(self.options) or len(set(self.options)) != len(self.options):
            raise ValueError("Each option must be nonempty and distinct.")
        return self


class KbSelfCheckBlock(KbBlockItem):
    kind: Literal["self_check"]
    title: str | None
    question: str
    options: list[str]
    answer: int
    why: str


def build(data: dict[str, Any], items: Items) -> KbSelfCheckBlock:
    # Removing just one bad choice would change the meaning of the answer index.
    ids, check = required(items.item(SelfCheckIn, data, "q"), "The question")
    return KbSelfCheckBlock(**ids.out(), kind="self_check", title=check.title, question=check.question,
                            options=check.options, answer=check.answer, why=check.why)


def markdown(block: KbSelfCheckBlock, refs: md.Refs) -> list[str]:
    lines = [*md.title(block.title), f"**{md.text(block.question)}**", ""]
    for i, option in enumerate(block.options):
        lines.append(f"- {ascii_uppercase[i]}. {md.text(option)}")
    lines.extend(["", f"**{ascii_uppercase[block.answer]}. {md.text(block.options[block.answer])}** "
                      f"{md.text(block.why)}{refs.of(block)}"])
    return lines


SPEC = BlockSpec(
    name="self_check",
    when="one multiple-choice question to check understanding of the answer, with an explanation",
    schema=SelfCheckIn,
    example={
        "type": "self_check",
        "question": "Which activity is retrieval practice?",
        "options": ["Reread a chapter", "Close the book and recall it", "Highlight the main points"],
        "answer": 1,
        "why": "You retrieve the ideas from memory before checking them against the book.",
        "cite": "m:mat-doc:5",
    },
    build=build,
    markdown=markdown,
)
