"""Funnel step 2: rules in code (N4 decision 5). No request, no model, no budget.

* Already in the library — the N2 duplicate rule (``sources/duplicates.py``): same DOI or address.
* Date window — the user's window, or the default: Continues look back to when the source was added
  (at least 12 months, never before the source was published); Branches and Search look back 12 months.
* N7 search rules — at least one page of a work must meet all active domain restrictions.
  Metadata without a page can stay when there is no allowlist.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Literal

from ..api.schemas_explore_common import KbDateWindow, KbPublicationDate
from ..api.schemas_science import KbScienceWork
from ..permissions.search_rules import ActiveRules, covered, host_of
from ..service import KnowledgeService
from ..sources.duplicates import doi_of, find_duplicate
from ..store.records import MaterialRecord

RuleReason = Literal[
    "in_library", "found_before", "other_topic", "outside_dates", "search_rules", "not_paper"
]
DEFAULT_LOOKBACK = timedelta(days=365)
_ARXIV = re.compile(r"arxiv\.org/(?:abs|pdf|html)/([^?#\s]+?)(?:v\d+)?(?:\.pdf)?/?$", re.IGNORECASE)
_NON_PAPERS = frozenset({
    "dataset", "data-set", "erratum", "errata", "corrigendum", "correction", "peer-review",
    "peer-review-report", "review-report", "retraction", "retraction-notice", "withdrawal",
    "expression-of-concern", "paratext", "front-matter", "back-matter", "table-of-contents",
    "supplementary-material", "supplementary-materials", "supplement", "grant",
    "journal", "journal-issue", "journal-volume",
})
_NOTICE = re.compile(
    r"^\s*[\[(]?\s*(?P<issuer>(?:authors?|publishers?|editors?)(?:['’]s?)?\s+)?"
    r"(?:(?P<ordinary>corrections?|retraction|withdrawal)"
    r"|errat(?:um|a)|corrigend(?:um|a)|notice\s+of\s+(?:retraction|withdrawal)"
    r"|(?:editorial\s+)?expression\s+of\s+concern)\b"
    r"(?P<note>\s+(?:notice|note)\b)?\s*",
    re.IGNORECASE,
)
_REFERENCE = re.compile(r"""^[:："'«“‘„‹「『]|\bet\s+al\b""", re.IGNORECASE)


def _is_notice(title: str) -> bool:
    header = _NOTICE.match(title)
    if header is None:
        return False
    rest = title[header.end():]
    if not rest or re.match(r"[:：\]—–)]|-\s", rest):
        return True
    link = re.match(r"(to|for|of|in)\b\s*", rest, re.IGNORECASE)
    if not link:
        return _REFERENCE.match(rest) is not None
    # Even a named issuer can be the subject of a study. With "in" or "of" require a reference.
    if link[1].casefold() in {"to", "for"} and (header["issuer"] or header["note"] or not header["ordinary"]):
        return True
    return _REFERENCE.search(rest[link.end():]) is not None


def is_paper(work: KbScienceWork) -> bool:
    """The review article and the retracted article are papers. A report or notice about them isn't."""
    kind = re.sub(r"[\s_]+", "-", (work.publication_type or "").strip().casefold())
    return kind not in _NON_PAPERS and not _is_notice(work.title)


@dataclass(frozen=True)
class Seed:
    """A library source as the science bases know it (Continues / Branches start from these)."""

    material_id: str
    title: str
    added: date
    doi: str | None
    arxiv_id: str | None


def seed_of(record: MaterialRecord) -> Seed | None:
    """The DOI or arXiv id a material's origin names; ``None`` when it names neither."""
    origin = record.origin or {}
    urls = [value for value in (origin.get("url"), origin.get("final_url")) if isinstance(value, str)]
    extra_doi = origin.get("doi")
    if isinstance(extra_doi, str):
        urls.insert(0, "https://doi.org/" + extra_doi)
    doi = next((found for url in urls if (found := doi_of(url))), None)
    arxiv = next((match.group(1) for url in urls if (match := _ARXIV.search(url))), None)
    if doi is None and arxiv is None:
        return None
    return Seed(record.id, record.title, _day(record.created_at), doi, arxiv)


def _day(stamp: str) -> date:
    try:
        return date.fromisoformat(stamp[:10])
    except ValueError:
        return date.today()


def continues_since(seeds: Sequence[Seed], published: Mapping[str, KbPublicationDate], today: date) -> date:
    """The default window of Continues: see the module note."""
    starts: list[date] = []
    for seed in seeds:
        start = min(seed.added, today - DEFAULT_LOOKBACK)
        when = published.get(seed.material_id)
        if when is not None and when.year is not None:
            start = max(start, when.date or date(when.year, when.month or 1, 1))
        starts.append(start)
    return min(starts) if starts else today - DEFAULT_LOOKBACK


def default_window(today: date) -> KbDateWindow:
    return KbDateWindow(from_date=today - DEFAULT_LOOKBACK)


def work_urls(work: KbScienceWork) -> list[str]:
    urls: list[str] = []
    if work.doi:
        urls.append("https://doi.org/" + work.doi)
    if work.arxiv_id:
        urls += [f"https://arxiv.org/abs/{work.arxiv_id}", f"https://arxiv.org/pdf/{work.arxiv_id}"]
    urls += [location.url for location in work.locations]
    return urls


def in_library(kb: KnowledgeService, work: KbScienceWork) -> str | None:
    """The material that already is this work, by the N2 rule; ``None`` otherwise."""
    duplicate = find_duplicate(kb, urls=work_urls(work))
    return None if duplicate is None else duplicate.material_id


def in_window(work: KbScienceWork, window: KbDateWindow | None, *, explicit: bool) -> bool:
    """An unknown publication date is never guessed: it stays in, unless the user's own window asks to
    exclude unknown dates."""
    if window is None:
        return True
    published = work.publication
    if published.precision == "unknown" or published.year is None:
        return not (explicit and window.unknown == "exclude")
    first = published.date or date(published.year, published.month or 1, 1)
    last = published.date or _period_end(published.year, published.month)
    if window.from_date is not None and last < window.from_date:
        return False
    return not (window.to_date is not None and first > window.to_date)


def _period_end(year: int, month: int | None) -> date:
    if month is None:
        return date(year, 12, 31)
    following = date(year + (month == 12), 1 if month == 12 else month + 1, 1)
    return following - timedelta(days=1)


def blocked_by_rules(work: KbScienceWork, rules: ActiveRules | None) -> bool:
    if rules is None or not rules.hard:
        return False
    if rules.web_off:
        return True
    bounds = rules.date_range()
    if bounds and (work.publication.date is None or not bounds[0] <= work.publication.date <= bounds[1]):
        return True
    if rules.only_empty:
        return True
    hosts = [host for host in (host_of(url) for url in _page_urls(work)) if host]
    if not hosts:
        return bool(rules.only)
    return not any(
        (not rules.only or covered(host, rules.only)) and not covered(host, rules.never)
        for host in hosts
    )


def _page_urls(work: KbScienceWork) -> Iterable[str]:
    yield from (location.url for location in work.locations)
    if work.arxiv_id:
        yield f"https://arxiv.org/abs/{work.arxiv_id}"
