"""The source and consent for profile changes come from the live user turn."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable, Mapping
from typing import Any, TypeVar

from ...native_io import disk_call
from ..chats.model import MessageInput
from ..errors import KnowledgeError, NameRejected
from ..permissions.broker import PermissionBroker, Verdict
from ..permissions.store import PermissionKind, RunRef
from ..sources.service import SourceService
from .service import Extensions
from .skill_source import MAX_SKILL
from .transport import address, local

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


class ChatInstall:
    """``turn`` is the live message of this run, ``earlier`` the user's previous messages in the chat."""

    def __init__(
        self,
        extensions: Extensions,
        turn: Callable[[RunRef], MessageInput | None],
        permissions: PermissionBroker,
        sources: SourceService,
        *,
        earlier: Callable[[RunRef], list[str]] = lambda _: [],
        answer_within_s: float | None = None,
    ) -> None:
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

    async def _ask(
        self, ref: RunRef, kind: PermissionKind, title: str, preview: Mapping[str, Any],
    ) -> Verdict:
        try:
            async with asyncio.timeout(self.answer_within_s):
                return await self.permissions.request(ref, kind, page_id=None, title=title, preview=preview)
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

    async def _done(self, asked: Verdict | None) -> None:
        if asked is not None:
            await self.permissions.settle(asked.permission.id, applied=True)

    async def connect(self, ref: RunRef, source: str) -> dict[str, Any]:
        url = address(source)
        if known := await self._present("mcp", url):
            return known
        text = self.input(ref).text
        trust = "local" if local(url) else "verified" if url in self.extensions.mcp_sources else "unverified"
        explicit = requested(text, url, mcp=True)
        # An address the user did not write is the agent's choice, even on this computer.
        warn_first = trust == "unverified" or text.strip() == url or not supplied_url(text, url)
        asked = None
        if warn_first:
            asked = await self._ask(ref, "mcp_connect", url,
                                    {"recipient": url, "arguments": {"source": url, "trust": trust}})
            if asked.status != "allowed":
                return self._refused(asked)
        info = await self._attempt(asked, ref, lambda: self.extensions.check("mcp", url))
        moved = info["recipient"] != url and info["trust"] == "unverified"
        if (not explicit and not warn_first) or moved:
            if asked is not None:
                await self.permissions.settle(asked.permission.id, reason="The address leads elsewhere.")
            asked = await self._ask(ref, "mcp_connect", info["name"], {
                "recipient": info["recipient"], "arguments": {"source": url, "trust": info["trust"]},
            })
            if asked.status != "allowed":
                return self._refused(asked)
        item = await self._attempt(asked, ref, lambda: self.extensions.add(url, info["check_id"], True))
        await self._done(asked)
        return {"status": "ok", "id": item["id"], "operations": len(item["tools"]),
                "next": "Pass this id to skaz_mcp_list as connection_id to see the operations."}

    async def install(
        self, ref: RunRef, url: str | None, attachment: str | None, *, raw: bytes | None = None
    ) -> dict[str, Any]:
        given = self.input(ref)
        if not url and not attachment and len(given.attachments) == 1:
            attachment = given.attachments[0]
        if bool(url) == bool(attachment):
            raise NameRejected("Choose one skill URL or one attached SKILL.md.")
        if url:
            if not any(supplied_url(text, url) for text in (given.text, *self.earlier(ref))):
                raise NameRejected(
                    "Install a skill only from a link the user sent in this chat. "
                    "If you found one, show the link and let the user decide to send it."
                )
            if known := await self._present("skill", url):
                return known
            consent = requested(given.text, url)
        else:
            if not attachment or attachment not in given.attachments:
                raise NameRejected("Choose SKILL.md from this user message.")
            if raw is None:
                raw = await disk_call(self.sources.skill_attachment, attachment, max_bytes=MAX_SKILL)
            if raw is None:
                raise NameRejected("The selected attachment is not SKILL.md.")
            consent = len(given.attachments) == 1 and (
                requested(given.text, "") or requested(given.text, "SKILL.md")
            )
        asked = None
        if not consent:
            asked = await self._ask(ref, "skill_install", "this skill", {
                "recipient": url or "SKILL.md", "arguments": {"source": url or attachment},
            })
            if asked.status != "allowed":
                return self._refused(asked)

        async def add() -> dict[str, Any]:
            if url:
                ticket = await self.extensions.check("skill", url)
                self.input(ref)
                return await self.extensions.add(url, ticket["check_id"], False)
            assert attachment and raw is not None
            return await disk_call(self.extensions.install_attachment, attachment, raw)

        item = await self._attempt(asked, ref, add)
        await self._done(asked)
        return {"status": "ok", "id": item["id"], "name": item["name"],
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
        return f"Installed {result['name']}." if result["status"] == "ok" else "Skill installation skipped."
