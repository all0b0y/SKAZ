"""Compare statements by the passages they cite, across the concept pages of one material."""
from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass, field, replace

from ..markdown.page import Block, BlockKind, PageDocument
from ..markdown.text import normalize_text, quote_in_fragment
from .checks import CheckedBlock
from .pages import ConceptUpdate, block_prefix
from .repetition import mark

_WORD = re.compile(r"\w+(?:[.,]\d+)*[#♯+]*")
_QUALIFIER = re.compile(
    r"\b(?:неверно|неправда|ложно|ошибочно|wrong|false|incorrect|"
    r"[кмсн]?[мг][²³]?|мл|мс|гц|квт|вт|[ckmµ]?m[gl²³]?|kg|hz|kw|mph|"
    r"(?:кило|милли|санти)?(?:метр|грамм|литр|секунд|градус|процент|джоул|кельвин|"
    r"ватт|вольт|герц|ньютон|паскал|ампер|мол[ьяе])\w*|"
    r"(?:kilo|milli|centi)?(?:metre|meter|gram|litre|liter|second|degree|percent|joule|kelvin|"
    r"watt|volt|hertz|newton|pascal|ampere|mole)s?)\b",
    re.IGNORECASE,
)


def _same_passage(a: str, b: str, fragment: str, body_a: str, body_b: str, title: str) -> bool:
    """Compare actual spans, never just the vocabulary of two sentences."""
    if a == b:
        return True
    i, j = fragment.find(a), fragment.find(b)
    if min(i, j) < 0 or fragment.rfind(a) != i or fragment.rfind(b) != j:
        return False
    start, end = max(i, j), min(i + len(a), j + len(b))
    if start >= end:
        return False
    # A smaller cut must not swallow an operator, quantity, name or qualification.
    left, right = mark(a), mark(b)
    if (left.facts != right.facts or left.notation != right.notation
            or _QUALIFIER.findall(a) != _QUALIFIER.findall(b)):
        return False
    if re.search(r"[.!?;]\s", fragment[min(i, j):max(i + len(a), j + len(b))]):
        return False
    for quote in (a, b):
        first = _WORD.search(quote)
        if (first and first[0][0].isupper() and first[0] not in fragment[start:end]
                and first[0] not in _WORD.findall(title)):
            return False
    words = list(_WORD.finditer(fragment, min(i, j), max(i + len(a), j + len(b))))
    common = [w for w in words if w.start() >= start and w.end() <= end]
    if not common:
        return False
    shorter = min(len(_WORD.findall(a)), len(_WORD.findall(b)))
    return len(common) == shorter or (len(common) >= 2 and len(common) * 2 > shorter)


@dataclass
class Passages:
    """Within a fragment two independent quotes must remain independent evidence."""

    # A connection can reuse a definition's evidence without replacing the definition.
    text: dict[int, str]
    quotes: dict[tuple[BlockKind, int], set[tuple[str, str, str]]] = field(default_factory=dict)

    def add(self, block: Block, material_id: str, title: str = "") -> None:
        for cite in block.cites:
            if cite.material_id == material_id and cite.quote:
                self.quotes.setdefault((block.kind, cite.seg), set()).add(
                    (normalize_text(cite.quote), block.body.partition(" [[")[0], title))

    def protect(self, document: PageDocument, material_id: str) -> None:
        for block in document.blocks():
            if block.owner == "user_edited" or block.retired or not block.hash_matches():
                self.add(block, material_id, document.meta.title)

    def covers(self, kind: BlockKind, seg: int, quote: str, body: str, title: str = "") -> bool:
        text = normalize_text(quote)
        candidates = self.quotes.get((kind, seg))
        if not text or not candidates:
            return False
        fragment = self.text.get(seg, "")
        return any(_same_passage(text, q, fragment, body.partition(" [[")[0], other, title or page)
                   for q, other, page in candidates)

    def overlaps(self, block: Block, material_id: str) -> bool:
        return any(c.material_id == material_id and self.covers(block.kind, c.seg, c.quote or "", block.body)
                   for c in block.cites)


@dataclass
class Contribution:
    material_id: str
    text: dict[int, str]
    protected: Passages = field(init=False)
    written: Passages = field(init=False)
    published: set[str] = field(default_factory=set)
    pending_moves: set[str] = field(default_factory=set)

    def __post_init__(self) -> None:
        self.text = {seg: normalize_text(value) for seg, value in self.text.items()}
        self.protected = Passages(self.text)
        self.written = Passages(self.text)

    def allowed(self, block: CheckedBlock) -> bool:
        return not any(self.protected.covers(block.kind, seg, quote, block.text)
                       for seg, quote in block.quotes)

    def keep(self, block: Block, replaced: Passages, title: str) -> bool:
        if block.id in self.published:
            return True
        cites = [c for c in block.cites if c.material_id == self.material_id]
        return block.kind in ("from_source", "connection") and bool(cites) and all(
            c.quote and quote_in_fragment(c.quote, self.text.get(c.seg, ""))
            and not replaced.covers(block.kind, c.seg, c.quote, block.body, title)
            and not self.protected.covers(block.kind, c.seg, c.quote, block.body, title)
            for c in cites)

    def reconcile(self, document: PageDocument, update: ConceptUpdate, *,
                  stable: bool) -> tuple[ConceptUpdate, set[str]]:
        """Reconcile just this destination. A move is only real once the other file was saved."""
        prefix = block_prefix(self.material_id)
        previous = {(b.kind, b.body, b.cites): b for b in document.blocks()
                    if stable and b.owner == "agent" and b.id.startswith(prefix) and b.hash_matches()}
        local = Passages(self.text)
        keep = set()
        blocks = []
        for block in update.blocks:
            local.add(block, self.material_id)
            old = previous.pop((block.kind, block.body, block.cites), None)
            if old is not None:
                keep.add(old.id)
            blocks.append(old or block)
        for old_block in document.blocks():
            if old_block.id not in keep and self.keep(old_block, local, document.meta.title):
                keep.add(old_block.id)
                self.pending_moves.add(document.meta.skaz_id)
        return replace(update, blocks=blocks), keep

    def saved(self, blocks: Iterable[Block]) -> None:
        for block in blocks:
            self.published.add(block.id)
            self.written.add(block, self.material_id)
