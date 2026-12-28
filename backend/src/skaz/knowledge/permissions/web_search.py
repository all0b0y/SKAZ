"""W-2: an agent's web search waits for the user before it is sent (query-only, decision W-a).

* :meth:`WebSearchBroker.request` records the exact query as a card and waits — without a
  timeout — for Allow once / Allow in this chat / Deny, or until the answer is stopped. A chat
  with "Allow in this chat" gets the query allowed at once; SKAZ still holds and records it
  (``auto``), so every query stays visible and query-only.
* The grant lives in ``web_search_grants`` (one row per chat): it survives a restart, ends with
  the chat or when the user revokes it, and never covers another chat or a wiki job.
* After a restart nothing waits any more: :meth:`recover` cancels what was pending.

N7: the user's search rules (``search_rules``) are snapshot on each request when it is asked; an
engine that filters by domain gets them as its domain filters (the verdict), and every result is
screened before it is recorded or given to the agent — the hidden links are only counted per site.

Logs carry ids, engines and states — never the query or the links.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import sqlite3
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from typing import Any, Literal, cast
from urllib.parse import quote_plus
from weakref import WeakValueDictionary

from ...native_io import disk_call, drain_on_cancel
from ..agents.web import WebLink, WebQuery, WebVerdict, clean_links
from ..errors import NotFound
from ..ids import new_id
from ..ids import utc_now as _now
from ..store.database import KnowledgeDatabase
from .broker import ALREADY, EXPIRED, NOT_WAITING, RESTARTED, STOPPED, PermissionConflict
from .browser_tunnel import BrowserFailure
from .search_rules import (
    ActiveRules,
    covered,
    engine_domains,
    normalize_site,
    restricted_query,
    revoke_web_grants,
    screen,
)
from .store import RunRef, record_owner
from .waits import RunWaits

log = logging.getLogger(__name__)

WebStatus = Literal["pending", "allowed", "denied", "cancelled"]
WebDecision = Literal["allow", "allow_chat", "deny"]
WebExecution = Literal["running", "done", "error", "stopped", "unknown"]
#: N7: every site the agent asked to search is outside the user's rules — nothing was sent.
OUTSIDE_RULES = ("Every site you asked to search is blocked or outside the user's allowed sites; nothing "
                 "was sent. Search without those sites, or say what is missing.")
DENIED = ("The user didn't allow this web search; nothing was sent. Don't search for it again unless "
          "the user asks — answer from the library or say what is missing.")
CANCELLED = "The web search was cancelled; nothing was sent."
SEARCH_FAILED = "Web search could not be completed. Try again."
_BROWSER_ERRORS = frozenset(reason.message for reason in BrowserFailure)
GENERAL_SEARCH = "duckduckgo.com"
NO_SITES = "Only these sites is on, but there are no sites. Web access is blocked. Nothing was sent."
_SITE_OPERATOR = re.compile(r"(?<![\w-])site:([^\s()]+)", re.IGNORECASE)


def _browser_terms(text: str, host: str, rules: ActiveRules | None,
                   allowed: tuple[str, ...]) -> tuple[str, str | None]:
    """Build the actual public query before approval. Never send the user's Never list."""
    if rules is None:
        return text, None
    if rules.only_empty:
        return text, NO_SITES
    if covered(host, rules.never):
        return text, OUTSIDE_RULES
    if host != GENERAL_SEARCH:
        return text, None  # A direct site form receives plain terms and has its own host check.
    text = rules.date_terms(text)
    if rules.hard:
        for token in _SITE_OPERATOR.findall(text):
            site = normalize_site(token)
            if (not site or covered(site, rules.never)
                    or (rules.only and not covered(site, rules.only))):
                return text, OUTSIDE_RULES
    if not allowed:
        return text, None
    # A site operator helps ranking. The independent filter on URLs is the hard boundary.
    if len(allowed) == 1:
        prefix = f"site:{allowed[0]}"
        if text.lower().startswith(prefix + " "):
            return text, None
    else:
        prefix = "(" + " OR ".join(f"site:{site}" for site in allowed) + ")"
    scoped = f"{prefix} {text}"
    if len(quote_plus(scoped)) + len("https://duckduckgo.com/?q=") > 4096:
        return text, ("This list is too long for one search URL. Use an allowed site's direct "
                      "search or narrow the list. Nothing was sent.")
    return scoped, None
#: Q1 n78 H-2: the agent's own search (Claude Code's WebSearch) under the user's hard search rules.
NATIVE_HELD = ("The user's search rules (blocked sites or «only these sites») are on in this chat, so SKAZ "
               "doesn't use your own web search here: SKAZ couldn't remove the links they rule out before "
               "you see them. Nothing was sent. Search with skaz_web_search if you have it in this chat; "
               "otherwise tell the user their search rules prevent this search.")


@dataclass(frozen=True)
class WebSearchRecord:
    id: str
    chat_id: str
    message_id: str
    run_id: str
    engine: str
    query: str
    allowed_domains: tuple[str, ...]
    blocked_domains: tuple[str, ...]
    status: WebStatus
    auto: bool
    reason: str | None
    links: tuple[WebLink, ...]
    created_at: str
    decided_at: str | None
    #: W-3b: the agent whose own search runs it (``None``: the asking agent's own search).
    searcher: str | None = None
    #: N7: the user's rules in force for this query (``None``: none were set, or an older record).
    rules: ActiveRules | None = None
    #: N7: links the rules removed from the result, per site.
    hidden: tuple[tuple[str, int], ...] = ()
    #: N9: None before execution, unknown for legacy; independent of permission.
    execution: WebExecution | None = None
    started_at: str | None = None
    duration_ms: int | None = None
    execution_error: str | None = None
    #: Native SDK identity or an internal browser marker scoped to this exact request.
    call_id: str | None = None

    @property
    def browser(self) -> bool:
        return self.searcher is None and self.call_id == _browser_marker(self.id)

    @property
    def science(self) -> bool:
        return self.searcher is None and self.call_id == f"skaz:science:{self.id}"


def _browser_marker(search_id: str) -> str:
    # Never infer the transport from model-controlled query text or a provider call ID prefix.
    return f"skaz:browser:{search_id}"


def _hidden(raw: object) -> tuple[tuple[str, int], ...]:
    data = json.loads(raw) if isinstance(raw, str) and raw else {}
    return tuple((str(site), int(count)) for site, count in data.items()
                 if isinstance(count, int)) if isinstance(data, dict) else ()


def _record(row: sqlite3.Row) -> WebSearchRecord:
    domains = json.loads(row["domains"] or "{}")
    links = json.loads(row["links"] or "[]")
    # Older versions stored misleading instructions. Keep history on the same safe vocabulary.
    error = row["execution_error"]
    if error and error not in _BROWSER_ERRORS:
        error = SEARCH_FAILED
    return WebSearchRecord(
        id=row["id"], chat_id=row["chat_id"], message_id=row["message_id"], run_id=row["run_id"],
        engine=row["engine"], query=row["query"],
        allowed_domains=tuple(domains.get("allowed") or ()),
        blocked_domains=tuple(domains.get("blocked") or ()),
        status=cast(WebStatus, row["status"]), auto=bool(row["auto"]), reason=row["reason"],
        links=tuple(WebLink(str(item.get("title", "")), str(item.get("url", ""))) for item in links
                    if isinstance(item, dict)),
        created_at=row["created_at"], decided_at=row["decided_at"], searcher=row["searcher"],
        rules=ActiveRules.from_json(json.loads(row["rules"])) if row["rules"] else None,
        hidden=_hidden(row["hidden"]),
        execution=cast(WebExecution | None, row["execution"]), started_at=row["started_at"],
        duration_ms=row["duration_ms"], execution_error=error, call_id=row["call_id"],
    )


class WebSearchStore:
    """Plain repository; callers run it off the event loop (``disk_call``)."""

    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    def add(self, record: WebSearchRecord) -> None:
        domains = {"allowed": list(record.allowed_domains), "blocked": list(record.blocked_domains)}
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO web_search_requests(id, chat_id, message_id, run_id, engine, query, domains, "
                "status, auto, reason, links, created_at, decided_at, searcher, rules, execution, "
                "started_at, duration_ms, execution_error, call_id) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (record.id, record.chat_id, record.message_id, record.run_id, record.engine, record.query,
                 json.dumps(domains), record.status, int(record.auto), record.reason, "[]", record.created_at,
                 record.decided_at, record.searcher,
                 json.dumps(record.rules.to_json(), ensure_ascii=False) if record.rules else None,
                 record.execution, record.started_at, record.duration_ms, record.execution_error,
                 record.call_id))
            record_owner(connection, record.id, record.chat_id, record.run_id)

    def get(self, search_id: str) -> WebSearchRecord | None:
        with self.db.read() as connection:
            row = connection.execute("SELECT * FROM web_search_requests WHERE id = ?",
                                     (search_id,)).fetchone()
        return _record(row) if row else None

    def get_many(self, ids: Sequence[str]) -> dict[str, WebSearchRecord]:
        if not ids:
            return {}
        marks = ",".join("?" for _ in ids)
        with self.db.read() as connection:
            rows = connection.execute(f"SELECT * FROM web_search_requests WHERE id IN ({marks})", ids)
            return {row["id"]: _record(row) for row in rows}

    def approved_result(self, chat_id: str, url: str) -> WebSearchRecord | None:
        """The newest successful (or legacy captured) exact result, scoped to this chat."""
        with self.db.read() as connection:
            row = connection.execute(
                "SELECT r.* FROM web_search_requests AS r WHERE r.chat_id = ? AND r.status = 'allowed' "
                "AND (r.execution IS NULL OR r.execution IN ('done', 'unknown')) "
                "AND EXISTS (SELECT 1 FROM json_each(r.links) AS link "
                "WHERE json_extract(link.value, '$.url') = ?) ORDER BY r.created_at DESC LIMIT 1",
                (chat_id, url)).fetchone()
        return _record(row) if row else None

    def update(self, search_id: str, *, expect: Sequence[str] | None = None,
               **fields: Any) -> WebSearchRecord | None:
        if not set(fields) <= {"status", "reason", "auto", "decided_at", "links", "hidden", "execution",
                              "started_at", "duration_ms", "execution_error"}:
            raise ValueError("Unknown web search fields")
        values = dict(fields)
        if "links" in values:
            values["links"] = json.dumps([{"title": link.title, "url": link.url} for link in values["links"]],
                                         ensure_ascii=False)
        if "hidden" in values:
            values["hidden"] = json.dumps(dict(values["hidden"]), ensure_ascii=False)
        query = f"UPDATE web_search_requests SET {', '.join(f'{name} = ?' for name in values)} WHERE id = ?"
        params: list[Any] = [*values.values(), search_id]
        if expect:
            query += f" AND status IN ({','.join('?' for _ in expect)})"
            params += list(expect)
        with self.db.write() as connection:
            changed = connection.execute(query, params).rowcount
        return self.get(search_id) if changed else None

    def pending(self, *, run_id: str | None = None) -> list[WebSearchRecord]:
        query = "SELECT * FROM web_search_requests WHERE status = 'pending'"
        params: tuple[str, ...] = ()
        if run_id is not None:
            query, params = query + " AND run_id = ?", (run_id,)
        with self.db.read() as connection:
            return [_record(row) for row in connection.execute(query, params).fetchall()]

    def unfinished(self, run_id: str) -> list[WebSearchRecord]:
        """Approved work whose outcome is still unobserved; terminal/legacy states are excluded."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT * FROM web_search_requests WHERE run_id = ? AND status = 'allowed' "
                "AND (execution IS NULL OR execution = 'running')", (run_id,)).fetchall()
        return [_record(row) for row in rows]

    def waiting_chats(self) -> set[str]:
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT DISTINCT chat_id FROM web_search_requests WHERE status = 'pending'").fetchall()
        return {row[0] for row in rows}

    def grant(self, chat_id: str, now: str) -> None:
        with self.db.write() as connection:
            connection.execute("INSERT OR IGNORE INTO web_search_grants(chat_id, granted_at) VALUES (?, ?)",
                               (chat_id, now))

    def granted_at(self, chat_id: str) -> str | None:
        with self.db.read() as connection:
            row = connection.execute("SELECT granted_at FROM web_search_grants WHERE chat_id = ?",
                                     (chat_id,)).fetchone()
        return str(row[0]) if row else None

    def revoke(self, chat_id: str) -> bool:
        with self.db.write() as connection:
            return revoke_web_grants(connection, chat_id)

    def recover_unfinished(self) -> int:
        """After process death there is no executor left to establish an outcome or duration."""
        with self.db.write() as connection:
            return connection.execute(
                "UPDATE web_search_requests SET execution = 'unknown', duration_ms = NULL, "
                "execution_error = NULL WHERE status = 'allowed' "
                "AND (execution IS NULL OR execution = 'running')").rowcount

    def cancel_all_pending(self, now: str, reason: str) -> int:
        with self.db.write() as connection:
            return connection.execute(
                "UPDATE web_search_requests SET status = 'cancelled', reason = ?, decided_at = ? "
                "WHERE status = 'pending'", (reason, now)).rowcount


Listener = Callable[[WebSearchRecord], None]
#: N7: the rules for a search about to be asked in a chat (a snapshot; spends nothing).
RulesSource = Callable[[str], ActiveRules]
#: N7: spends a chat's «Search everywhere once» — when a search that used it is allowed (Q1 n78 L-1).
SpendOnce = Callable[[str], None]


class WebSearchBroker:
    def __init__(self, store: WebSearchStore, waits: RunWaits, *, clock: Callable[[], str] = _now,
                 rules: RulesSource | None = None,
                 monotonic: Callable[[], float] = time.monotonic) -> None:
        self.store = store
        #: N7: set by the runtime once the rules store exists (``None``: no rules, e.g. in tests).
        self.rules = rules
        #: The rules in force now, without spending anything (Q1 H-2: may the agent's own search run?).
        self.current: RulesSource | None = None
        #: Spends «Search everywhere once» once a search that used it is allowed (not on Deny, L-1).
        self.spend: SpendOnce | None = None
        #: Runs whose every query waits for the user, whatever was allowed for the chat before.
        self.always_ask: Callable[[str], bool] | None = None
        self.waits = waits
        self._clock = clock
        self._monotonic = monotonic
        self._started: dict[str, float] = {}
        self._execution_lock = asyncio.Lock()
        self._once_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
        self._futures: dict[str, asyncio.Future[WebSearchRecord]] = {}
        self._grantable: dict[str, WebSearchRecord] = {}
        self._decisions = asyncio.Lock()
        self.listeners: list[Listener] = []

    def _notify(self, record: WebSearchRecord) -> None:
        for listener in list(self.listeners):
            try:
                listener(record)
            except Exception as error:  # a listener must never break the agent's call
                log.error("Web search listener failed for %s: %s", record.id, type(error).__name__)

    def recover(self) -> int:
        """Startup: queries left pending by an earlier process can't be answered now."""
        count = self.store.cancel_all_pending(self._clock(), RESTARTED)
        unknown = self.store.recover_unfinished()
        self._started.clear()
        if count:
            log.info("Cancelled %d web searches left by an earlier start", count)
        if unknown:
            log.info("Marked %d unfinished web searches unknown after restart", unknown)
        return count + unknown

    def _spend(self, record: WebSearchRecord) -> None:
        """Use a one-off exception in the same transaction as its approval."""
        if self.spend is not None and record.rules is not None and record.rules.everywhere_once:
            self.spend(record.chat_id)

    def _add_allowed(self, record: WebSearchRecord) -> None:
        with self.store.db.transaction():
            self.store.add(record)
            self._spend(record)

    async def native_held(self, chat_id: str) -> bool:
        """The user's hard rules keep the asking agent's own search off in this chat (Q1 n78 H-2)."""
        if self.current is None:
            return False
        return (await disk_call(self.current, chat_id)).hard

    def get(self, search_id: str) -> WebSearchRecord:
        record = self.store.get(search_id)
        if record is None:
            raise NotFound("Web search not found.")
        return record

    async def request(self, run: RunRef, query: WebQuery, *,
                      browser_host: str | None = None, science_host: str | None = None,
                      deadline: asyncio.Timeout | None = None) -> WebSearchRecord:
        rules = await disk_call(self.rules, run.chat_id) if self.rules is not None else None
        if rules and rules.everywhere_once and self.rules is not None:
            # A concurrent call must see whether the first one was allowed before showing its card.
            async with self._once_locks.setdefault(run.chat_id, asyncio.Lock()):
                current = await disk_call(self.rules, run.chat_id)
                return await self._request(run, query, current, browser_host, science_host, deadline)
        return await self._request(run, query, rules, browser_host, science_host, deadline)

    async def _request(self, run: RunRef, query: WebQuery, rules: ActiveRules | None,
                       browser_host: str | None, science_host: str | None,
                       deadline: asyncio.Timeout | None) -> WebSearchRecord:
        now = self._clock()
        allowed, blocked = query.allowed_domains, query.blocked_domains
        refusal = NO_SITES if rules and rules.only_empty else None
        if rules and rules.web_off:
            refusal = "Web search is off in this chat. Nothing was sent."
        if rules is not None and query.searcher is None:
            sent = engine_domains(rules, allowed, blocked)
            allowed, blocked = sent.allowed, sent.blocked
            if sent.refused:
                refusal = refusal or OUTSIDE_RULES
        display = restricted_query(query.query, rules) if query.searcher is not None else query.query
        if browser_host is not None:
            terms, reason = _browser_terms(query.query, browser_host, rules, allowed)
            display = f"[{browser_host}] {terms}"
            refusal = refusal or reason
        search_id = new_id("web")
        call_id = query.call_id if query.searcher is None else None
        if science_host is not None:
            display = f"[{science_host}] {query.query}"
            if rules and covered(science_host, rules.never):
                refusal = refusal or OUTSIDE_RULES
            call_id = f"skaz:science:{search_id}"
        base = WebSearchRecord(
            id=search_id, chat_id=run.chat_id, message_id=run.message_id, run_id=run.run_id,
            engine=str(run.engine),
            query=display,
            allowed_domains=allowed,
            blocked_domains=blocked, status="pending", auto=False, reason=None, links=(),
            created_at=now, decided_at=None, searcher=query.searcher,
            rules=None if rules is None or rules.empty else rules,
            call_id=_browser_marker(search_id) if browser_host is not None else call_id)
        if refusal:
            record = replace(base, status="denied", auto=True, reason=refusal, decided_at=now)
            await disk_call(self.store.add, record)
            log.info("Web search %s (%s) refused by the user's search rules", record.id, record.engine)
            self._notify(record)
            return record
        asks = self.always_ask is not None and await disk_call(self.always_ask, run.run_id)
        future: asyncio.Future[WebSearchRecord] = asyncio.get_running_loop().create_future()
        self._futures[base.id] = future
        self.waits.begin(run.run_id)
        try:
            async with self._decisions:
                if not asks and await disk_call(self.store.granted_at, run.chat_id) is not None:
                    base = replace(base, status="allowed", auto=True, decided_at=now)
                elif not asks:
                    self._grantable[base.id] = base
                await disk_call(self._add_allowed if base.auto else self.store.add, base)
                self._notify(base)
                if base.auto:
                    return base
            return await future
        except asyncio.CancelledError:
            reason = EXPIRED if deadline and deadline.expired() else STOPPED
            stopped = await disk_call(self.store.update, base.id, expect=("pending", "allowed"),
                                      status="cancelled", reason=reason, decided_at=self._clock())
            if stopped is not None:
                self._notify(stopped)
            raise
        finally:
            self.waits.end(run.run_id)
            self._futures.pop(base.id, None)
            self._grantable.pop(base.id, None)

    async def decide(self, search_id: str, decision: WebDecision) -> WebSearchRecord:
        async with self._decisions:
            return await drain_on_cancel(self._decide(search_id, decision))

    async def _decide(self, search_id: str, decision: WebDecision) -> WebSearchRecord:
        record = await disk_call(self.get, search_id)
        if record.status != "pending":
            raise PermissionConflict(ALREADY, "ALREADY_DECIDED")
        future = self._futures.get(search_id)
        if future is None or future.done():
            stale = await disk_call(self.store.update, search_id, expect=("pending",), status="cancelled",
                                    reason=NOT_WAITING, decided_at=self._clock())
            if stale is not None:
                self._notify(stale)
            raise PermissionConflict(NOT_WAITING, "NOT_WAITING")
        if self.current is not None and decision != "deny":
            live = await disk_call(self.current, record.chat_id)
            if live.web_off or live.time_window != (record.rules or ActiveRules()).time_window:
                decision = "deny"
        peers = [peer for peer in self._grantable.values()
                 if decision == "allow_chat" and peer.id != record.id and peer.chat_id == record.chat_id
                 and not self._futures[peer.id].done()
                 and (peer.rules or ActiveRules()).time_window == (record.rules or ActiveRules()).time_window]
        now = self._clock()

        def save() -> list[WebSearchRecord]:
            with self.store.db.transaction():
                status = "denied" if decision == "deny" else "allowed"
                updated = self.store.update(search_id, expect=("pending",), status=status, decided_at=now)
                if updated is None:
                    raise PermissionConflict(ALREADY, "ALREADY_DECIDED")
                records = [updated]
                if decision == "allow_chat":
                    self.store.grant(record.chat_id, now)
                    for peer in peers:
                        auto = self.store.update(peer.id, expect=("pending",), status="allowed",
                                                 decided_at=now, auto=True)
                        if auto is not None:
                            records.append(auto)
                if status == "allowed":
                    for item in records:
                        self._spend(item)
                return records

        decided = await disk_call(save)
        for item in decided:
            waiting = self._futures.get(item.id)
            if waiting is not None and not waiting.done():
                waiting.set_result(item)
            self._notify(item)
        return decided[0]

    async def cancel_run(self, run_id: str, reason: str = STOPPED, *,
                         execution: Literal["stopped", "unknown"] = "stopped") -> int:
        count = 0
        for record in await disk_call(self.store.pending, run_id=run_id):
            updated = await disk_call(self.store.update, record.id, expect=("pending",), status="cancelled",
                                      reason=reason, decided_at=self._clock())
            if updated is None:
                continue
            count += 1
            future = self._futures.get(record.id)
            if future is not None and not future.done():
                future.set_result(updated)
            self._notify(updated)
        async with self._execution_lock:
            for record in await disk_call(self.store.unfinished, run_id):
                started = self._started.get(record.id)
                duration = (max(0, round((self._monotonic() - started) * 1000))
                            if execution == "stopped" and started is not None else None)
                updated = await disk_call(self.store.update, record.id, expect=("allowed",),
                                          execution=execution, duration_ms=duration)
                if updated is not None:
                    count += 1
                    self._started.pop(record.id, None)
                    self._notify(updated)
        return count

    async def started(self, search_id: str) -> WebSearchRecord | None:
        """The caller hands an approved request to its executor; approval alone does not start it."""
        async with self._execution_lock:
            record = await disk_call(self.store.get, search_id)
            if record is None or record.status != "allowed" or record.execution is not None:
                return None
            started = self._monotonic()
            updated = await disk_call(self.store.update, search_id, expect=("allowed",),
                                      execution="running", started_at=self._clock())
            if updated is not None:
                self._started[search_id] = started
                self._notify(updated)
            return updated

    async def record_links(self, search_id: str, links: Sequence[WebLink], *,
                           is_error: bool = False, live: ActiveRules | None = None,
                           browser_failure: BrowserFailure | None = None) -> WebSearchRecord | None:
        """An observed result, including zero links; never infer completion from permission."""
        async with self._execution_lock:
            record = await disk_call(self.store.get, search_id)
            if record is None or record.status != "allowed" or record.execution not in (None, "running"):
                return None
            screened = screen(clean_links(links), record.rules, live)
            error = browser_failure.message if record.browser and browser_failure else SEARCH_FAILED
            started = self._started.get(search_id)
            duration = max(0, round((self._monotonic() - started) * 1000)) if started is not None else None
            updated = await disk_call(self.store.update, search_id, expect=("allowed",),
                                      links=screened.kept, hidden=screened.hidden,
                                      execution="error" if is_error else "done", duration_ms=duration,
                                      execution_error=error if is_error else None)
            if updated is not None:
                self._started.pop(search_id, None)
                self._notify(updated)
            return updated

    def close(self) -> None:
        for future in list(self._futures.values()):
            with contextlib.suppress(asyncio.InvalidStateError):
                future.cancel()


@dataclass(frozen=True)
class ChatWebGate:
    """The web gate of one chat answer (``AgentTurn.web``)."""

    broker: WebSearchBroker
    run: RunRef

    async def approve(self, query: WebQuery, *, deadline: asyncio.Timeout | None = None) -> WebVerdict:
        if query.searcher is None and await self.broker.native_held(self.run.chat_id):
            # Refused before any card: the chat searches through ``skaz_web_search`` (it says so).
            return WebVerdict(False, NATIVE_HELD)
        record = await self.broker.request(self.run, query, deadline=deadline)
        if record.status == "allowed":
            if record.rules is None:
                return WebVerdict(True, search_id=record.id)
            return WebVerdict(True, search_id=record.id, allowed_domains=record.allowed_domains,
                              blocked_domains=record.blocked_domains, rules=record.rules,
                              effective_query=record.query if record.query != query.query else None)
        if record.status == "denied":
            return WebVerdict(False, record.reason or DENIED, search_id=record.id)
        return WebVerdict(False, CANCELLED, search_id=record.id)

    async def started(self, search_id: str) -> WebSearchRecord | None:
        return await self.broker.started(search_id)

    async def results(self, search_id: str, links: Sequence[WebLink], *,
                      is_error: bool = False, live: ActiveRules | None = None) -> WebSearchRecord | None:
        """Record the observed outcome, retaining only the links the user's rules allow (N7)."""
        return await self.broker.record_links(search_id, links, is_error=is_error, live=live)
