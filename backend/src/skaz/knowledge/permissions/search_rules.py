"""N7: the user's search rules — kept by SKAZ's code, not by the model.

Three kinds of web rules (N7 decision 1):

* **Never** sites — hard. Sent to an engine that can filter (Claude Code's WebSearch
  ``blocked_domains``, honoured by Anthropic) *and* removed by SKAZ from every result before the
  chat agent gets it.
* **Only these sites** (a switch + a list) — hard the same way: links outside the list are removed.
* **Prefer** sites — soft: a hint in the agent's instructions, shown on the search card.

Levels (decision 2, revised): global rules in Settings → Search, and changes for one chat from the
composer panel. A chat starts from Settings; it may add its own Never sites but never lifts a global
one. A domain covers its subdomains (``example.com`` → ``*.example.com``). The user's own «Add
link» is not a search and is never restricted here.

The chat part also holds the chat's library sources (N7-4: All / Only these / Excluded) and the
one-shot «Search everywhere once» the user clicked on a card (lifts «only these sites» for the next
search of that chat; Never still applies).

Logs carry chat ids only — never sites or queries.
"""
from __future__ import annotations

import contextlib
import json
import re
import sqlite3
import unicodedata
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from functools import cached_property
from typing import Any, Literal, Protocol, cast
from urllib.parse import urlsplit

from ..agents.web import WebLink, link_host
from ..errors import KnowledgeError
from ..ids import utc_now, utc_now_ms
from ..store.database import KnowledgeDatabase

#: Settings keys of the global web rules and the Only/Prefer feature flag.
SETTINGS_KEY = "search_rules"
BETA_KEY = "search_beta"
#: Most sites in one list (a longer list is refused, never cut silently).
MAX_SITES = 100
#: Most library sources a chat may pin or exclude.
MAX_SOURCES = 200

RulesOrigin = Literal["settings", "chat"]
FocusMode = Literal["library", "materials", "wiki", "agent"]
WebMode = Literal["ask", "allow", "off"]
TimeWindow = Literal["any", "5y", "1y"]
FOCUS_KEY = "chat_focus"


def _window(data: Mapping[str, Any]) -> TimeWindow:
    value = data.get("time_window")
    return cast(TimeWindow, value) if value in ("5y", "1y") else "any"


_DOTS = str.maketrans({"\u3002": ".", "\uff0e": ".", "\uff61": "."})
_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


class BadSite(KnowledgeError):
    """A list entry that is no site (shown to the user as is)."""

    status_code = 422


def normalize_site(text: object) -> str | None:
    """``https://www.Example.com/path`` → ``example.com``; ``None`` when it is no site.

    Accepts a bare domain, a ``*.`` prefix, a URL; keeps subdomains other than ``www``.
    Non-ASCII names are stored in their IDNA (punycode) form, as links carry them."""
    if not isinstance(text, str):
        return None
    raw = text.strip().lower()
    if not raw or len(raw) > 300 or any(char.isspace() for char in raw):
        return None
    try:
        raw = (urlsplit(raw).hostname or "") if "://" in raw else raw.split("/", 1)[0].split(":", 1)[0]
    except ValueError:
        return None
    raw = unicodedata.normalize("NFKC", raw).translate(_DOTS).lower()
    raw = raw.removeprefix("*.").removeprefix(".").rstrip(".").removeprefix("www.")
    try:
        raw = raw.encode("idna").decode("ascii")
    except (UnicodeError, ValueError):
        return None
    labels = raw.split(".")
    if len(labels) < 2 or len(raw) > 253 or not all(_LABEL.match(label) for label in labels):
        return None
    if labels[-1].isdigit():
        return None  # an IP address is no site name
    return raw


def sites(items: Iterable[object], *, strict: bool = True) -> tuple[str, ...]:
    """Normalised, each once, in the given order. ``strict``: a bad entry is refused (``BadSite``)."""
    out: list[str] = []
    for item in items:
        site = normalize_site(item)
        if site is None:
            if strict:
                raise BadSite(f"«{str(item)[:80]}» is not a site. Write it like example.com.")
            continue
        if site not in out:
            out.append(site)
    if len(out) > MAX_SITES:
        raise BadSite(f"At most {MAX_SITES} sites in one list.")
    return tuple(out)


def host_of(url: str) -> str:
    """The link's host as a browser opens it, in the lists' IDNA form (``""``: unclear — never kept
    under «only these sites», and hidden whenever a hard rule is in force)."""
    return link_host(url)


def covers(site: str, host: str) -> bool:
    """``site`` covers ``host`` and its subdomains."""
    return bool(host) and (host == site or host.endswith("." + site))


def covered(host: str, listed: Sequence[str]) -> bool:
    return any(covers(site, host) for site in listed)


@dataclass(frozen=True)
class WebRules:
    """Global rules (Settings → Search), or a chat's own web lists (``never`` = the chat's additions)."""

    never: tuple[str, ...] = ()
    only_on: bool = False
    only: tuple[str, ...] = ()
    prefer: tuple[str, ...] = ()

    def to_json(self) -> dict[str, Any]:
        return {"never": list(self.never), "only_on": self.only_on, "only": list(self.only),
                "prefer": list(self.prefer)}

    @classmethod
    def from_json(cls, data: object) -> WebRules:
        if not isinstance(data, Mapping):
            return cls()
        return cls(never=sites(_list(data.get("never")), strict=False), only_on=data.get("only_on") is True,
                   only=sites(_list(data.get("only")), strict=False),
                   prefer=sites(_list(data.get("prefer")), strict=False))


def _list(value: object) -> list[object]:
    return list(value) if isinstance(value, list | tuple) else []


def _ids(value: object) -> tuple[str, ...]:
    out: list[str] = []
    for item in _list(value):
        if isinstance(item, str) and 0 < len(item) <= 160 and item not in out:
            out.append(item)
    return tuple(out[:MAX_SOURCES])


@dataclass(frozen=True)
class ChatRules:
    """One chat's changes. ``web`` ``None``: the web lists are as in Settings."""

    web: WebRules | None = None
    #: N7-4 «Use only these sources»: the library tools give the agent only ``sources``.
    sources_only: bool = False
    #: Material and wiki page ids («only these»).
    sources: tuple[str, ...] = ()
    #: «Exclude from this chat»: material and page ids the agent no longer gets in this chat.
    excluded: tuple[str, ...] = ()
    #: «Search everywhere once», clicked on a card: the next search ignores «only these sites».
    everywhere_once: bool = False
    #: Q1 n78 M-7: when the library sources (only / sources / excluded) last changed (``None``: unknown) —
    #: the citation check counts only answers written since.
    sources_since: str | None = None
    mode: FocusMode = "library"
    web_mode: WebMode = "ask"
    time_window: TimeWindow = "any"
    # Resolve modes and folder contents against live library data, never persist expanded ids.
    eligible: frozenset[str] | None = field(default=None, compare=False, repr=False)
    folders: frozenset[str] | None = field(default=None, compare=False, repr=False)

    @property
    def library_sources(self) -> tuple[FocusMode, bool, tuple[str, ...], tuple[str, ...]]:
        return self.mode, self.sources_only, self.sources, self.excluded

    @property
    def is_default(self) -> bool:
        return (self.web is None and not self.sources_only and not self.sources and not self.excluded
                and not self.everywhere_once and self.mode == "library" and self.web_mode == "ask"
                and self.time_window == "any")

    def to_json(self) -> dict[str, Any]:
        return {"web": self.web.to_json() if self.web is not None else None,
                "sources_only": self.sources_only, "sources": list(self.sources),
                "excluded": list(self.excluded), "everywhere_once": self.everywhere_once,
                "sources_since": self.sources_since, "mode": self.mode,
                "web_mode": self.web_mode, "time_window": self.time_window}

    @classmethod
    def from_json(cls, data: object) -> ChatRules:
        if not isinstance(data, Mapping):
            return cls()
        web = data.get("web")
        mode = data.get("mode", "library")
        access = data.get("web_mode")
        return cls(mode=cast(FocusMode, mode) if mode in ("library", "materials", "wiki") else "agent",
                   web_mode=cast(WebMode, access) if access in ("off", "allow") else "ask",
                   time_window=_window(data),
                   web=WebRules.from_json(web) if isinstance(web, Mapping) else None,
                   sources_only=data.get("sources_only") is True, sources=_ids(data.get("sources")),
                   excluded=_ids(data.get("excluded")), everywhere_once=data.get("everywhere_once") is True,
                   sources_since=since if isinstance(since := data.get("sources_since"), str) else None)


def chat_web_rules(own: WebRules | None, settings: WebRules) -> WebRules | None:
    """Keep only a chat's actual changes; inherited Never sites remain global and cannot be lifted."""
    if own is None:
        return None
    own = replace(own, never=tuple(site for site in own.never if site not in settings.never))
    return None if own == replace(settings, never=()) else own


@dataclass(frozen=True)
class ActiveRules:
    """The web rules in force for one search (a snapshot is kept on its card)."""

    never: tuple[str, ...] = ()
    #: Only these sites; empty when the mode is off (or lifted once).
    only: tuple[str, ...] = ()
    prefer: tuple[str, ...] = ()
    #: Where the lists come from: Settings, or this chat's changes.
    origin: RulesOrigin = "settings"
    #: «Search everywhere once» lifted «only these sites» for this search.
    everywhere_once: bool = False
    #: Never sites that came from Settings (a chat can't lift them; the card marks them).
    settings_never: tuple[str, ...] = field(default=(), compare=False)
    #: An enabled, empty allowlist must never silently open the entire web.
    only_empty: bool = False
    web_off: bool = False
    time_window: TimeWindow = "any"

    def date_range(self) -> tuple[date, date] | None:
        if self.time_window == "any":
            return None
        today = datetime.now(UTC).date()
        year = today.year - (1 if self.time_window == "1y" else 5)
        try:
            start = today.replace(year=year)
        except ValueError:  # Leap day
            start = today.replace(year=year, day=28)
        return start, today

    def date_terms(self, query: str) -> str:
        """Web links carry no date. Restrict the actual search without inventing result dates."""
        bounds = self.date_range()
        if bounds is None:
            return query
        start, today = bounds
        return f"({query}) after:{start - timedelta(days=1)} before:{today + timedelta(days=1)}"


    @property
    def empty(self) -> bool:
        return not (self.hard or self.prefer or self.everywhere_once)

    @property
    def hard(self) -> bool:
        """A Never site or «only these sites» is in force (Prefer is only a hint)."""
        return bool(self.never or self.only or self.only_empty or self.web_off or self.time_window != "any")

    def to_json(self) -> dict[str, Any]:
        return {"never": list(self.never), "only": list(self.only), "prefer": list(self.prefer),
                "origin": self.origin, "everywhere_once": self.everywhere_once,
                "settings_never": list(self.settings_never), "only_empty": self.only_empty,
                "web_off": self.web_off, "time_window": self.time_window}

    @classmethod
    def from_json(cls, data: object) -> ActiveRules | None:
        if not isinstance(data, Mapping):
            return None
        origin = data.get("origin")
        return cls(never=sites(_list(data.get("never")), strict=False),
                   only=sites(_list(data.get("only")), strict=False),
                   prefer=sites(_list(data.get("prefer")), strict=False),
                   origin="chat" if origin == "chat" else "settings",
                   everywhere_once=data.get("everywhere_once") is True,
                   only_empty=data.get("only_empty") is True,
                   web_off=data.get("web_off") is True, time_window=_window(data),
                   settings_never=sites(_list(data.get("settings_never")), strict=False))


def restricted_query(query: str, rules: ActiveRules | None) -> str:
    """The effective query shown BEFORE approval and sent to a query-only searcher.

    Site tokens express search intent, not the hard boundary: screen() still filters every result.
    Keep raw-query validation separate: generated operators can legitimately exceed its length cap.
    """
    if rules is None or not rules.hard or rules.only_empty:
        return query
    query = rules.date_terms(query)
    if not (rules.only or rules.never):
        return query
    restrictions: list[str] = []
    if rules.only:
        allowed = " OR ".join(f"site:{site}" for site in rules.only)
        restrictions.append(f"({allowed})" if len(rules.only) > 1 else allowed)
    restrictions.extend(f"-site:{site}" for site in rules.never)
    return f"({query}) {' '.join(restrictions)}"


def active_rules(settings: WebRules, chat: ChatRules | None, *, beta: bool = False) -> ActiveRules:
    """What applies in a chat. Never is always active; Only/Prefer require the persisted Beta flag."""
    own = chat.web if chat is not None else None
    lists = own if own is not None else settings
    never = sites((*settings.never, *(own.never if own is not None else ())), strict=False)
    only = lists.only if beta and lists.only_on else ()
    once = bool(chat is not None and chat.everywhere_once and only)
    return ActiveRules(never=never, only=() if once else only, prefer=lists.prefer if beta else (),
                       only_empty=beta and lists.only_on and not lists.only,
                       origin="chat" if own is not None else "settings", everywhere_once=once,
                       web_off=chat is not None and chat.web_mode == "off",
                       time_window=chat.time_window if chat else "any", settings_never=settings.never)


@dataclass(frozen=True)
class Screened:
    kept: tuple[WebLink, ...]
    #: Hidden links per site, in first-seen order.
    hidden: tuple[tuple[str, int], ...]

    @property
    def hidden_count(self) -> int:
        return sum(count for _, count in self.hidden)


def screen(links: Sequence[WebLink], rules: ActiveRules | None,
           live: ActiveRules | None = None) -> Screened:
    """Drop links to Never sites and, with «only these sites», links outside the list."""
    checks = [r for r in (rules, live) if r is not None]
    if not checks:
        return Screened(tuple(links), ())
    kept: list[WebLink] = []
    hidden: dict[str, int] = {}
    for link in links:
        host = host_of(link.url)
        if any(rule.web_off or rule.only_empty or (not host and rule.hard) or covered(host, rule.never)
               or (rule.time_window != "any" and (not rules or rule.time_window != rules.time_window))
               or (rule.only and not covered(host, rule.only)) for rule in checks):
            site = host.removeprefix("www.") or "?"
            hidden[site] = hidden.get(site, 0) + 1
            continue
        kept.append(link)
    return Screened(tuple(kept), tuple(hidden.items()))


@dataclass(frozen=True)
class EngineDomains:
    """Domain filters to send with a Claude Code WebSearch (it takes one kind per search)."""

    allowed: tuple[str, ...] = ()
    blocked: tuple[str, ...] = ()
    #: Nothing may be searched: every site the agent asked for is outside the rules.
    refused: bool = False


def engine_domains(rules: ActiveRules, asked_allowed: Sequence[str],
                   asked_blocked: Sequence[str]) -> EngineDomains:
    """``allowed_domains`` / ``blocked_domains`` for an engine that filters by domain.

    Claude Code refuses both lists in one search, so: «only these sites» → ``allowed`` (the agent's
    own narrowing kept where it is inside the list); an agent's own ``allowed`` → kept minus Never
    sites; otherwise ``blocked`` = Never + the agent's own. A Never site *inside* an allowed one can't
    be sent; SKAZ's own screening of the results still removes it from the card."""
    allowed = sites(asked_allowed, strict=False)
    blocked = sites(asked_blocked, strict=False)
    if rules.only_empty:
        return EngineDomains(refused=True)
    if rules.only:
        chosen = tuple(site for site in allowed if covered(site, rules.only)) if allowed else rules.only
        chosen = tuple(site for site in chosen if not covered(site, rules.never))
        return EngineDomains(allowed=chosen, refused=not chosen)
    if allowed:
        chosen = tuple(site for site in allowed if not covered(site, rules.never))
        return EngineDomains(allowed=chosen, refused=not chosen)
    return EngineDomains(blocked=sites((*rules.never, *blocked), strict=False))


#: The agent's instructions on the chat's rules (part of the web instruction text: a change reaches a
#: live session as a note, ``chats.live.context_note``).
def rules_instructions(rules: ActiveRules) -> str:
    if rules.only_empty:
        return ("<search_rules>Web access is blocked. The user enabled Only these sites with no "
                "sites selected. Use the library or explain what evidence is missing.</search_rules>")
    if rules.web_off:
        return "<search_rules>Web search is off for this chat. Do not search the web.</search_rules>"
    if not (rules.never or rules.only or rules.prefer or rules.time_window != "any"):
        return ""
    lines = ["Search rules the user set (SKAZ keeps them in code: links outside them are removed from "
             "search results before you see them; never try to get around them):"]
    if rules.time_window != "any":
        years = "year" if rules.time_window == "1y" else "5 years"
        lines.append(f"- Web search is limited to the last {years}. "
                     "Label undated links as date unknown. Do not claim they are recent.")
    if rules.never:
        lines.append("- Never search these sites: " + ", ".join(rules.never) + ".")
    if rules.only:
        lines.append("- Search only these sites: " + ", ".join(rules.only) + ". If nothing is found on "
                     "them, say so plainly — the user may search everywhere once from the search card.")
    if rules.prefer:
        lines.append("- Prefer these sites (a hint; you may still search elsewhere): "
                     + ", ".join(rules.prefer) + ".")
    return "\n".join(["<search_rules>", *lines, "</search_rules>"])


#: N7-5: questions about «what is current / modern approaches» — the agent's part (library dates and
#: scientific bases are not filtered here). Told in every chat, with or without web search (Q1 n78 M-9).
TIME_WINDOW_RULES = (
    "Questions about what is current (\"what now\", \"modern approaches\", \"latest\"): start the answer "
    "with one line \"Looking at YYYY–YYYY\" (by default the last three years up to now) — the user can "
    "change it with one click. Split the answer: first \"From YYYY–YYYY sources\" (only sources whose date "
    "you know is inside the window), then the rest, marked as older or undated. If little is recent, say "
    "so plainly. This reporting window is not a freshness guarantee. Apply it to current overviews, "
    "respect an explicit historical date and keep short answers concise."
)
#: N7-5, the web part: told only where SKAZ holds web searches.
TIME_WINDOW_WEB = (
    "For such a question, put the years into the web search query. Web links carry no date: call them "
    "\"date unknown\" and never present one as recent unless its title or the source itself states the date."
)


class SettingsStore(Protocol):
    def get(self, key: str, default: Any = None) -> Any: ...

    def set(self, key: str, value: Any) -> None: ...


def revoke_web_grants(connection: sqlite3.Connection, chat_id: str) -> bool:
    """Revocation covers both native prompts and SKAZ approvals. Granting either is independent."""
    native = connection.execute(
        "DELETE FROM bb_chat_tool_grants WHERE chat_id=? AND tool_key IN ('web_search','web_read')",
        (chat_id,),
    )
    product = connection.execute("DELETE FROM web_search_grants WHERE chat_id=?", (chat_id,))
    return native.rowcount + product.rowcount > 0


class _Inventory:
    """Shared only for the lifetime of one locked read of the chat list."""

    def __init__(self, connection: sqlite3.Connection) -> None:
        self.connection = connection

    @cached_property
    def pages(self) -> frozenset[str]:
        return frozenset(r[0] for r in self.connection.execute("SELECT id FROM pages"))

    @cached_property
    def materials(self) -> dict[str, str]:
        return dict(self.connection.execute("SELECT id, folder_id FROM materials"))

    @cached_property
    def all_materials(self) -> frozenset[str]:
        return frozenset(self.materials)

    @cached_property
    def folders(self) -> frozenset[str]:
        return frozenset(r[0] for r in self.connection.execute("SELECT id FROM folders"))


class SearchRulesStore:
    """Plain repository; callers run it off the event loop (``disk_call``)."""

    def __init__(self, db: KnowledgeDatabase, settings: SettingsStore) -> None:
        self.db = db
        self.settings = settings

    def global_rules(self) -> WebRules:
        return WebRules.from_json(self.settings.get(SETTINGS_KEY))

    def set_global(self, rules: WebRules) -> WebRules:
        self.settings.set(SETTINGS_KEY, rules.to_json())
        return self.global_rules()

    def beta(self) -> bool:
        return self.settings.get(BETA_KEY) is True

    def set_beta(self, enabled: bool) -> bool:
        self.settings.set(BETA_KEY, enabled)
        return self.beta()

    def defaults(self) -> ChatRules:
        return ChatRules.from_json(self.settings.get(FOCUS_KEY))

    def set_defaults(self, rules: ChatRules) -> None:
        self.settings.set(FOCUS_KEY, replace(rules, web=None, sources_since=None,
                                            everywhere_once=False).to_json())

    def chat(self, chat_id: str) -> ChatRules:
        with self.db.read() as connection:
            return self.batch(connection, [chat_id])[chat_id]

    def batch(self, connection: sqlite3.Connection, ids: Sequence[str]) -> dict[str, ChatRules]:
        inventory = _Inventory(connection)
        rows = connection.execute(
            "SELECT j.value, r.rules, g.chat_id IS NOT NULL FROM json_each(?) j "
            "LEFT JOIN chat_search_rules r ON r.chat_id=j.value "
            "LEFT JOIN web_search_grants g ON g.chat_id=j.value", (json.dumps(ids),))
        result = {}
        for key, raw, grant in rows:
            rules = ChatRules.from_json(json.loads(raw)) if raw else ChatRules()
            # Only a live chat grant can authorize web access.
            if rules.web_mode != "off":
                rules = replace(rules, web_mode="allow" if grant else "ask")
            result[key] = self._resolve_sources(inventory, rules)
        return result

    def for_preview(self, rules: ChatRules) -> ChatRules:
        """Home has no chat ID. Resolve its local sources exactly as a stored chat, without grants."""
        with self.db.read() as connection:
            return self._resolve_sources(_Inventory(connection), rules)

    @staticmethod
    def _resolve_sources(inventory: _Inventory, rules: ChatRules) -> ChatRules:
        if rules.mode == "agent":
            return replace(rules, eligible=frozenset(), folders=frozenset())
        selected = frozenset(rules.sources) if rules.sources_only else None
        eligible = selected
        folders: frozenset[str] | None = None
        if rules.mode == "wiki":
            eligible = inventory.pages if selected is None else selected & inventory.pages
            folders = frozenset()
        elif rules.mode == "materials" or selected:
            ids = inventory.all_materials if selected is None else frozenset(
                item for item, folder in inventory.materials.items()
                if item in selected or folder in selected)
            eligible = ids if rules.mode == "materials" or selected is None else ids | selected
            if selected:
                folders = inventory.folders & selected
        return replace(rules, eligible=eligible, folders=folders)

    def set_chat(self, chat_id: str, rules: ChatRules, *, update_grant: bool = False) -> ChatRules:
        before = self.chat(chat_id)
        rules = replace(rules, sources_since=before.sources_since
                        if before.library_sources == rules.library_sources else utc_now_ms())
        with self.db.write() as connection:
            if update_grant:
                if rules.web_mode == "allow":
                    connection.execute(
                        "INSERT OR IGNORE INTO web_search_grants(chat_id, granted_at) VALUES (?, ?)",
                        (chat_id, utc_now()))
                else:
                    revoke_web_grants(connection, chat_id)
            rules = replace(rules, web_mode="ask" if rules.web_mode == "allow" else rules.web_mode)
            if rules.is_default:
                connection.execute("DELETE FROM chat_search_rules WHERE chat_id = ?", (chat_id,))
            else:
                with contextlib.suppress(sqlite3.IntegrityError):  # the chat is gone: nothing to keep
                    connection.execute(
                        "INSERT INTO chat_search_rules(chat_id, rules, updated_at) VALUES (?, ?, ?) "
                        "ON CONFLICT(chat_id) DO UPDATE SET rules = excluded.rules, "
                        "updated_at = excluded.updated_at",
                        (chat_id, json.dumps(rules.to_json(), ensure_ascii=False), utc_now()))
        return self.chat(chat_id)

    def active(self, chat_id: str) -> ActiveRules:
        return active_rules(self.global_rules(), self.chat(chat_id), beta=self.beta())

    def take_active(self, chat_id: str) -> ActiveRules:
        """The rules for a search about to be asked; spends the chat's «Search everywhere once»."""
        rules = self.active(chat_id)
        if rules.everywhere_once:
            self.spend_once(chat_id)
        return rules

    def spend_once(self, chat_id: str) -> None:
        """Spend «Search everywhere once» in one write (Q1 n78 L-1: a panel Save meanwhile is kept)."""
        with self.db.write() as connection:
            row = connection.execute("SELECT rules FROM chat_search_rules WHERE chat_id = ?",
                                     (chat_id,)).fetchone()
            if row is None:
                return
            rules = ChatRules.from_json(json.loads(row[0]))
            if not rules.everywhere_once:
                return
            rules = replace(rules, everywhere_once=False)
            if rules.is_default:
                connection.execute("DELETE FROM chat_search_rules WHERE chat_id = ?", (chat_id,))
            else:
                connection.execute("UPDATE chat_search_rules SET rules = ?, updated_at = ? WHERE chat_id = ?",
                                   (json.dumps(rules.to_json(), ensure_ascii=False), utc_now(), chat_id))
