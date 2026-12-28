"""Compose neutral, authorized material evidence once, before releasing a BB request."""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass

from ..agents.context_parts import ContextKind
from ..agents.prompting import untrusted_block
from ..chats.context import recent_minutes
from ..permissions.source_scope import SourceScope
from ..research.collect import Evidence, collect
from ..research.intent import ResearchPlan, plan
from ..research.stages import enabled
from ..research.tables import Result, survey, verify
from .bb_bindings import BbBindingConflict, BbChatBindings
from .bb_delivery import Delivery
from .bb_explore import explore_scope
from .bb_models import BbCompose

_PRICE_CLAIM = re.compile(
    r"[$€₽]?\s*\d+(?:[.,]\d+)?(?:\s*(?:доллар\w*|руб\w*|евро|usd|eur|rub|[$€₽]))?", re.I
)


@dataclass(frozen=True)
class Preparation:
    task: ResearchPlan
    evidence: Evidence
    revision: str
    calculation: Result | None
    selected: bool

    def _sources(self) -> tuple[str, ...]:
        # The denominator, schema and exclusions depend on more than the winning rows.
        # Preserve every contributing passage for the later authorization check.
        return tuple(dict.fromkeys(part.ref for part in self.evidence.passages))

    def metadata(self, checked: bool) -> str:
        return self._receipt(checked)[1]

    def _receipt(self, checked: bool) -> tuple[bool, str]:
        result = self.calculation
        fields: dict[str, object] = {
            "matched": len(self.evidence.candidates),
            "read": len(self.evidence.read),
            "failed": self.evidence.failed,
            "partial": self.evidence.partial,
            "verified": checked,
        }
        if self.task.independent:
            fields["independent"] = True
        if result:
            fields["aggregate"] = (
                {
                    "verified": True,
                    "statistic": result.statistic,
                    "value": result.value,
                    "cutoff": result.boundary,
                    "unit": result.unit if re.fullmatch(r"[a-zA-Z]{3}|[₽€$]", result.unit) else "",
                    "objects": result.count,
                    "missing": result.omitted,
                    "take": result.take,
                    "limits": result.facts()["targets"],
                    "percentile": float(result.percentile),
                    "ties": result.ties,
                    "prices": [str(n) for n in result.numbers[: result.take]]
                    if result.statistic == "mean" and result.take <= 12
                    else [],
                    "compare": bool(_PRICE_CLAIM.fullmatch(self.task.claim)),
                    "refs": result.refs,
                    "sources": self._sources(),
                    "ru": bool(re.search("[а-яА-Я]", self.task.question)),
                    "ambiguous": self.ambiguous(),
                }
                if checked
                else {"verified": False, "ru": bool(re.search("[а-яА-Я]", self.task.question))}
            )
        token = "SKAZ local evidence v1 " + json.dumps(fields, ensure_ascii=False, separators=(",", ":"))
        if checked and len(token.encode("utf-8")) > 90_000:
            return self._receipt(False)
        return checked, token

    def ambiguous(self) -> bool:
        return bool(
            self.calculation
            and self.calculation.statistic == "mean"
            and "%" in self.task.question
            and not re.search("средн|average|mean", self.task.question, re.I)
        )

    def instructions(self, checked: bool, *, delivery: Delivery | None = None,
                     source_chars: Counter[ContextKind] | None = None) -> str:
        parts = []
        if self.evidence.failed or self.evidence.partial:
            parts.append("The first local pass is incomplete. Do not claim exhaustive coverage.")
        if self.calculation:
            if checked:
                if self.ambiguous():
                    parts.append("No single measure was requested. Label both the group mean and cutoff.")
                parts.append(
                    "Independent calculation on the observed comparable records. Report the "
                    "denominator, definition, units and missing coverage. A group mean, the "
                    "cutoff and a percentile are different. A missing price prevents a "
                    "conclusion about the whole population. Use the original supporting rows."
                )
                facts = json.dumps(self.calculation.facts(), ensure_ascii=False)
                parts.append(untrusted_block("checked table result", facts))
                if source_chars is not None:
                    refs = self.calculation.refs
                    wiki = refs and all(ref.startswith("⟦p:") for ref in refs)
                    source_chars["wiki" if wiki else "materials"] += len(facts)
            else:
                parts.append("Independent arithmetic check failed. Do not publish an unverified statistic.")
        elif self.task.exhaustive and self.evidence.passages:
            parts.append(
                "No checked table result. The data could not establish a comparable sample for all "
                "requested conditions or a definite calculation method and rank. Check each condition "
                "against the rows. Do not substitute a different sample or guess a number."
            )
        if self.task.independent:
            parts.append(
                "Distinguish evidence from speculation. Account for contrary or missing evidence. "
                "A claim, price, cause or proposed interpretation is not a sampling criterion. "
                "Do not stop just because one source agrees. Never send private names or "
                "library excerpts to a public service."
            )
        if not self.evidence.read and not self.selected and not self.evidence.failed:
            parts.append(
                "No match in the first authorized local search. Do not invent a definition or "
                "assume that a private term is a public one."
            )
        if not self.selected:
            note = self.evidence.note(source_chars=source_chars)
            if note and delivery:
                shown = delivery.block("research", note, same=(
                    "The same local excerpts were found. Use the earlier passages and cite their sources."
                ))
                if shown != note and source_chars is not None:
                    source_chars.clear()
                note = shown
            if note:
                parts.append(note)
        return "\n\n".join(parts)

    async def render(self, *, delivery: Delivery | None = None,
                     source_chars: Counter[ContextKind] | None = None) -> tuple[str, str]:
        checked = self.calculation is not None and enabled("VERIFY") and await verify(self.calculation)
        checked, marker = self._receipt(checked)
        return self.instructions(checked, source_chars=source_chars, delivery=delivery), marker

    def question(self) -> str | None:
        if self.calculation and _PRICE_CLAIM.fullmatch(self.task.claim):
            # Only the local comparison, after verification, needs the proposed value.
            return self.task.question
        if self.task.claim and self.task.changed:
            # The claim may only be compared with the result after the independent scan.
            return (
                self.task.question + "\n\n"
                "Compare the independently established conclusion with this user's claim: " + self.task.claim
            )
        return self.task.question if self.task.changed else None


def prepare(bindings: BbChatBindings, request: BbCompose) -> Preparation | None:
    msg = request.input
    if (
        not enabled("PRESEARCH")
        or request.plan_change
        or not request.request_id
        or msg.selection
        or msg.quotes
        or getattr(msg, "reader_anchor", None)
        or not msg.text.strip()
    ):
        return None
    refs = tuple(dict.fromkeys([*msg.attachments, *(m.id for m in msg.mentions if m.type == "material")]))
    if not refs and explore_scope(bindings.kb, request.chat_id) is not None:
        # Explore is about papers. Passages found by the words of "tell me what this says" would stand in
        # for the paper; its agents look into the library themselves when the question is about it.
        return None
    task = plan(msg.text)
    if not task.queries:
        return None
    if msg.mentions and any(m.type != "material" for m in msg.mentions):
        return None
    if refs and not task.exhaustive:
        return None  # ContextBuilder has already prepared the selected sources.
    rules = bindings.rules.chat(request.chat_id)
    if rules.mode == "agent":
        return None
    with bindings.kb.db.read() as conn:
        bound = bindings.resolve(conn, request)
    # The recording excerpt already answers an explicit time window. A second, unbounded
    # keyword pass over the same session would reintroduce speech outside it.
    if not refs and bound.binding.scope.kind == "session" and recent_minutes(msg.text) is not None:
        return None
    scope = bound.sources
    if refs:
        if scope and any(not scope.allows(k) for k in refs):
            raise BbBindingConflict("BB_SCOPE_CHANGED")
        scope = SourceScope(frozenset(refs), frozenset())
    elif re.search(r"\b(?:только|only)\b", task.question, re.I) and scope is None:
        # Never turn a textual instruction restricting the source into implicit whole-library access.
        return None
    evidence = collect(bindings.kb, task, scope, selected=refs)
    if not evidence.probes and not task.independent and not evidence.failed:
        return None
    return Preparation(task, evidence, bound.grant_revision, survey(task, evidence), bool(refs))
