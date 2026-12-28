"""Evidence from delivered replies. Histories contain no user or assistant text."""

from __future__ import annotations

import base64
import hashlib
import math
import re
from collections import Counter, defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from ..answer_blocks.part import BlockPart
from ..quoted_words import REPORTED_BEFORE, quoted_words
from .semantic import ENCODER

if TYPE_CHECKING:
    import numpy as np
    from numpy.typing import NDArray

    from ..chats.model import Message, MessageInput


Outcome = Literal["confirmed", "continued", "corrected", "unknown"]
_STOP = frozenset(
    [
        "как",
        "когда",
        "этот",
        "этой",
        "этом",
        "мне",
        "для",
        "что",
        "или",
        "это",
        "мне",
        "чем",
        "при",
        "мне",
        "take",
        "what",
        "when",
        "this",
        "with",
        "the",
        "that",
        "from",
        "into",
        "could",
        "about",
        "give",
        "your",
        "please",
    ]
)
_SELF = re.compile(
    r"самостоятел|(?:реш[иу]\w*|попроб\w*|дойти|пришлю)(?:\s+[\w-]+){0,2}\s+сам\b|"
    r"решение я пришлю|let me try|my own|try (?:it )?myself",
    re.I,
)
_ORIGINAL = re.compile(
    r"\b(?:верни|найди|покажи)\b.{0,35}\b(?:тот|сохран[её]нн\w*|прежн\w*)\b|"
    r"\b(?:retrieve|return|show|find)\b.{0,32}\b(?:saved|original|previous)\b",
    re.I,
)
CLASSIFIER_VERSION = 2
_CORRECTION = re.compile(
    r"\b(?:нет[,!]|не (?:\w+\s+){0,2}(?:так\b|то\b|помог\w*|нуж\w*|подход\w*|подош\w*|полез\w*|пригодил\w*)"
    r"|лишн\w*|я (?:хотел|просил|спрашивал)|не это|неверно|wrong|unhelpful|unwanted|instead"
    r"|(?:not|\w+n['’]t) (?:\w+\s+){0,2}(?:what|help\w*|needed|useful|work\w*))", re.I,
)
_APPROVAL = re.compile(
    r"\b(?:помог(?:ло|ла|ли)?|подош(?:[её]л|ла|ли|ло)|подход(?:ит|ят)|то[, ]+что (?:нужно|надо)|"
    r"helpful|helped|exactly (?:right|what)|that worked)\b", re.I,
)
_UNCERTAIN = re.compile(
    r"[«»“”„\x22\x60]|(?:^|\n)\s*>|\b(?:бы|чтобы|якобы|наверное|может быть|возможно|"
    r"would|might|perhaps|maybe|could have|if it|if the|не мне|not (?:for )?me)\b", re.I,
)
_CONTRAST = re.compile(r"[,;.!?]\s*|\s+(?:а|но|зато|but|and|while)\s+", re.I)
_PERSONAL_OBJECTION = re.compile(r"\b(?:я (?:хотел|просил|спрашивал)|i (?:asked|wanted|meant))\b", re.I)
# Abstain when there is an unidentified beneficiary or subject. A positive verb alone
# is not enough to attribute praise for another person's experience to this user.
_ATTRIBUTABLE = re.compile(
    r"^(?:(?:я|мне|моя|мой|меня|да|нет|это|эта|этот|эти|такой|именно|очень|правда|"
    r"действительно|сильно|большое|спасибо|твой|ваш|формат|ответ|объяснение|пример|"
    r"таблиц\w*|код\w*|шаг\w*|спис\w*|вопрос\w*|расч[её]т\w*|вычисл\w*|числ\w*|"
    r"так|и|вовсе|совсем|вообще|больше|уже|to|at|all|did|does|actually|found|"
    r"the|a|i|it|this|that|me|my|yes|no|your|really|very|quite|was|is|were|are|for|"
    r"thanks|thank|you|format|answer|example|explanation|table\w*|steps?|code|list|calculation|question)"
    r"\b|[\W_])*$", re.I,
)
_CONTINUATION = re.compile(r"^(?:а (?:если|почему|зачем|как)\b|what if\b|and (?:if|why)\b)", re.I)
_REFERENT = re.compile(r"\b(?:этом|этой|тогда|вместо|замен\w*|that|instead|replace)\b", re.I)
_NAMES = {
    "table": r"таблиц|таблич|table",
    "code": r"\bкод|\bcode",
    "numbered steps": r"шаг|спис|steps|list",
    "calculation": r"числ|расч[её]т|вычисл|calculat|numbers",
    "question": r"вопрос|question",
}
_ARITHMETIC = re.compile(r"\d\s*[%.)]?\s*[+/=×÷−*–-]\s*[(]?\s*\d")
_TABLE = re.compile(r"(?m)^\s*\|?\s*:?-{2,}\s*:?\s*\|\s*:?-{2,}")
_CODE = re.compile(r"(?ms)^`{3,}[^\n]*\n.+?^`{3,}")
_SIGNALS: tuple[Outcome, ...] = ("confirmed", "continued", "corrected", "unknown")


class _Data(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


class Situation(_Data):
    words: frozenset[str]
    embedding: str = Field(default="", pattern=r"^(?:[A-Za-z0-9+/]{416})?$")
    independent: bool = False


class Reaction(_Data):
    classifier_version: int = 1  # Earlier vaults had unversioned feedback.
    outcome: Outcome
    source: str
    sequence: int


class Attempt(_Data):
    chat: str
    question: str
    answer: str
    epoch: str
    situation: Situation
    shapes: tuple[str, ...]
    reactions: dict[str, Reaction] = Field(default_factory=dict)
    recorded_at: AwareDatetime | None = None
    occurred_at: AwareDatetime | None = None
    partial: bool = False  # A component was forgotten. No more feedback for the original combination.

    @property
    def shape(self) -> str:
        return " + ".join(self.shapes)

    def outcomes(self) -> dict[str, Outcome]:
        return {key: value.outcome for key, value in self.reactions.items()} or {self.shape: "unknown"}

    def eligible(self, disabled: frozenset[str]) -> dict[str, Outcome]:
        """Filter each contribution separately, before spending a neighbour slot."""
        return {
            key: vote.outcome
            for key, vote in self.reactions.items()
            if vote.classifier_version == CLASSIFIER_VERSION and vote.outcome != "unknown"
            and key not in disabled and disabled.isdisjoint(key.split(" + "))
        }


class ReplyExperience(_Data):
    attempts: dict[str, Attempt] = Field(default_factory=dict)
    retained: dict[str, dict[str, int]] = Field(default_factory=dict)
    disabled: frozenset[str] = frozenset()
    # All anonymous counts remain visible to their owner. Only verified contributions
    # may affect ranking, and only when there is already matching live evidence.
    verified_retained: dict[str, dict[str, int]] = Field(default_factory=dict)

    def counts(self) -> dict[str, Counter[str]]:
        totals = {key: Counter(counts) for key, counts in self.retained.items()}
        for item in self.attempts.values():
            for key, outcome in item.outcomes().items():
                totals.setdefault(key, Counter())[outcome] += 1
        return totals


def own_input(given: MessageInput | None) -> bool:
    return bool(
        given
        and given.text.strip()
        and not (
            given.attachments
            or given.quotes
            or given.mentions
            or given.context.page_id
            or given.context.material_id
            or given.context.study_id
        )
    )


def words(text: str) -> frozenset[str]:
    terms = (
        word
        for word in re.findall(r"[\w]+", text[:2048].casefold().replace("ё", "е"))
        if word not in _STOP and (len(word) >= 3 or word.isdigit())
    )
    return frozenset(hashlib.blake2s(word[:5].encode(), digest_size=8).hexdigest() for word in terms)


def situation(text: str) -> Situation:
    vector = ENCODER.vector(text)
    packed = bytes(round(max(-1, min(1, x)) * 127) + 128 for x in vector)
    return Situation(
        words=words(text),
        embedding=base64.b64encode(packed).decode("ascii"),
        independent=bool(_SELF.search(text)),
    )


def relevance(query: Situation, other: Situation, *, lexical_only: bool = False) -> float:
    if query.independent != other.independent:
        return 0
    common = len(query.words & other.words)
    lexical = common / math.sqrt(max(1, len(query.words) * len(other.words)))
    score = lexical if lexical >= 0.25 else 0.0
    if not lexical_only and query.embedding and other.embedding:
        import numpy as np

        def unpack(value: str) -> np.ndarray:
            return np.frombuffer(base64.b64decode(value), dtype=np.uint8).astype(np.float32) - 128

        a, b = unpack(query.embedding), unpack(other.embedding)
        cosine = float(a @ b) / max(1, float(np.linalg.norm(a) * np.linalg.norm(b)))
        # A close semantic match may have no shared words. Weak topical resemblance abstains.
        if cosine >= 0.75:
            score = max(score, cosine)
    return score


def delivered(question: Message, answer: Message, epoch: str) -> Attempt | None:
    from ..chats.model import TextPart

    given = question.input
    if (
        given is None
        or not own_input(given)
        or given.selection
        or answer.role != "assistant"
        or answer.state != "done"
        or answer.reply_to != question.id
        or answer.chat_id != question.chat_id
    ):
        return None
    text = "".join(p.text for p in answer.parts if isinstance(p, TextPart)).strip()
    shapes = set()
    for part in answer.parts:
        if isinstance(part, BlockPart) and part.state == "ready" and part.kind:
            shapes.add("block " + part.kind)
    prose = _CODE.sub("", text)
    if _CODE.search(text):
        shapes.add("code")
    if _TABLE.search(prose):
        shapes.add("table")
    if len(re.findall(r"(?m)^\s*\d+[.)]\s+\S", prose)) >= 2:
        shapes.add("numbered steps")
    if _ARITHMETIC.search(prose):
        shapes.add("calculation")
    if prose.rstrip().endswith("?"):
        shapes.add("question")
    if not shapes and len(text) >= 30:
        shapes.add("prose")
    if not shapes:
        return None
    try:
        instant = datetime.fromisoformat(answer.created_at)
    except ValueError:
        occurred_at = None  # Some earlier adapters did not supply event time.
    else:
        occurred_at = instant.astimezone(UTC) if instant.tzinfo else None
    return Attempt(
        occurred_at=occurred_at,
        chat=answer.chat_id,
        question=question.me_source,
        answer=answer.id,
        epoch=epoch,
        situation=situation(given.text),
        shapes=tuple(sorted(shapes)),
    )


def _named(text: str, name: str) -> bool:
    return bool(name in _NAMES and re.search(_NAMES[name], text, re.I))


def feedback(item: Attempt, given: MessageInput) -> dict[str, Outcome]:
    result: dict[str, Outcome] = {}
    clean = " ".join(given.text.split())
    if given.selection and given.selection.intent == "wrong":
        return {item.shape: "corrected"}
    if _UNCERTAIN.search(given.text) or _UNCERTAIN.search(clean) or REPORTED_BEFORE.search(clean):
        return {}
    if "?" in clean and (_APPROVAL.search(clean) or _CORRECTION.search(clean)):
        return {}
    # Split contrast before associating names and verbs. The negative decision wins
    # within the same component regardless of the order of the clauses.
    separated = _CONTRAST.split(clean)
    general: Outcome | None = None
    component: str | None = None
    for clause in separated:
        clause = re.sub(r"^(?:а|но|зато|but|and|while)\s+", "", clause, flags=re.I)
        named = [shape for shape in _NAMES if _named(clause, shape)]
        if len(named) > 1 or (named and named[0] not in item.shapes):
            component = None
            continue
        if named:
            component = named[0]
        if (_CORRECTION.search(clause)
                or (re.match(r"^(?:нет|no)[,!]", clean, re.I) and _APPROVAL.search(clause))):
            remainder = _APPROVAL.sub(" ", _CORRECTION.sub(" ", clause))
            if not (_ATTRIBUTABLE.fullmatch(remainder) or _PERSONAL_OBJECTION.search(clause)):
                continue
            decision: Outcome = "corrected"
        elif _APPROVAL.search(clause) and _ATTRIBUTABLE.fullmatch(_APPROVAL.sub(" ", clause)):
            decision = "confirmed"
        else:
            continue
        if component and (named or decision == "corrected"):
            if result.get(component) != "corrected":
                result[component] = decision
        elif general != "corrected":
            general = decision
    if result:
        return result
    if re.match(r"^нет[,!]", clean, re.I) and not any(_named(clean, name) for name in _NAMES):
        return {item.shape: "corrected"}
    if general:
        return {item.shape: general}
    if _APPROVAL.search(clean):
        return {}
    linked_values = re.search(r"\d", clean) and (
        _REFERENT.search(clean) or re.fullmatch(r"(?:а если|what if)\s+(?:взять\s+)?\d+[?.!]?", clean, re.I)
    )
    continuing = re.fullmatch(
        r"(?:понял[аи]?,?\s*)?(?:продолжим|продолжаем)(?:\s+(?:этот|это|тот же)"
        r"\s+\w+)?(?:\s+дальше)?[.!]?|(?:let.s |please )?continue (?:this|with that)[.!]?",
        clean,
        re.I,
    )
    if given.selection or continuing or (_CONTINUATION.match(clean) and linked_values):
        return {item.shape: "continued"}
    if ("?" in clean or _REFERENT.search(clean)) and relevance(situation(clean), item.situation) >= 0.5:
        return {item.shape: "continued"}
    return {}


def target(
    experience: ReplyExperience, question: Message, prior: Sequence[Message], epoch: str
) -> Attempt | None:
    given = question.input
    if given is None or not own_input(given):
        return None
    picked = given.selection
    visible = [m for m in prior if m.role == "assistant" and m.chat_id == question.chat_id]
    origins = {m.id: m.me_source for m in prior if m.role == "user" and m.chat_id == question.chat_id}

    def linked(message: Message) -> Attempt | None:
        item = experience.attempts.get(message.id)
        if (item is None or item.chat != question.chat_id or item.epoch != epoch
                or item.answer != message.me_source or message.reply_to is None
                or origins.get(message.reply_to) != item.question):
            return None
        return item

    if picked:
        return next((linked(m) for m in visible if m.id == picked.message_id and m.state == "done"), None)
    if visible and visible[-1].state != "done":
        return None
    recent = [m for m in visible[-4:] if m.state == "done"]
    if not recent:
        return None
    current = linked(recent[-1])
    if _CORRECTION.search(given.text) and not (
        current and any(_named(given.text, s) for s in current.shapes)
    ):
        # Only revisit a single identifiable recent response; a generic objection addresses the last turn.
        matches = [
            item
            for msg in recent[:-1]
            if (item := linked(msg))
            and any(_named(given.text, s) for s in item.shapes)
        ]
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            return None
        if re.search(r"я (?:спрашивал|имел[аи]? в виду)|i (?:meant|was asking)", given.text, re.I):
            identifiers = {key for term in re.findall(r"\d+", given.text) for key in words(term)}
            if identifiers:
                matching = [
                    item
                    for msg in recent
                    if (item := linked(msg))
                    and identifiers <= item.situation.words
                ]
                return matching[0] if len(matching) == 1 else None
            if matches:
                return None
    return current


def updated(item: Attempt, reactions: dict[str, Outcome], source: str, seq: int) -> Attempt:
    if (item.partial or not reactions or not reactions.keys() <= {*item.shapes, item.shape}
            or any(r.sequence >= seq or r.source == source for r in item.reactions.values())):
        return item
    results = dict(item.reactions)
    if all(outcome == "continued" for outcome in reactions.values()) and results:
        return item
    if set(reactions) == {item.shape}:
        if (reactions[item.shape] == "confirmed"
                and any(key != item.shape and vote.outcome == "corrected" for key, vote in results.items())):
            return item
        results.clear()
    else:
        results.pop(item.shape, None)
    for key, outcome in reactions.items():
        results[key] = Reaction(
            outcome=outcome, source=source, sequence=seq, classifier_version=CLASSIFIER_VERSION,
        )
    return item.model_copy(update={"reactions": results})


def withdraw(
    memory: ReplyExperience,
    sources: frozenset[str],
    scopes: frozenset[str],
    preserve: frozenset[str],
    discard: frozenset[str],
) -> ReplyExperience:
    attempts = {}
    retained = {key: dict(value) for key, value in memory.retained.items()}
    verified = {key: dict(value) for key, value in memory.verified_retained.items()}
    for key, item in memory.attempts.items():
        roots = {item.answer, item.question}
        if item.chat in scopes or roots & sources:
            if item.chat in preserve and not roots & discard:
                for name, outcome in item.outcomes().items():
                    reaction = item.reactions.get(name)
                    if reaction and reaction.source in discard:
                        outcome = "unknown"
                    counts = retained.setdefault(name, {})
                    counts[outcome] = counts.get(outcome, 0) + 1
                    if (reaction and reaction.classifier_version == CLASSIFIER_VERSION
                            and outcome != "unknown"):
                        accepted = verified.setdefault(name, {})
                        accepted[outcome] = accepted.get(outcome, 0) + 1
            continue
        remaining = {k: v for k, v in item.reactions.items() if v.source not in sources}
        if item.partial and not remaining:
            continue
        attempts[key] = (
            item if remaining == item.reactions else item.model_copy(update={"reactions": remaining})
        )
    return memory.model_copy(update={
        "attempts": attempts, "retained": retained, "verified_retained": verified,
    })


def forget_component(memory: ReplyExperience, name: str) -> tuple[ReplyExperience, set[str]]:
    """Erase the contribution and any combination depending on it, never distribute a joint vote."""
    def depends(key: str) -> bool:
        return key == name or name in key.split(" + ")

    attempts: dict[str, Attempt] = {}
    affected: set[str] = set()
    for key, item in memory.attempts.items():
        if not depends(item.shape):
            attempts[key] = item
            continue
        affected.add(key)
        remaining = {k: v for k, v in item.reactions.items() if not depends(k)}
        if remaining:
            attempts[key] = item.model_copy(update={
                "reactions": remaining, "shapes": tuple(remaining), "partial": True,
            })
    return memory.model_copy(update={
        "attempts": attempts,
        "retained": {k: v for k, v in memory.retained.items() if not depends(k)},
        "verified_retained": {k: v for k, v in memory.verified_retained.items() if not depends(k)},
        "disabled": frozenset(k for k in memory.disabled if not depends(k)),
    }), affected


# A mentioned paragraph can be the subject of a question. Match requests for a form of reply.
_PLAIN_REQUEST = re.compile(
    r"\b(?:ответь|ответьте|напиши|напишите|пиши|изложи|мне нужен|хочу получить)\s+"
    r"(?:(?:мне|только|ответ|пожалуйста|в)\s+)*"
    r"(?:(?:(?:один|одним|одном|коротк\w*|связн\w*|небольш\w*)\s+){1,3}абзац(?:ем|е)?\b"
    r"|(?:обычным|сплошным|простым|связным)\s+текстом)"
    r"|\b(?:(?:answer|reply|respond|write|explain)\s+in|use)\s+"
    r"(?:(?:(?:a|one|single|short|brief)\s+){1,3}paragraph|plain text|prose)\b",
    re.I,
)


_NO_TABLE = re.compile(
    r"\b(?:без таблиц(?:ы|ек)?|таблиц\w* не (?:нужн\w*|надо)|"
    r"не (?:(?:надо|нужно|стоит) )?(?:используй|использовать|делай|делать|добавляй|добавлять|"
    r"показывай|показывать|рисуй|рисовать|составлять) таблиц\w*|"
    r"(?:without|no|(?:do not|don['’]t|never) (?:use|show|create|make|include|add|provide|give)) "
    r"(?:me )?(?:a |any )?tables?)\b", re.I,
)
_TABLE_REQUEST = re.compile(
    r"\b(?:(?:сделай|составь|покажи|добавь|создай|приведи|нарисуй|используй) (?:мне )?таблиц[уы]|"
    r"(?:представь|дай|оформи|покажи|ответь|запиши|выведи|сравни|сопоставь) (?:[\w-]+ ){0,4}"
    r"(?:в (?:виде |формате )?таблиц[еы]|таблицей)|"
    r"(?:show|make|use|give|create|build|provide|include) (?:me )?(?:a |the )?tables?|"
    r"(?:answer|reply|present|write|show|respond|compare|list) (?:[\w-]+ ){0,4}(?:as|in) a table)\b", re.I,
)
_OTHER_FORMAT = re.compile(
    r"\b(?:без (?:пример(?:а|ов)|кода|списк\w*|решения|шагов)|одним предложением|"
    r"по шагам|сделай (?:список|расч[её]т)|напиши код|"
    r"without (?:a |an )?(?:examples?|code|lists?|solutions?)|(?:one|a single) sentence|"
    r"step by step|write (?:the )?code)\b", re.I,
)


_NEGATED_REQUEST = re.compile(
    r"(?:\b(?:не|not|never)|n['’]t)(?:\s+(?:стоит|надо|нужно|отвеча\w*|объясня\w*|пиши|"
    r"answer|explain|reply|respond|use|write|give|me|a|an)){0,4}\s*$", re.I,
)
_FORMAT_TOPIC = re.compile(r"\b(?:how (?:to|do (?:i|you|we)|can (?:i|we))|what does|как мне)\s*$", re.I)


def direct_request(pattern: re.Pattern[str], text: str) -> bool:
    for match in pattern.finditer(text):
        if quoted_words(text, match.start()):
            continue
        before = re.split(r"[.!?\n]", text[:match.start()])[-1]
        if before.rfind("‘") > before.rfind("’") or before.rstrip().endswith("'"):
            continue
        if _FORMAT_TOPIC.search(before):
            continue
        if not REPORTED_BEFORE.search(before) and not _NEGATED_REQUEST.search(before):
            return True
    return False


def format_request(text: str) -> Literal["table", "no_table", "other"] | None:
    text = re.sub(r"[^\S\n]+", " ", text)
    if direct_request(_NO_TABLE, text):
        return "no_table"
    if direct_request(_PLAIN_REQUEST, text) or direct_request(_OTHER_FORMAT, text):
        return "other"
    if direct_request(_TABLE_REQUEST, text):
        return "table"
    return None


def _explicit_format(text: str) -> bool:
    """Current format directives make historical formats unnecessary for this turn."""
    return format_request(text) is not None


class ReplyIndex:
    """One reader's disposable index over an immutable, authorised snapshot."""

    def __init__(self) -> None:
        self.memory: ReplyExperience | None = None
        self.mode: tuple[bool, bool, int] | None = None
        self.eligible: list[Attempt] = []
        self.weak: list[bool] = []
        self.positions: dict[str, list[int]] = {}
        self.matrix: NDArray[np.float32] | None = None
        self.norms: NDArray[np.float32] | None = None
        self.previous: Situation | None = None
        self.hits: list[tuple[Attempt, float]] = []

    def prepare(self, memory: ReplyExperience, query: Situation) -> None:
        mode = query.independent, bool(query.embedding), id(ENCODER)
        if self.memory is memory and self.mode == mode:
            return
        if self.mode != mode:
            self.positions = {}
            self.matrix = self.norms = None
        self.memory, self.mode = None, mode
        self.previous, self.hits = None, []
        self.eligible, self.weak = [], []
        positions: dict[str, list[int]] = {}
        for item in reversed(memory.attempts.values()):
            if item.situation.independent != query.independent:
                continue
            votes = item.eligible(memory.disabled)
            if not votes:
                continue
            embedding = item.situation.embedding
            if embedding and query.embedding:
                positions.setdefault(embedding, []).append(len(self.eligible))
            self.eligible.append(item)
            self.weak.append(not any(outcome in ("confirmed", "corrected") for outcome in votes.values()))
        self._vectors(positions)
        self.memory = memory

    def _vectors(self, positions: dict[str, list[int]]) -> None:
        """Keep one row per distinct vector. Reuse its norm when only the vote changes."""
        if not positions:
            self.positions = {}
            self.matrix = self.norms = None
            return
        if self.positions.keys() == positions.keys():
            self.positions = {key: positions[key] for key in self.positions}
            return
        import numpy as np

        retained = [i for i, key in enumerate(self.positions) if key in positions]
        shared = [key for key in self.positions if key in positions]
        fresh = [key for key in positions if key not in self.positions]
        count = len(shared)
        width = len(next(iter(positions))) // 4 * 3  # Fixed-width base64, no padding.
        matrix = np.empty((len(positions), width), dtype=np.float32)
        norms = np.empty(len(positions), dtype=np.float32)
        if retained:
            assert self.matrix is not None and self.norms is not None
            matrix[:count] = self.matrix[retained]
            norms[:count] = self.norms[retained]
        if fresh:
            packed = b"".join(base64.b64decode(key) for key in fresh)
            matrix[count:] = np.frombuffer(packed, dtype=np.uint8).reshape(len(fresh), width)
            matrix[count:] -= 128
            norms[count:] = np.linalg.norm(matrix[count:], axis=1)
        self.positions = {key: positions[key] for key in (*shared, *fresh)}
        self.matrix, self.norms = matrix, norms

    def scores(self, query: Situation) -> list[float]:
        scores = [relevance(query, item.situation, lexical_only=True) for item in self.eligible]
        if self.matrix is not None and self.norms is not None:
            import numpy as np

            q = np.frombuffer(base64.b64decode(query.embedding), dtype=np.uint8).astype(np.float32) - 128
            norm = np.maximum(1, self.norms * np.linalg.norm(q))
            for indices, cosine in zip(self.positions.values(), (self.matrix @ q) / norm, strict=True):
                if cosine >= 0.75:
                    for i in indices:
                        scores[i] = max(scores[i], float(cosine))
        return scores


def _nearest(
    memory: ReplyExperience, query: Situation, index: ReplyIndex | None = None,
) -> list[tuple[Attempt, float]]:
    index = index or ReplyIndex()
    index.prepare(memory, query)
    if index.previous == query:
        return index.hits
    eligible = index.eligible
    scores = index.scores(query)
    order = sorted((i for i, score in enumerate(scores) if score), key=scores.__getitem__, reverse=True)
    # If a single long discussion dominates the nearest neighbors, still give separate
    # equally relevant discussions a voice. Keep closeness primary across different scores.
    seen: set[tuple[float, str, bool]] = set()

    def priority(i: int) -> tuple[bool, float, bool]:
        group = round(scores[i], 2), eligible[i].chat, index.weak[i]
        repeated = group in seen
        seen.add(group)
        return index.weak[i], -group[0], repeated

    chosen = sorted(order, key=priority)[:32]
    index.previous = query
    index.hits = [(eligible[i], scores[i]) for i in chosen]
    return index.hits


@dataclass(frozen=True)
class ResponseEvidence:
    shape: str
    utility: float
    counts: Counter[str]
    discussions: int
    confirming_discussions: int
    rejected_component: bool = False

    def describe(self) -> str:
        details = " ".join(f"{key}={self.counts[key]}" for key in _SIGNALS)
        return f"{self.shape}: {details} discussions={self.discussions}"


def ranked_evidence(
    memory: ReplyExperience, query: str, index: ReplyIndex | None = None, *, limit: int | None = 3,
) -> list[ResponseEvidence]:
    if not query.strip() or not memory.attempts or _explicit_format(query):
        return []
    q = situation(query)
    groups: dict[str, Counter[str]] = defaultdict(Counter)
    weights: dict[str, dict[str, list[float]]] = defaultdict(dict)
    confirmations: dict[str, set[str]] = defaultdict(set)
    for item, weight in _nearest(memory, q, index):
        for name, outcome in item.eligible(memory.disabled).items():
            groups[name][outcome] += 1
            if outcome == "confirmed":
                confirmations[name].add(item.chat)
            # Give each discussion at most one full vote per response shape.
            by_chat = weights[name].setdefault(item.chat, [0.0, 0.0, 0.0])
            if outcome != "unknown":
                by_chat[0] += weight * {"confirmed": 1, "continued": 0.2, "corrected": -1}[outcome]
                by_chat[1] += 1
                by_chat[2] = max(by_chat[2], weight)
    candidates = []
    for name, counts in groups.items():
        evidence = [v for v in weights[name].values() if v[1]]
        if not evidence:
            continue
        # A removed chat has lost its context. Its anonymous counts can break a tie
        # between already relevant approaches, never retrieve or establish one alone.
        archive = memory.verified_retained.get(name, {})
        archived_n = sum(archive.get(k, 0) for k in ("confirmed", "continued", "corrected"))
        prior = (
            archive.get("confirmed", 0) + 0.2 * archive.get("continued", 0) - archive.get("corrected", 0)
        ) / (2 + archived_n)
        utility = sum(total / count for total, count, _ in evidence) + 0.25 * prior
        utility /= 2 + sum(v[2] for v in evidence)
        # Consult all selected contributions before reducing the displayed evidence to three rows.
        rejected = any(groups.get(part, Counter())["corrected"] for part in name.split(" + "))
        candidates.append(ResponseEvidence(name, utility, counts, len(evidence),
                                           len(confirmations[name]), rejected))
    return sorted(candidates, key=lambda row: (abs(row.utility), row.shape), reverse=True)[:limit]


def ranked(memory: ReplyExperience, query: str) -> list[str]:
    """Observations returned to the read-only search tool and offline evaluations."""
    return [row.describe() for row in ranked_evidence(memory, query)]

def original(memory: ReplyExperience, question: Message, prior: Sequence[Message]) -> str | None:
    from ..chats.model import TextPart

    given = question.input
    if given is None or not own_input(given) or not _ORIGINAL.search(given.text):
        return None
    reference = _ORIGINAL.sub("", given.text)
    identifiers = {
        token.casefold()
        for token in re.findall(r"\w+", reference)
        if token[:1].isupper() or any(c.isdigit() for c in token)
    }
    description = re.sub(
        r"\b(?:сохран[её]нн\w*|расч[её]т\w*|пример\w*|ответ\w*|пожалуйста|"
        r"saved|calculation|example|answer|please)\b",
        "",
        reference,
        flags=re.I,
    )
    query = words(description)
    source_questions = {
        msg.me_source: msg.input.text for msg in prior if msg.input and msg.chat_id == question.chat_id
    }
    matches = []
    for message in prior:
        item = memory.attempts.get(message.id)
        if (item is None or item.chat != question.chat_id or message.state != "done"
                or item.question not in source_questions or item.partial):
            continue
        if not all(isinstance(part, TextPart) for part in message.parts):
            continue
        body = "".join(part.text for part in message.parts if isinstance(part, TextPart))
        available = item.situation.words | words(body)
        if not query or query - available:
            continue
        source = source_questions.get(item.question, "") + " " + body
        if not identifiers <= {token.casefold() for token in re.findall(r"\w+", source)}:
            continue
        overlap = len(query & available)
        if (identifiers or overlap >= 2) and len(body.encode()) <= 2400:
            matches.append((overlap, body))
    matches.sort(reverse=True)
    if matches and (len(matches) == 1 or matches[0][0] > matches[1][0]):
        return matches[0][1]
    return ""
