"""Approval and provenance for isolated, read-only browser searches.

Site selection is a closed set, independent of model-supplied terms. The browser
transport additionally enforces network isolation for redirects and subresources.
"""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import replace
from typing import Any
from urllib.parse import urlsplit

from ...native_io import disk_call
from ..agents.tools import ToolContext, ToolInputError
from ..agents.web import WebLink, WebQuery, clean_links, link_host, query_problem
from ..sources.fetch import public_name
from .browser_tunnel import BrowserFailure
from .search_rules import ActiveRules, SearchRulesStore, active_rules, covered, normalize_site, screen
from .store import RunRef
from .web_evidence import discussion_hint
from .web_search import CANCELLED, DENIED, GENERAL_SEARCH, WebSearchBroker, WebSearchRecord

SEARCH_HOSTS = frozenset({
    GENERAL_SEARCH, "docs.python.org", "en.wikipedia.org", "ru.wikipedia.org", "arxiv.org",
    "pubmed.ncbi.nlm.nih.gov", "www.rfc-editor.org", "docs.djangoproject.com", "developer.mozilla.org",
})
NOT_APPROVED = "Open a public HTTPS result of an approved search in this chat."
OUTSIDE = "This site or link is outside the search approval or the chat's current website rules."
ENDED = "The chat answer has ended. Browser access is closed."
Search = Callable[[str], Awaitable[Sequence[WebLink]]]


def _host(url: str) -> str:
    """Require a public, unambiguous HTTPS origin at the standard port, without credentials."""
    if (not url.startswith("https://") or len(url.encode("utf8", "replace")) > 4096
            or not url.isprintable() or any(c.isspace() for c in url)):
        return ""
    host = link_host(url)
    if not host or not normalize_site(host) or not public_name(url):
        return ""
    return host if urlsplit(url).netloc.lower() in (host, f"{host}:443") else ""


def _allowed(url: str, rules: Sequence[ActiveRules | None]) -> bool:
    return all(screen((WebLink("", url),), rule).kept for rule in rules)


class BrowserNavigationError(ToolInputError):
    """Only fixed, site-independent messages may reach the search history."""

    def __init__(self, failure: BrowserFailure):
        self.failure = failure
        super().__init__(failure.message)


class BrowserPolicy:
    def __init__(self, broker: WebSearchBroker, rules: SearchRulesStore,
                 runs: Callable[[str], RunRef | None], *, approval_timeout_s: float | None = None) -> None:
        self.broker, self.rules, self.runs = broker, rules, runs
        self.approval_timeout_s = approval_timeout_s

    def _run(self, context: ToolContext | None) -> RunRef:
        ref = self.runs(context.run_id) if context else None
        if ref is None:
            raise ToolInputError(ENDED)
        return ref

    def _checks(self, record: WebSearchRecord) -> tuple[ActiveRules | None, ...]:
        # An unspent exception belongs to the next search, never to an older result.
        chat = replace(self.rules.chat(record.chat_id), everywhere_once=False)
        current = active_rules(self.rules.global_rules(), chat, beta=self.rules.beta())
        if record.rules and record.rules.everywhere_once:
            current = replace(current, only=())
        if current.time_window != (record.rules or ActiveRules()).time_window:
            raise ToolInputError(OUTSIDE)
        requested = ActiveRules(only=record.allowed_domains, never=record.blocked_domains)
        return record.rules, current, requested

    def _running(self, ref: RunRef, record: WebSearchRecord, site: str, *,
                 sending: bool = False, intermediary: bool = False) -> tuple[ActiveRules | None, ...]:
        latest = self.broker.store.get(record.id)
        if (not ref.same_run(self.runs(ref.run_id)) or latest is None or latest.chat_id != ref.chat_id
                or latest.status != "allowed" or latest.execution != "running"):
            raise ToolInputError(ENDED)
        rules = self._checks(latest)
        host = _host(site)
        if intermediary or host == GENERAL_SEARCH:
            # Only constrains *sources*. The search intermediary is disclosed on the card
            # and can be blocked explicitly. Do not issue a stale, broader approved query.
            if not host or any(r and (r.web_off or r.only_empty or covered(host, r.never)) for r in rules):
                raise ToolInputError(OUTSIDE)
            current = rules[1]
            if sending and current:
                before = latest.rules or ActiveRules()
                if current.only != before.only or current.never != before.never:
                    raise ToolInputError("Website rules changed. Nothing was sent. Start a new search.")
        elif not _allowed(site, rules):
            raise ToolInputError(OUTSIDE)
        return rules

    async def search(self, context: ToolContext | None, site_url: str, query: str,
                     execute: Search) -> dict[str, Any]:
        """Show the site and exact terms. Only the terms go to the site's search form."""
        ref = await disk_call(self._run, context)
        host = _host(site_url)
        if host not in SEARCH_HOSTS or site_url not in (f"https://{host}", f"https://{host}/"):
            raise ToolInputError("Choose a supported browser search site.")
        if problem := query_problem(query):
            raise ToolInputError(problem)
        terms = query.strip()
        domains = () if host == GENERAL_SEARCH else (host,)
        request = WebQuery("skaz_web_search", terms, allowed_domains=domains)
        try:
            async with asyncio.timeout(self.approval_timeout_s) as deadline:
                record = await self.broker.request(ref, request, browser_host=host, deadline=deadline)
        except TimeoutError:
            return {"status": "cancelled", "message": "Search approval expired. Nothing was sent."}
        if record.status == "denied":
            return {"status": "denied", "message": record.reason or DENIED}
        if record.status != "allowed" or await self.broker.started(record.id) is None:
            return {"status": "cancelled", "message": CANCELLED}
        try:
            prefix = f"[{host}] "
            if not record.query.startswith(prefix):
                raise ToolInputError(OUTSIDE)
            await disk_call(self._running, ref, record, site_url, sending=True)
            results = await execute(record.query[len(prefix):])
            rules = await disk_call(self._running, ref, record, site_url)
            links = clean_links([link for link in results if (target := _host(link.url))
                                 and (host == GENERAL_SEARCH or target == host)])
            # The broker screens the approval snapshot and records only counts for hidden sites.
            # Withhold additional links rejected by newer rules before they reach its storage.
            snapshot = screen(links, record.rules)
            withheld = {link.url for link in snapshot.kept if not _allowed(link.url, rules[1:])}
            saved = await self.broker.record_links(
                record.id, tuple(link for link in links if link.url not in withheld))
        except BaseException as exc:
            failure = exc.failure if isinstance(exc, BrowserNavigationError) else None
            await asyncio.shield(self.broker.record_links(record.id, (), is_error=True,
                                                           browser_failure=failure))
            raise
        if saved is None or await disk_call(self.runs, ref.run_id) != ref:
            raise ToolInputError(ENDED)
        note: dict[str, str] = {}
        if links and not saved.links:
            from .web_tool import NOTHING_ON_ALLOWED

            only = next((rule.only for rule in rules if rule and rule.only), ())
            note["note"] = NOTHING_ON_ALLOWED.format(sites=", ".join(only) or "site filters")
        return {
            "status": "ok", "query": terms, "searched_with": host, **note,
            "links": [{"title": link.title, "url": link.url, **discussion_hint(link.url, link.title)}
                      for link in saved.links],
            "hidden_by_rules": len(links) - len(saved.links),
        }

    async def approved(self, context: ToolContext | None, url: str) -> WebSearchRecord:
        """An exact result can be reused in the same chat, subject to current rules."""
        ref = await disk_call(self._run, context)
        if not _host(url):
            raise ToolInputError(NOT_APPROVED)
        record = await disk_call(self.broker.store.approved_result, ref.chat_id, url)
        if record is None:
            raise ToolInputError(NOT_APPROVED)
        await self.guard(context, record, url, url)
        return record

    def _guard(self, context: ToolContext | None, record: WebSearchRecord,
               original: str, destination: str) -> None:
        ref = self._run(context)
        latest = self.broker.store.get(record.id)
        if (latest is None or latest.chat_id != ref.chat_id or latest.status != "allowed"
                or latest.execution not in (None, "done", "unknown")
                or not any(link.url == original for link in latest.links)):
            raise ToolInputError(NOT_APPROVED)
        host = _host(original)
        checks = self._checks(latest)
        if (not host or host != _host(destination) or not _allowed(original, checks)
                or not _allowed(destination, checks)):
            raise ToolInputError(OUTSIDE)

    async def guard(self, context: ToolContext | None, record: WebSearchRecord,
                    original: str, destination: str) -> None:
        """Check every hop against the root result. The driver must also verify click provenance."""
        await disk_call(self._guard, context, record, original, destination)
