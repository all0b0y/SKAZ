"""Short-lived, per-answer library evidence. Never sends a query or writes the user's library."""
from __future__ import annotations

import hashlib
import threading
from collections import OrderedDict
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from datetime import date
from typing import TYPE_CHECKING, Any

from ..freshness.iso import partial_iso_date
from ..ids import utc_now
from ..ingest.checks import MIN_QUOTE_CHARS
from ..markdown.text import normalize_text, quote_in_fragment
from ..research.intent import vocabulary
from ..service import KnowledgeService
from .freshness import source_metadata
from .work_identity import WorkIndex, library_overlap

if TYPE_CHECKING:
    from .tools import ResearchStatusArgs, SourceFilter

STATUS = "skaz_research_status"
SEARCHES = {"skaz_search", "skaz_grep"}
READS = {"skaz_read_material", "skaz_get_fragment", "skaz_recent_speech"}
EXTERNAL_SEARCHES = {"skaz_web_search", "skaz_science_search"}
PAGES = {"skaz_read_page"}
TRACKED = PAGES | SEARCHES | READS | EXTERNAL_SEARCHES | {"skaz_list_materials", "skaz_web_read", STATUS}
# Normal release is explicit. Bound abandoned runs and optional annotations independently.
_MAX_RUNS = 64
_MAX_CHECKS = 64
_MAX_TOPICS = 128
_MAX_WORDS = 20_000
_TEXT_FIELDS = frozenset({
    "text", "snippet", "title", "material_title", "page_title", "matched_alias", "summary",
})
Ref = tuple[str, int]  # seg 0 denotes discovery by title or list only


class ResearchInputError(Exception):
    """A safe, scope-independent explanation for a rejected annotation."""


def _ref(key: Ref) -> str:
    return f"{key[0]}:seg-{key[1]}" if key[1] else key[0]


def _texts(data: object) -> Iterator[str]:
    """Titles and passages of a tool result. Echoed queries, ids and notes from SKAZ are not evidence."""
    if isinstance(data, dict):
        for key, value in data.items():
            if isinstance(value, str):
                if key in _TEXT_FIELDS:
                    yield value.replace("**", "")
            else:
                yield from _texts(value)
    elif isinstance(data, list):
        for item in data:
            yield from _texts(item)


def _matches(quote: str, text: str) -> bool:
    return (quote_in_fragment(quote, text)
            and len(normalize_text(quote)) >= min(MIN_QUOTE_CHARS, len(normalize_text(text))))


@dataclass(frozen=True)
class Passage:
    """Retain no passage body. A later citation can only use the exact range actually returned."""
    start: int
    length: int
    digest: bytes

    @classmethod
    def of(cls, text: str, start: int) -> Passage:
        return cls(start, len(text), hashlib.sha256(text.encode()).digest())

    def verifies(self, body: str, quote: str) -> bool:
        text = body[self.start:self.start + self.length]
        return Passage.of(text, self.start) == self and _matches(quote, text)


@dataclass(frozen=True)
class PageRead:
    snapshot_id: str
    published: str | None
    modified: str | None


@dataclass(frozen=True)
class Comparison:
    page: PageRead
    assessment: str
    compared_at: str


@dataclass(frozen=True)
class Check:
    topic: str
    claim: str
    ref: Ref
    quote: str
    # A later assessment updates the same evidence, never another corroborating source.
    comparison: Comparison | None = field(default=None, compare=False)

    def describe(self, metadata: dict[str, dict[str, str]]) -> dict[str, Any]:
        data: dict[str, Any] = {"claim": self.claim, "ref": _ref(self.ref)}
        source = metadata.get(self.ref[0], {})
        data["published"] = source.get("published")
        for key in ("published_end", "publication_origin", "publication_confidence"):
            if key in source:
                data[key] = source[key]
        if self.comparison:
            page = self.comparison.page
            data["comparison"] = {
                "model_assessment": self.comparison.assessment, "compared_at": self.comparison.compared_at,
                "snapshot_id": page.snapshot_id, "published": page.published, "modified": page.modified,
            }
        return data


def _timeline(leads: list[Ref], read: set[str], metadata: dict[str, dict[str, str]]) -> dict[str, Any]:
    """Compare publications only to their common precision. Never infer a validity deadline."""
    ids = dict.fromkeys(mid for mid, _ in leads)
    if not ids:
        return {}
    today = date.today().isoformat()
    # Do not present a file creation estimate or the beginning of a period
    # as proof that one publication is newer than another one.
    estimates = {mid for mid in ids if "publication_confidence" in metadata.get(mid, {})
                 or "published_end" in metadata.get(mid, {})}
    dates = {mid: p for mid in ids if mid not in estimates
             and (p := metadata.get(mid, {}).get("published")) and p <= today}
    opened = [p for mid, p in dates.items() if mid in read]
    candidates = [mid for mid, p in dates.items() if mid not in read and opened
                  and all(p[:len(d)] > d[:len(p)] for d in opened)]
    ordered = sorted(candidates, key=dates.__getitem__, reverse=True)
    return {"dated_materials": len(dates), "unknown_or_future": len(ids) - len(dates) - len(estimates),
            "estimated_or_period": len(estimates),
            "newer_unopened": [{"id": mid, "published": dates[mid]} for mid in ordered[:3]],
            "opened_publications": sorted(set(opened), reverse=True)[:3]}


@dataclass
class Topic:
    hits: dict[Ref, None] = field(default_factory=dict)
    queries: int = 0
    pending: set[str] = field(default_factory=set)

    def leads(self) -> list[Ref]:
        # A title is useful until we have a specific passage. A different paragraph
        # in the same book must not count as opening the matching passage.
        specific = {mid for mid, seg in self.hits if seg}
        return [key for key in self.hits if key[1] or key[0] not in specific]


@dataclass
class Notebook:
    scope: object = field(default=None, init=False)
    topics: dict[str, Topic] = field(default_factory=dict)
    hits: set[Ref] = field(default_factory=set)
    opened: dict[Ref, frozenset[Passage]] = field(default_factory=dict)
    checks: dict[Check, None] = field(default_factory=dict)
    pages: dict[str, PageRead] = field(default_factory=dict)
    works: WorkIndex = field(default_factory=WorkIndex)
    #: Which words the sources of this answer use (never the passages), so later searches can build on them.
    words: set[str] = field(default_factory=set)
    clipped: bool = False
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def _learn(self, data: dict[str, Any]) -> None:
        if len(self.words) < _MAX_WORDS:
            self.words |= vocabulary(_texts(data))

    def grounds(self) -> tuple[frozenset[str], frozenset[str]]:
        """Words read so far and the materials this answer has already come across."""
        with self._lock:
            return frozenset(self.words), frozenset(mid for mid, _ in self.hits | self.opened.keys())

    def observe_results(self, data: dict[str, Any]) -> None:
        if data.get("status") == "ok":
            with self._lock:
                self._learn(data)
                for row in data.get("links", []):
                    self.works.observe(row)

    def observe_page(self, data: dict[str, Any], *, redirected: bool = False) -> None:
        """An approved page read is not itself a claim check. Keep no URL, query or page text."""
        key = data.get("snapshot_id")
        if data.get("status") != "ok" or not data.get("text") or not isinstance(key, str) or not key:
            return
        with self._lock:
            self._learn(data)
            # The browser's root is also returned for followed links. Do not merge a child with it.
            self.works.observe({"url": data.get("final_url") or data.get("url"),
                                "alternate_url": data.get("url") if redirected else None,
                                "source_hint": data.get("source_hint")}, opened=True)
            if len(self.pages) >= _MAX_CHECKS and key not in self.pages:
                self.pages.pop(next(iter(self.pages)))
            self.pages[key] = PageRead(key, partial_iso_date(data.get("published_at")),
                                      partial_iso_date(data.get("modified_at")))

    def _topic(self, label: str) -> Topic | None:
        if not label:
            return None
        if len(self.topics) >= _MAX_TOPICS and label not in self.topics:
            self.clipped = True
            return None
        return self.topics.setdefault(label, Topic())

    def _remember(self, check: Check) -> None:
        topic = self._topic(check.topic)
        if topic is None or (len(self.checks) >= _MAX_CHECKS and check not in self.checks):
            self.clipped = True
            return
        if check.comparison:
            self.checks.pop(check, None)
        self.checks[check] = None
        topic.hits[check.ref] = None

    def record(self, name: str, args: Any, data: dict[str, Any], ordinal: int) -> dict[str, Any]:
        """Called only for a successful, in-budget, access-filtered tool result."""
        label: str = (getattr(args, "topic", None) or getattr(args, "query", None)
                      or getattr(args, "pattern", None) or "")
        fragments = [data["fragment"]] if "fragment" in data else data.get("fragments", [])
        extra: dict[str, Any] = {}
        with self._lock:
            self._learn(data)
            if name in PAGES:
                return extra
            cursor = getattr(args, "cursor", None)
            if cursor and not args.topic:
                label = next((k for k, t in self.topics.items() if cursor in t.pending), label)
            topic = self._topic(label)
            if name in SEARCHES or name == "skaz_list_materials":
                hits = [(f["material_id"], f["seg"]) for f in fragments]
                hits.extend((m["id"], 0) for m in data.get("materials", []))
                self.hits.update(hits)
                if topic is not None:
                    topic.queries += 1
                    topic.hits.update(dict.fromkeys(hits))
                    if cursor:
                        topic.pending.discard(cursor)
                    if data.get("next_cursor"):
                        topic.pending.add(data["next_cursor"])
            elif name in READS:
                quote = getattr(args, "check_quote", None)
                if quote:
                    extra["quote_match"] = None
                for row in fragments:
                    text = row.get("text", "")
                    if row.get("text_truncated") and name != "skaz_recent_speech":
                        text = text.removesuffix(" …[truncated]")
                    if not text:
                        continue
                    key = (data["material"]["id"], row["seg"])
                    part = Passage.of(text, row.get("start_char", 0))
                    self.opened[key] = self.opened.get(key, frozenset()) | {part}
                    if topic is not None:
                        topic.hits[key] = None
                    if quote and _matches(quote, text):
                        like = next((k for k, t in reversed(self.topics.items())
                                     if key in t.hits or (key[0], 0) in t.hits), "Passages")
                        self._remember(Check(label or like, args.claim or quote, key, quote))
                        extra["quote_match"] = _ref(key)
                        quote = None

            # No extra call or model pass. Only long, multi-part work gets a periodic reminder.
            if ordinal % 8 == 0 and len(self.topics) > 1:
                read = {mid for mid, _ in self.opened}
                pending = sum(
                    bool(t.hits) and not any(r in self.opened if r[1] else r[0] in read for r in t.leads())
                    for t in self.topics.values()
                )
                # Avoid repeating raw queries. A variant may have been answered another way.
                extra["research"] = {
                    "topics": len(self.topics), "topics_without_opened_hit": pending,
                    "empty_searches": sum(not t.hits and t.queries > 0 and not t.pending
                                          for t in self.topics.values()),
                    "review": STATUS,
                }
        return extra

    def status(self, kb: KnowledgeService, args: ResearchStatusArgs,
               hidden: Callable[[str, int], bool]) -> tuple[dict[str, Any], list[Check]]:
        """Inspect only the current turn. Recheck exclusions and evidence after edits or deletion."""
        from ..chats.parsing import CiteToken, parse_token

        with self._lock:
            topics = {k: Topic(t.hits.copy(), t.queries, t.pending.copy()) for k, t in self.topics.items()}
            hits, opened = self.hits.copy(), self.opened.copy()
            checks, clipped = list(self.checks), self.clipped
            pages = self.pages.copy()
            external = self.works.summary()
            identities = self.works.by_key.copy()
        for label in args.topics:
            topics.setdefault(label, Topic())
        for proposal in args.checks:
            cite = proposal.citation
            token = parse_token(cite[1:-1]) if cite.startswith("⟦") and cite.endswith("⟧") else None
            if not isinstance(token, CiteToken) or not token.quote:
                raise ResearchInputError("A check requires a material citation with verbatim words.")
            key = (token.material_id, token.seg)
            comparison = None
            if proposal.comparison:
                page = pages.get(proposal.comparison.snapshot_id)
                if page is None:
                    raise ResearchInputError("Use a web snapshot actually read during this answer.")
                comparison = Comparison(page, proposal.comparison.assessment, utc_now())
            checks.append(Check(proposal.topic, proposal.claim, key, token.quote, comparison))
            topics.setdefault(proposal.topic, Topic()).hits[key] = None

        # No I/O under a memory lock. A guessed ID is never looked up for a check.
        if len(topics) > _MAX_TOPICS or len(set(checks)) > _MAX_CHECKS:
            raise ResearchInputError("Research notes are full. Read status without adding notes.")
        visible = {ref for ref in hits | opened.keys() if not hidden(*ref)}
        read = {mid for mid, seg in opened if (mid, seg) in visible}
        external.update(library_overlap(kb, read, identities))
        accepted: dict[Check, None] = {}
        for i, check in enumerate(checks):
            mid, seg = check.ref
            seen = opened.get(check.ref)
            if seen is not None and check.ref in visible:
                rows = kb.material_repo.window(mid, seg, seg, limit=1)
                if rows and any(part.verifies(rows[0].text, check.quote) for part in seen):
                    if check.comparison:
                        accepted.pop(check, None)
                    accepted[check] = None
                    continue
            if i >= len(checks) - len(args.checks):
                raise ResearchInputError("Use exact words from a passage opened in this answer.")

        rows_out: list[dict[str, Any]] = []
        selected = list(topics.items())[args.offset:args.offset + args.limit]
        metadata = source_metadata(kb, (r[0] for _, t in selected for r in t.hits if r in visible))
        for label, topic in selected:
            leads = [r for r in topic.leads() if r in visible]
            seen_refs = [r for r in leads if (r in opened if r[1] else r[0] in read)]
            seen_keys = set(seen_refs)
            matched = [c.describe(metadata) for c in accepted if c.topic == label]
            stage = ("quote_matched" if matched else "opened" if seen_refs else "unread" if leads
                     else "partial" if topic.pending else "no_material_hits" if topic.queries else "open")
            rows_out.append({
                "topic": label, "stage": stage, "has_more_hits": bool(topic.pending),
                "opened": [_ref(r) for r in seen_refs[:3]],
                "unread": [_ref(r) for r in leads if r not in seen_keys][:3],
                "quote_checks": matched[:3], "additional_checks": max(0, len(matched) - 3),
                "freshness": _timeline(leads, {r[0] for r in seen_refs}, metadata),
            })
        following = args.offset + len(rows_out)
        result = {
            "found": len({mid for mid, seg in hits if (mid, seg) in visible}), "read": len(read),
            **({"external": external} if external else {}),
            "topics": rows_out, "next_offset": following if following < len(topics) else None,
            "truncated": clipped, "quote_matches": len(accepted),
            "today": date.today().isoformat(),
            "note": "Topics may be search terms. Publication dates and newer leads do not establish "
                    "validity. Quotes check wording only. Comparisons are model assessments in this "
                    "answer. No comparison means no recorded external check.",
        }
        return result, checks[len(checks) - len(args.checks):]

    def commit(self, labels: list[str], checks: list[Check]) -> None:
        # Never publish annotations from a timed-out validation thread.
        with self._lock:
            for label in labels:
                self._topic(label)
            for check in checks:
                self._remember(check)


class ResearchMemory:
    """A notebook's identity is its lease. Revocation detaches all ongoing work from the next answer."""

    def __init__(self) -> None:
        self._runs: OrderedDict[str, Notebook] = OrderedDict()
        self._lock = threading.Lock()

    def acquire(self, run_id: str) -> Notebook:
        with self._lock:
            if run_id not in self._runs:
                if len(self._runs) >= _MAX_RUNS:
                    self._runs.popitem(last=False)
                self._runs[run_id] = Notebook()
            self._runs.move_to_end(run_id)
            return self._runs[run_id]

    def bind(self, run_id: str, book: Notebook, scope: SourceFilter | None) -> Notebook | None:
        key = (scope.only, scope.excluded, getattr(scope, "folders", None)) if scope else (None, (), None)
        with self._lock:
            if self._runs.get(run_id) is not book:
                return None
            if book.scope is not None and book.scope != key:
                self._runs[run_id] = book = Notebook()
            book.scope = key
            return book

    def current(self, run_id: str, book: Notebook) -> bool:
        with self._lock:
            return self._runs.get(run_id) is book

    def grounds(self, run_id: str) -> tuple[frozenset[str], frozenset[str]]:
        with self._lock:
            book = self._runs.get(run_id)
        return book.grounds() if book else (frozenset(), frozenset())

    def forget(self, run_id: str) -> None:
        with self._lock:
            self._runs.pop(run_id, None)
