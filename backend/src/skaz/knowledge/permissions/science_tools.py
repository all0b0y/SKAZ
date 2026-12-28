"""One public catalog query per chat approval. Only screened links can be read or cited."""
from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable, Sequence
from typing import TYPE_CHECKING, Any, Literal

from pydantic import Field

from ...native_io import disk_call
from ..agents.tools import TEXT_MAX_OUTPUT_BYTES, SkazTool, ToolContext, ToolInputError, _Args, _fit
from ..agents.web import WebLink, WebQuery, query_problem
from ..api.schemas_science import (
    SCIENCE_TOPIC_CHARS,
    KbSciencePayload,
    KbScienceProvider,
    KbScienceResults,
    KbScienceSearch,
    KbScienceWork,
)
from ..science import arxiv, crossref, openalex
from ..science.ids import is_openalex_work, normalize_doi, split_arxiv
from ..science.protocols import ScienceConsentRequired, ScienceStop
from ..science.transport import Call, chat_search
from .browser_policy import ENDED, OUTSIDE, BrowserPolicy, _allowed, _host
from .search_rules import ActiveRules, SearchRulesStore
from .store import RunRef
from .web_evidence import discussion_hint
from .web_search import CANCELLED, DENIED, WebSearchBroker

if TYPE_CHECKING:
    from ..science.client import ScienceGateway

SCIENCE_TOOL = "skaz_science_search"
SCIENCE_HOSTS = {"openalex": openalex.API_HOST, "crossref": crossref.API_HOST, "arxiv": arxiv.API_HOST}
_URL = re.compile(r"https?://\S+", flags=re.IGNORECASE)


class ScienceSearchArgs(_Args):
    provider: KbScienceProvider = Field(default="openalex", description="Use one catalog per call.")
    action: Literal["search", "doi", "work", "citing", "related"] = Field(
        default="search",
        description="search by topic; doi in OpenAlex or Crossref; work by OpenAlex W… or arXiv ID; "
        "citing or related to an OpenAlex W… ID. Related works need not cite the seed.",
    )
    query: str = Field(min_length=1, max_length=SCIENCE_TOPIC_CHARS,
                       description="Short public topic or bare public ID, no links or private text.")
    limit: int = Field(default=5, ge=1, le=10, strict=True)


def _doi(value: str | None) -> str | None:
    doi = normalize_doi(value)
    # Commas and pipes add filters or extra IDs. Never let an invalid filter become a broad search.
    if doi and not any(c in doi for c in ",|?#\\") and not query_problem(doi):
        return doi
    return None


def _payload(args: ScienceSearchArgs) -> tuple[str, KbSciencePayload]:
    """Normalize before showing the card, using the catalog's actual outgoing term."""
    query = args.query
    if problem := query_problem(query):
        raise ToolInputError(problem)
    if args.action == "search":
        if args.provider != "crossref":
            query = query.translate(str.maketrans('"()', '   '))
        query = " ".join(query.split())
        if not query:
            raise ToolInputError("Provide a public topic.")
        return query, KbSciencePayload(topics=[query])
    if args.action == "doi":
        doi = _doi(query)
        if not doi or args.provider == "arxiv":
            raise ToolInputError("Use a single bare DOI with Crossref or OpenAlex.")
        return doi, KbSciencePayload(dois=[doi])
    if args.provider == "arxiv" and args.action == "work":
        if len(query) > 256 or split_arxiv(query) != (query, None):
            raise ToolInputError("Use a bare, unversioned arXiv ID.")
    elif args.provider != "openalex" or not is_openalex_work(query):
        raise ToolInputError("Use an OpenAlex work ID such as W123456 for this action.")
    return query, KbSciencePayload(ids=[query])


def _label(value: str | None, limit: int) -> str:
    return " ".join(_URL.sub("", value or "").split())[:limit].rstrip()


def _published(work: KbScienceWork) -> str | None:
    published = work.publication
    if published.date:
        return published.date.isoformat()
    if not published.year:
        return None
    return f"{published.year:04d}" + (f"-{published.month:02d}" if published.month else "")


def _results(
    works: Sequence[KbScienceWork], args: ScienceSearchArgs, term: str,
    checks: Sequence[ActiveRules | None],
) -> tuple[list[dict[str, Any]], list[KbScienceWork], int]:
    """Project a safe subset, never a raw work, its abstract, access details or evidence URLs."""
    rows: list[dict[str, Any]] = []
    accepted: list[KbScienceWork] = []
    seen: set[str] = set()
    hidden = 0
    for work in works:
        if any(rule and (bounds := rule.date_range())
               and (work.publication.date is None or not bounds[0] <= work.publication.date <= bounds[1])
               for rule in checks):
            hidden += 1
            continue
        doi = _doi(work.doi)
        oa = work.provider_id if work.provider == "openalex" and is_openalex_work(work.provider_id) else None
        parsed = split_arxiv(work.arxiv_id) or split_arxiv(doi)
        aid = parsed[0] if parsed else None
        if ((args.action == "doi" and doi != term)
                or (args.action == "work" and term != (oa if args.provider == "openalex" else aid))):
            continue
        urls = [loc.url for loc in work.locations if loc.kind != "tei"]
        if aid:
            urls.insert(0, arxiv.abs_url(aid))
        if not urls and oa:
            urls.append(f"https://openalex.org/{oa}")
        safe = [url for url in dict.fromkeys(urls) if _host(url) and _allowed(url, checks)]
        if not safe:
            hidden += 1
            continue
        aliases = {value for value in (doi, aid, oa, *safe) if value}
        if seen.intersection(aliases):
            continue
        seen.update(aliases)
        url = safe[0]
        title = _label(work.title, 300) or doi or aid or oa or _host(url)
        row: dict[str, Any] = {
            "title": title, "url": url, "doi": doi, "openalex_id": oa, "arxiv_id": aid,
            "source_type": _label(work.publication_type, 60) or None, "published_at": _published(work),
            "authors": [_label(author, 90) for author in work.authors[:3]],
            "venue": _label(work.venue, 120) or None, **discussion_hint(url, title),
        }
        if len(safe) > 1:
            row["alternate_url"] = safe[1]
        if work.is_retracted is not None:
            row["is_retracted"] = work.is_retracted
        if work.arxiv_version:
            row["arxiv_version"] = work.arxiv_version
        if oa or work.provider == "crossref":
            row["cited_by_count"] = work.cited_by_count
        if oa and args.action == "work":
            row["referenced_ids"] = [i for i in work.referenced_ids if is_openalex_work(i)][:30]
        rows.append(row)
        accepted.append(work)
        if len(rows) == args.limit:
            break
    return rows, accepted, hidden


async def _lookup(
    science: ScienceGateway, args: ScienceSearchArgs, payload: KbSciencePayload, run_id: str,
) -> KbScienceResults:
    if args.action == "citing":
        return await science.citing(payload.ids, run_id=run_id)
    if args.action == "related":
        return await science.neighbours(payload.ids, [], run_id=run_id)
    search = KbScienceSearch(provider=args.provider, payload=payload, limit=args.limit)
    return await science.search(search, run_id=run_id)


def science_search_tool(
    science: ScienceGateway, broker: WebSearchBroker, rules: SearchRulesStore,
    runs: Callable[[str], RunRef | None], *, approval_timeout_s: float | None = None,
    on_results: Callable[[str, str, str, Sequence[KbScienceWork]], Awaitable[None]] | None = None,
) -> SkazTool:
    policy = BrowserPolicy(broker, rules, runs)

    async def run(context: ToolContext | None, args: ScienceSearchArgs) -> dict[str, Any]:
        ref = await disk_call(policy._run, context)
        term, payload = _payload(args)
        host = SCIENCE_HOSTS[args.provider]
        site = f"https://{host}"
        if not await disk_call(science.store.enabled):
            return {"status": "error", "reason": "science_consent_required",
                    "message": "Science catalogs are disabled in Settings. Nothing was sent."}
        query = WebQuery(SCIENCE_TOOL, f"{args.action} {term}")
        try:
            async with asyncio.timeout(approval_timeout_s) as deadline:
                record = await broker.request(ref, query, science_host=host, deadline=deadline)
        except TimeoutError:
            return {"status": "cancelled", "message": "Search approval expired. Nothing was sent."}
        if record.status == "denied":
            return {"status": "denied", "message": record.reason or DENIED}
        if record.status != "allowed" or await broker.started(record.id) is None:
            return {"status": "cancelled", "message": CANCELLED}

        async def guard(call: Call) -> None:
            if (call.host != host or call.provider != args.provider or call.payload != payload
                    or call.operation not in ("search", "citations")):
                raise ToolInputError(OUTSIDE)
            await disk_call(policy._running, ref, record, site, sending=True, intermediary=True)

        try:
            if record.query != f"[{host}] {query.query}":
                raise ToolInputError(OUTSIDE)
            with chat_search(guard):
                results = await _lookup(science, args, payload, ref.run_id)
            if not await disk_call(science.store.enabled):
                raise ScienceConsentRequired()
            checks = await disk_call(policy._running, ref, record, site, intermediary=True)
            rows, accepted, hidden = _results(results.works, args, term, checks)
            answer = {"status": "ok", "query": term, "provider": args.provider, "action": args.action,
                      "searched_with": host, "hidden_by_rules": hidden}
            rows, cut = _fit(SCIENCE_TOOL, answer, "links", rows, TEXT_MAX_OUTPUT_BYTES)
            links = [WebLink(row["title"], row[key]) for row in rows
                     for key in ("url", "alternate_url") if key in row]
            saved = await broker.record_links(record.id, links)
        except ScienceStop as exc:
            await broker.record_links(record.id, (), is_error=True)
            return {"status": "error", "reason": exc.stop_reason,
                    "retry_at": exc.retry_at.isoformat() if exc.retry_at else None}
        except BaseException:
            await asyncio.shield(broker.record_links(record.id, (), is_error=True))
            raise
        if saved is None or not ref.same_run(await disk_call(runs, ref.run_id)):
            raise ToolInputError(ENDED)
        if saved.links != tuple(links):
            raise ToolInputError(OUTSIDE)
        if on_results is not None and rows:
            # _fit keeps a prefix. Never hand over excluded, duplicate, or truncated results.
            await on_results(ref.chat_id, record.id, term, accepted[:len(rows)])
        return {**answer, "links": rows, "truncated": cut}

    return SkazTool(
        SCIENCE_TOOL,
        "Search scholarly catalogs (OpenAlex, Crossref, arXiv) for papers, DOIs, or citation "
        "graphs (waits for user Allow/Deny). "
        "Use when locating academic papers, checking DOIs/retractions, or tracing citing/related works. "
        "Do NOT use for general web pages (use skaz_web_search) or library files (use "
        "skaz_search); never send private text or retry a denial. "
        "Workflow: metadata proves bibliographic facts only — read returned url/alternate_url "
        "with skaz_web_read (mode='html' for DOI redirects) before claiming findings.",
        ScienceSearchArgs, run=run, timeout_s=None, untrusted_result=True,
        max_output_bytes=TEXT_MAX_OUTPUT_BYTES,
    )
