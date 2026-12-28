"""While an answer installs a skill or connects an app, SKAZ's data is closed to it.

The barrier is here, in code. The ``setup`` skill only explains it to the agent. The mode covers one answer:
it starts with a message that asks for a setup, or with the first call of a setup tool in any other answer.
"""
from __future__ import annotations

import threading
from collections.abc import Callable, Sequence
from functools import partial
from typing import Any, TypeVar

from pydantic import Field

from ...native_io import disk_call
from ..api.schemas_chats import KbMessageInput, KbSend
from ..chats.files import is_chat_file
from ..errors import NameRejected
from ..extensions.intent import setup_request
from ..extensions.setup_links import SetupTurn, link_key
from ..extensions.setup_reader import SetupReader
from ..permissions.ask_tool import ASK_TOOL
from ..permissions.store import RunRef
from ..permissions.web_read import WEB_READ_TOOL, WebReadArgs
from ..permissions.web_tool import WEB_TOOL
from ..service import KnowledgeService
from ..skills import SKILL_READER
from .bb_files import READ_FILE, file_store
from .bb_plan import PLAN

T = TypeVar("T", bound=KbSend)
INSTALL, CONNECT, CONNECTIONS = "skaz_skill_install", "skaz_mcp_propose", "skaz_mcp_list"
_STARTS = frozenset({INSTALL, CONNECT})
OPEN_TOOLS = _STARTS | {WEB_TOOL, WEB_READ_TOOL, ASK_TOOL, PLAN.name, SKILL_READER, CONNECTIONS, READ_FILE}
_FILE_CHARS = 200_000
CLOSED = ("SETUP_MODE: this answer installs or connects something, so the user's library, wiki, Study, "
          "scientific search, memory, earlier chats, Me and connected apps are closed until the user's next "
          "message. Do not try another tool for it. Finish the setup, then ask the user to send that request "
          "as a new message.")
OTHER_FILE = "SETUP_MODE: only a file attached to the current message can be read in this answer."
_GUIDE = 'Read the skill "setup" with skaz_skill_read first, then do the work. '
_NOTE = (
    "SETUP MODE is on for this answer: the message asks to install a skill or to connect an app. "
    "{guide}SKAZ gave you nothing from the user's "
    "library, memory or Me, and those tools refuse until the next message. Write to the user in the "
    "language of their own words in this message.")
_LEFT_OUT = (" {count} library item(s) or passages the user added to this message were left out for the same "
             "reason. Say so if the request needs them.")


class SetupReadArgs(WebReadArgs):
    find: str | None = Field(default=None, min_length=1, max_length=160,
                             description="During setup, search the text and links on this page.")
    follow: int | None = Field(default=None, ge=1, le=24, strict=True,
                               description="During setup, open a displayed link by number.")


def is_setup(given: KbMessageInput | KbSend) -> bool:
    return setup_request(given.text, has_file=any(is_chat_file(item) for item in given.attachments))


def without_library(given: T, *, guide_read: bool = False) -> tuple[T, str]:
    """The message as a setup answer gets it: the words and the files of this message, plus what to know."""
    files = [item for item in given.attachments if is_chat_file(item)]
    left_out = (len(given.attachments) - len(files) + len(given.mentions) + len(given.quotes)
                + (given.selection is not None))
    kept = given.model_copy(update={"attachments": files, "mentions": [], "quotes": [], "selection": None})
    notice = _NOTE.format(guide="" if guide_read else _GUIDE)
    return kept, notice + (_LEFT_OUT.format(count=left_out) if left_out else "")


class SetupMode:
    """The state of the current setup answer of each running chat."""

    def __init__(self, kb: KnowledgeService, *,
                 question: Callable[[str], tuple[RunRef, KbMessageInput] | None],
                 earlier: Callable[[RunRef], Sequence[str]]) -> None:
        self.kb = kb
        self._question = question
        self._ordinary: dict[str, str] = {}
        self._earlier = earlier
        self._lock = threading.Lock()
        self._turns: dict[str, SetupTurn] = {}
        #: Set by the runtime once the connections exist.
        self.reader: SetupReader | None = None
        #: A search result of this chat is an address SKAZ itself recorded.
        self.found_by_search: Callable[[str, str], bool] = lambda _chat, _url: False

    def forget(self, run_id: str) -> None:
        with self._lock:
            self._turns.pop(run_id, None)
            self._ordinary.pop(run_id, None)

    def turn(self, run_id: str, *, start: bool = False) -> tuple[RunRef, SetupTurn] | None:
        """The setup answer this run is in. ``start`` turns the mode on in an answer that began without it."""
        question = self._question(run_id)
        if question is None:
            return None
        ref, given = question
        with self._lock:
            known = self._turns.get(run_id)
            if known is not None and known.message_id == ref.message_id:
                return ref, known
            if not start and (self._ordinary.get(run_id) == ref.message_id or not is_setup(given)):
                self._ordinary[run_id] = ref.message_id
                return None
        fresh = SetupTurn(ref.message_id)
        if self.reader:
            fresh.blocked = partial(self.reader.blocked, ref.chat_id)
        for text in (given.text, *self._earlier(ref)):
            fresh.learn(text)
        store = file_store(self.kb)
        for item in given.attachments:
            if is_chat_file(item) and (file := store.get(item)) is not None:
                fresh.learn(store.text(file)[:_FILE_CHARS])
        with self._lock:
            # Another call of the same answer can have been faster. Its pages and links must not be lost.
            known = self._turns.get(run_id)
            if known is None or known.message_id != ref.message_id:
                self._turns[run_id] = known = fresh
        return ref, known

    def install_turn(self, ref: RunRef) -> SetupTurn:
        active = self.turn(ref.run_id, start=True)
        if not active or active[0] != ref:
            raise NameRejected("This chat turn has ended.")
        return active[1]

    def on(self, run_id: str) -> bool:
        return self.turn(run_id) is not None

    def refusal(self, run_id: str, name: str, args: Any) -> str | None:
        """Called before every tool call of a chat."""
        active = self.turn(run_id, start=name in _STARTS)
        if active is None:
            return None
        if name not in OPEN_TOOLS:
            return CLOSED
        if name == READ_FILE:
            current = self._question(run_id)
            if not current or current[0] != active[0] or args.file_id not in current[1].attachments:
                return OTHER_FILE
        return None

    def allows(self, ref: RunRef, url: str) -> bool:
        """Whether something may be installed or connected from this address."""
        active = self.turn(ref.run_id, start=True)
        return active is not None and (active[1].allows(url) or self._searched(ref.chat_id, url))

    def _searched(self, chat_id: str, url: str) -> bool:
        return self.found_by_search(chat_id, url)

    def names(self, ref: RunRef, package: str) -> bool:
        active = self.turn(ref.run_id, start=True)
        return active is not None and active[1].names(package)

    async def read(self, run_id: str, args: Any) -> dict[str, Any] | None:
        """The page for ``skaz_web_read``. ``None`` outside a setup answer: the usual reader works there."""
        active = await disk_call(self.turn, run_id)
        if active is None:
            return None
        if self.reader is None:
            raise NameRejected("Pages cannot be opened right now.")
        ref, turn = active
        url = str(args.url)
        if (number := getattr(args, "follow", None)) is not None:
            menu = turn.menus.get(link_key(url), {})
            if number not in menu:
                raise NameRejected("Pass a displayed link number or the link itself as url.")
            url = menu[number]
        if not turn.allows(url) and await disk_call(self._searched, ref.chat_id, url):
            turn.learn("", (url,))
        return await self.reader.read(ref.chat_id, turn, url, offset=args.offset,
                                      find=getattr(args, "find", None))
