"""The source and consent for profile changes come from the live user turn."""

from __future__ import annotations

import asyncio
import re
import sqlite3
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, TypeVar

from ...native_io import disk_call, drain_on_cancel
from ..chats.model import MessageInput
from ..errors import KnowledgeError, NameRejected, storage_failure
from ..permissions.broker import PermissionBroker, Verdict
from ..permissions.store import PermissionKind, RunRef
from ..sources.service import SourceService
from .consent import has_secret, secret_name, shown_source
from .service import Check, Extensions, SkillChoice
from .setup_links import SetupTurn
from .skill_source import MAX_SKILL
from .stdio import allowed_variable, command_line, package_of
from .transport import connection_address, local

T = TypeVar("T")

# Full commands only. Quoted, negated, or unrelated requests never count as consent.
_SKILL = r"(?:install(?: this| the)?(?: skill)?|установи(?:ть)?(?: этот)?(?: скилл?)?)"
_MCP = r"(?:connect(?: this| the)?(?: mcp)?(?: server)?|подключи(?:ть)?(?: этот)?(?: mcp)?(?: сервер)?)"


def requested(text: str, source: str, *, mcp: bool = False) -> bool:
    command = re.compile(_MCP if mcp else _SKILL, re.IGNORECASE)
    if not source:
        return command.fullmatch(text.strip()) is not None
    match = re.fullmatch(r"(.+?)(?:\s*:\s*|\s+)" + re.escape(source), text.strip())
    return match is not None and command.fullmatch(match[1]) is not None


def supplied_url(text: str, url: str) -> bool:
    links = re.findall(r'https?://[^\s<>"\x27]+', text)
    return any(candidate == url or candidate.rstrip(").,;!?]") == url for candidate in links)


_FIELD = re.compile(r"\{([A-Za-z0-9_-]{1,80})\}")
_HEADER = re.compile(r"[A-Za-z][A-Za-z0-9-]{0,79}")
#: Set by the HTTP client or by the protocol itself.
_OWN_HEADERS = frozenset({"host", "accept", "content-type", "content-length", "connection",
                          "transfer-encoding", "cookie", "mcp-session-id", "mcp-protocol-version"})
MAX_KEYS = 8
MAX_CHOICE = 60
NOT_GIVEN = ("This address was not given. Use a link the user sent in this chat, one printed on a page you "
             "opened in this answer or a search result, copied exactly. Open that page with skaz_web_read "
             "first, or ask the user for the link.")


@dataclass(frozen=True)
class Keys:
    """Settings a server needs. ``{name}`` stands for what only the user knows and types on the card."""

    kind: str
    values: Mapping[str, str]
    fields: tuple[str, ...] = field(default=())

    @classmethod
    def of(cls, env: Mapping[str, str], headers: Mapping[str, str], *, package: bool) -> Keys:
        if env and not package:
            raise NameRejected("env belongs to a command. For a server address use headers.")
        if headers and package:
            raise NameRejected("headers belong to a server address. For a command use env.")
        given = env or headers
        if len(given) > MAX_KEYS:
            raise NameRejected("Too many settings for one connection.")
        values: dict[str, str] = {}
        for name, value in given.items():
            if not (allowed_variable(name) if package else
                    _HEADER.fullmatch(name) and name.lower() not in _OWN_HEADERS):
                raise NameRejected("SKAZ does not let a connection change this header or variable.")
            if len(value) > 1000 or not value.isprintable():
                raise NameRejected("The setting value is not valid.")
            typed_here = value and not _FIELD.search(value) and secret_name(name)
            if typed_here or has_secret(_FIELD.sub("", value)):
                raise NameRejected("Never pass a key yourself. Leave the value empty: the user types it on "
                                   "SKAZ's card.")
            values[name] = value or "{" + name + "}"
        fields = tuple(dict.fromkeys(found for value in values.values() for found in _FIELD.findall(value)))
        if len(fields) > MAX_KEYS:
            raise NameRejected("Too many fields for one connection.")
        return cls("env" if package else "headers", values, fields)

    def filled(self, typed: Mapping[str, str]) -> dict[str, dict[str, str]]:
        if not self.values:
            return {}
        missing = [name for name in self.fields if not typed.get(name, "").strip()]
        if missing:
            raise NameRejected("The user left this empty on the card: " + ", ".join(missing) + ".")
        return {self.kind: {name: _FIELD.sub(lambda match: typed[match[1]].strip(), value)
                            for name, value in self.values.items()}}


class ChatInstall:
    """``turn`` is the live message of this run, ``earlier`` the user's previous messages in the chat.

    ``given`` and ``named`` say whether an address or a package was really read somewhere in this chat.
    Without them (older chats) only the user's own links count.
    """

    def __init__(
        self,
        extensions: Extensions,
        turn: Callable[[RunRef], MessageInput | None],
        permissions: PermissionBroker,
        sources: SourceService,
        *,
        earlier: Callable[[RunRef], list[str]] = lambda _: [],
        given: Callable[[RunRef, str], bool] | None = None,
        named: Callable[[RunRef, str], bool] | None = None,
        answer_within_s: float | None = None,
        setup_turn: Callable[[RunRef], SetupTurn] | None = None,
    ) -> None:
        self.setup_turn = setup_turn
        self.given = given or self._users_own
        self.named = named or (lambda _ref, _package: False)
        self.extensions = extensions
        self.turn = turn
        self.permissions = permissions
        self.sources = sources
        self.earlier = earlier
        self.answer_within_s = answer_within_s

    def input(self, ref: RunRef) -> MessageInput:
        given = self.turn(ref)
        if given is None:
            raise NameRejected("This chat turn has ended.")
        return given

    def _users_own(self, ref: RunRef, url: str) -> bool:
        return any(supplied_url(text, url) for text in (self.input(ref).text, *self.earlier(ref)))

    async def _ask(
        self, ref: RunRef, kind: PermissionKind, title: str, preview: Mapping[str, Any],
    ) -> Verdict:
        try:
            async with asyncio.timeout(self.answer_within_s) as deadline:
                return await self.permissions.request(ref, kind, page_id=None, title=title, preview=preview,
                                                      deadline=deadline)
        except TimeoutError:
            raise NameRejected("The user has not decided yet. Nothing was added. End the turn; "
                               "they can ask for it again.") from None

    @staticmethod
    def _refused(decision: Verdict) -> dict[str, Any]:
        return {"status": decision.status, "reason": decision.reason}

    async def _present(self, kind: str, url: str) -> dict[str, Any] | None:
        """A source that is already in SKAZ needs no second decision."""
        found = await disk_call(self.extensions.find, kind, url)
        if found is None:
            return None
        ident, active = found
        known: dict[str, Any] = {"status": "already_added", "id": ident, "active": active}
        if not active:
            known["note"] = "It is turned off. The user can turn it on in Settings > Tools."
        return known

    async def _attempt(self, asked: Verdict | None, ref: RunRef, work: Callable[[], Awaitable[T]]) -> T:
        """One step after the decision. A failure is recorded with it, so the chat does not claim success."""
        try:
            self.input(ref)
            return await work()
        except KnowledgeError as error:
            if asked is not None:
                await self.permissions.settle(asked.permission.id, reason=error.message)
            raise
        except (OSError, sqlite3.Error) as error:
            reason = storage_failure(error)
            if asked is not None:
                await self.permissions.settle(asked.permission.id, reason=reason)
            raise NameRejected(reason) from error

    async def _save(self, asked: Verdict | None, ref: RunRef, checked: Check) -> dict[str, Any]:
        item = await self._attempt(asked, ref, lambda: disk_call(self.extensions.save, checked))
        if asked is not None:
            await self.permissions.settle(asked.permission.id, applied=True)
        return item

    async def connect(self, ref: RunRef, source: str, *, env: Mapping[str, str] | None = None,
                      headers: Mapping[str, str] | None = None) -> dict[str, Any]:
        """``source``: a server address or an ``npx``/``uvx`` command."""
        package = source.startswith(("npx ", "uvx "))
        url = command_line(source) if package else connection_address(source)
        keys = Keys.of(env or {}, headers or {}, package=package)
        if known := await self._present("mcp", url):
            return known
        text = self.input(ref).text
        if package and not await disk_call(self.named, ref, package_of(url)):
            raise NameRejected("This package was not named in the user's messages or on a page opened in "
                               "this answer. Open the page that describes it with skaz_web_read first.")
        # Nothing leaves this computer on the way to a local server. Its card is enough.
        turn = None
        if not package and not local(url):
            if not await disk_call(self.given, ref, url):
                raise NameRejected(NOT_GIVEN)
            if self.setup_turn:
                turn = await disk_call(self.setup_turn, ref)
                await turn.check_site(url)
        trust = ("unverified" if package else "local" if local(url)
                 else "verified" if url in self.extensions.mcp_sources else "unverified")
        explicit = not package and requested(text, url, mcp=True)
        # An address the user did not write is the agent's choice, even on this computer.
        warn_first = (package or bool(keys.values) or trust == "unverified" or text.strip() == url
                      or not supplied_url(text, url))
        asked = None
        typed: dict[str, str] = {}
        if warn_first:
            asked = await self._ask(ref, "mcp_connect", shown_source(url), {
                "recipient": url, "arguments": {"source": shown_source(url), "trust": trust},
                "package": package, "settings": dict(keys.values), "fields": list(keys.fields)})
            typed = self.extensions.typed.pop(asked.permission.id, {})
            if asked.status != "allowed":
                return self._refused(asked)
        checked = await self._attempt(
            asked, ref,
            lambda: self.extensions.check_server(url, keys.filled(typed), fields=typed, turn=turn))
        info = checked.details
        moved = info["recipient"] != url and info["trust"] == "unverified"
        if (not explicit and not warn_first) or moved:
            if asked is not None:
                await self.permissions.settle(asked.permission.id, reason="The address leads elsewhere.")
            asked = await self._ask(ref, "mcp_connect", info["name"], {
                "recipient": info["recipient"], "arguments": {"source": url, "trust": info["trust"]},
            })
            if asked.status != "allowed":
                return self._refused(asked)
        item = await drain_on_cancel(self._save(asked, ref, checked))
        return {"status": "ok", "id": item["id"], "name": item["name"], "operations": len(item["tools"]),
                "next": "Pass this id to skaz_mcp_list as connection_id to see the operations. They can be "
                        "called from the user's next message."}

    async def _attached(self, ref: RunRef, attachment: str | None, raw: bytes | None) -> Check:
        if not attachment or attachment not in self.input(ref).attachments:
            raise NameRejected("Choose SKILL.md from this user message.")
        if raw is None:
            raw = await disk_call(self.sources.skill_attachment, attachment, max_bytes=MAX_SKILL)
        if raw is None:
            raise NameRejected("The selected attachment is not SKILL.md.")
        return await disk_call(self.extensions.attached_skill, attachment, raw)

    async def install(
        self, ref: RunRef, url: str | None, attachment: str | None, *, raw: bytes | None = None
    ) -> dict[str, Any]:
        """Read the whole skill first, so that the card can say what it is. Saving needs the decision."""
        given = self.input(ref)
        if not url and not attachment and len(given.attachments) == 1:
            attachment = given.attachments[0]
        if bool(url) == bool(attachment):
            raise NameRejected("Choose one skill URL or one attached SKILL.md.")
        if url:
            if not await disk_call(self.given, ref, url):
                raise NameRejected(NOT_GIVEN)
            if known := await self._present("skill", url):
                return known
            turn = await disk_call(self.setup_turn, ref) if self.setup_turn else None
            found = await self.extensions.find_skill(url, turn=turn)
            if isinstance(found, SkillChoice):
                return {"status": "choose", "skills": found.skills[:MAX_CHOICE], "count": len(found.skills),
                        "next": "Call skaz_skill_install with the url of the one the user wants."}
            if known := await self._present("skill", found.source or found.url):
                return known
            command = requested(given.text, url)
        else:
            found = await self._attached(ref, attachment, raw)
            if known := await self._present("skill", found.url):
                return known
            command = len(given.attachments) == 1 and (
                requested(given.text, "") or requested(given.text, "SKILL.md")
            )
        about = found.details
        asked = None
        if not command or about.get("warning"):
            asked = await self._ask(ref, "skill_install", about["name"], {
                "recipient": found.source or url or "SKILL.md", "arguments": {"source": url or attachment},
                "name": about["name"], "description": about["description"], "files": sorted(found.files),
                "left_out": about.get("left_out") or 0, "warning": about.get("warning"),
            })
            if asked.status != "allowed":
                return self._refused(asked)
        item = await drain_on_cancel(self._save(asked, ref, found))
        return {"status": "ok", "id": item["id"], "name": item["name"], "files": item["files"][:MAX_CHOICE],
                **({"left_out": about["left_out"]} if about.get("left_out") else {}),
                **({"warning": about["warning"]} if about.get("warning") else {}),
                "next": "Read it with skaz_skill_read before applying it."}

    async def shared(self, ref: RunRef, given: MessageInput) -> tuple[str, tuple[str, ...]] | None:
        """Handle shared setup sources while preserving other attachments for the agent."""
        if given.mentions or given.quotes or given.selection:
            return None
        text = given.text.strip()
        replies: list[str] = []
        remaining: list[str] = []
        if given.attachments and text.casefold().rstrip(".!") in {
            "",
            "вот",
            "вот скилл",
            "держи",
            "skill.md",
            "here",
            "here is the skill",
        }:
            for attachment in given.attachments:
                try:
                    raw = await disk_call(self.sources.skill_attachment, attachment, max_bytes=MAX_SKILL)
                    if raw is None:
                        remaining.append(attachment)
                        continue
                    result = await self.install(ref, None, attachment, raw=raw)
                    replies.append(self._skill_reply(result))
                except KnowledgeError as error:
                    replies.append(error.message)
        elif not given.attachments:
            try:
                if re.fullmatch(r"https://[^\s]+/SKILL\.md(?:\?[^\s]*)?", text, re.I):
                    replies.append(self._skill_reply(await self.install(ref, text, None)))
                elif re.fullmatch(r"https?://[^\s]+/mcp/?(?:\?[^\s]*)?", text, re.I):
                    result = await self.connect(ref, text)
                    replies.append({"ok": "MCP connected.", "already_added": "Already connected."}.get(
                        result["status"], "Connection skipped."))
            except KnowledgeError as error:
                replies.append(error.message)
        return ("\n".join(replies), tuple(remaining)) if replies else None

    @staticmethod
    def _skill_reply(result: dict[str, Any]) -> str:
        if result["status"] == "already_added":
            return "This skill is already installed."
        if result["status"] == "choose":
            names = ", ".join(item["name"] for item in result["skills"][:20])
            return f"This repository has several skills: {names}. Send the link to one of them."
        return f"Installed {result['name']}." if result["status"] == "ok" else "Skill installation skipped."
