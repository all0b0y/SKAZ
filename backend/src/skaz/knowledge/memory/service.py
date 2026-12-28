"""The memory in the background: read chats that have paused, and once a day tidy what was kept.

The dossiers of Explore are tidied here too, with the same model and the same pauses, one piece of work at a
time. They hold what papers say and not what the user said, so they do not depend on the switch in Me."""
from __future__ import annotations

import asyncio
import contextlib
import logging
import sqlite3
import uuid
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any, TypeVar

from pydantic import BaseModel

from ...native_io import disk_call
from ..agents.background_registry import BackgroundLookup
from ..agents.engine import AgentTurn, Failed, TurnMessage, background_effort, collect
from ..errors import KnowledgeError
from ..explore import nights
from ..explore.night_store import NightStore
from ..ingest.model import AnswerInvalid, parse_answer
from ..logsafe import error_note
from ..service import KnowledgeService
from ..study.agent import StudyAgent, study_agent
from . import dreaming, reading
from .recall import memory_block, turns_before
from .store import UNDO_DAYS, Fact, current_facts, drop_erased, forget, forget_all, undo_night
from .switch import SETTING, maintain_memory, memory_access, memory_enabled

log = logging.getLogger(__name__)

#: Settings → Defaults → Memory model. Nothing chosen: as in chats.
AGENT_KEY = "memory.agent"
#: How often SKAZ looks whether there is something to do. A look is one query.
TICK_S = 300.0
QUIET = timedelta(minutes=10)
NIGHT_AFTER = timedelta(hours=20)
#: After a failed call: the agent may be signed out or out of quota. Each further failure doubles it.
PAUSE = timedelta(hours=1)
LONGEST_PAUSE = timedelta(hours=8)
#: The same messages are not sent again and again: after so many unusable answers only what the user asked
#: is kept, and a night changes nothing.
ATTEMPTS = 3
TIMEOUT_S = 300.0

#: In place of the number of a message, which is never negative.
_NIGHT = -1

M = TypeVar("M", bound=BaseModel)
T = TypeVar("T")


class MemoryUnavailable(KnowledgeError):
    status_code = 409


class _Withdrawn(Exception):
    """The inputs or the user's permission changed before the agent was ready."""


def _batch_inputs(connection: sqlite3.Connection, batch: list[reading.Exchange],
                  library: str) -> list[sqlite3.Row]:
    """Revalidate the supplied exchanges, including edits and reused rowids. Never persisted."""
    if not batch:
        return []
    return connection.execute(
        "SELECT e.id,e.chat_id,e.request_id,e.asked_at,e.question,e.answer,t.title "
        "FROM chat_exchanges e JOIN chat_threads t ON t.id=e.chat_id "
        "WHERE NOT EXISTS (SELECT 1 FROM memory_read r WHERE r.exchange_id=e.id) "
        "AND NOT EXISTS (SELECT 1 FROM bb_chat_bindings b WHERE b.chat_id=e.chat_id AND b.library_id<>?) "
        f"AND e.id IN ({','.join('?' for _ in batch)}) ORDER BY e.id",
        (library, *(one.id for one in batch)),
    ).fetchall()


class ChatMemory:
    def __init__(self, kb: KnowledgeService, engines: Callable[[], BackgroundLookup], *,
                 clock: Callable[[], datetime] = lambda: datetime.now(UTC),
                 agent: Callable[[], StudyAgent] | None = None) -> None:
        self.kb = kb
        self._engines = engines
        self._clock = clock
        self._agent = agent or (lambda: study_agent(kb.settings, AGENT_KEY))
        self._task: asyncio.Task[None] | None = None
        self._busy = asyncio.Lock()
        self._pause_until: datetime | None = None
        self._failures = 0  # in a row, whatever the reason
        #: What could not be used, and how often: the first message of a batch, ``_NIGHT``, or a topic.
        self._unusable: tuple[int | str, int] = (0, 0)
        self._dossiers = NightStore(kb.db)
        self._tidied = ""
        self._state = 0  # changes when the user erases or switches the memory
        self.problem: str | None = None

    # -- what the chat needs -----------------------------------------------------------------------

    def enabled(self) -> bool:
        return memory_enabled(self.kb)

    def library(self) -> str | None:
        return self.kb.view().library_id

    def today(self) -> str:
        return f"{self._clock().astimezone():%Y-%m-%d}"

    def block(self, chat_id: str, question: str, known: str = "", *, cases: bool = True,
              include: Callable[[str], bool] | None = None) -> str:
        """For one question; empty when the memory is off or has nothing. Never stops a question.
        ``cases``: also what other conversations were about."""
        library = self.library()
        if library is None:
            return ""
        try:
            with memory_access(self.kb) as access:
                hidden = access.hidden_personal(chat_id)
                with self.kb.db.read() as connection:
                    if not access.enabled(connection):
                        return ""
                    version = access.version(connection)
                    whole = include is not None or not turns_before(connection, chat_id)
                    block = memory_block(connection, library, self.today(), question, whole=whole,
                                         chat_id=chat_id, known=known, with_cases=cases, include=include,
                                         excluded=hidden)
            # Selection may outlive the user's consent. Recheck after releasing SQLite.
            return block if block and library == self.library() and version == self._read_version() else ""
        except sqlite3.Error as error:
            log.warning("Memory was not read: %s", type(error).__name__)
            return ""

    def waiting(self) -> int:
        """Chats that are not read yet, for the settings page."""
        library = self.library()
        if library is None:
            return 0
        with self.kb.db.read() as connection:
            return reading.waiting(connection, library)

    # -- the user's hand ---------------------------------------------------------------------------

    @property
    def next_try_at(self) -> str | None:
        until = self._pause_until
        return self._stamp(until) if until and until > self._clock() else None

    def retry(self) -> None:
        """The user changed something that may have been the reason to wait."""
        self._pause_until, self._failures, self.problem = None, 0, None
        self._unusable = (0, 0)

    def switch(self, enabled: bool) -> None:
        self._state += 1
        self.retry()
        self.kb.settings.set(SETTING, enabled)

    def forget(self, fact_id: int) -> bool:
        self._state += 1  # an answer on its way was written from what is forgotten now
        with memory_access(self.kb, protect=True, required=True), self.kb.db.write() as connection:
            return forget(connection, fact_id)

    def forget_all(self) -> None:
        self._state += 1
        with memory_access(self.kb, protect=True, required=True), self.kb.db.write() as connection:
            forget_all(connection)

    def undo(self, night_id: int) -> bool:
        with memory_access(self.kb, protect=True, required=True), self.kb.db.write() as connection:
            return undo_night(connection, night_id, self._stamp(self._clock()))

    # -- background --------------------------------------------------------------------------------

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._loop(), name="kb-chat-memory")

    async def aclose(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    async def _loop(self) -> None:
        while True:
            await asyncio.sleep(TICK_S)
            try:
                await self.tick()
            except Exception as error:  # the next look may succeed; a chat never depends on this
                log.warning("Memory: %s", error_note(error))

    @staticmethod
    def _stamp(when: datetime) -> str:
        return when.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")

    async def tick(self) -> str | None:
        """One piece of work at most. Returns what was done."""
        # Retention runs even without a library, a model, or permission to learn.
        await disk_call(maintain_memory, self.kb)
        now = self._clock()
        library = await disk_call(self.library)
        if library is None or (self._pause_until is not None and now < self._pause_until):
            return None
        async with self._busy:
            self._pause_until = None
            try:
                enabled = await disk_call(self.enabled)
                if await disk_call(self._talking, now):
                    return None
                if enabled and await self.read_next(library, now):
                    return "read"
                if enabled and await disk_call(self._night_due, now):
                    await self.dream(library, now)
                    return "night"
                if await self.tidy_dossier(now):
                    return "dossier"
                if enabled:
                    await disk_call(self._tidy, now)
            except Exception as error:
                self.problem = ("The model did not answer in time." if isinstance(error, TimeoutError)
                                else str(error) if isinstance(error, (KnowledgeError, AnswerInvalid))
                                else "What was read could not be saved.")
                self._pause_until = now + min(LONGEST_PAUSE, PAUSE * 2 ** min(self._failures, 6))
                self._failures += 1
                log.warning("Memory waits: %s", error_note(error))
                return None
        return None

    def _tidy(self, now: datetime) -> None:
        """An erased fact goes after its month, also when there is no night to go through."""
        today = f"{now:%Y-%m-%d}"
        if self._tidied != today:
            with self.kb.db.write() as connection:
                drop_erased(connection, self._stamp(now - timedelta(days=UNDO_DAYS)))
            self._tidied = today

    async def _use(self, work: int | str, answer: Callable[[], Awaitable[M]], write: Callable[[M], T],
                   nothing: M) -> T | None:
        """Ask and carry out. What gave no usable answer ``ATTEMPTS`` times is closed with ``nothing``."""
        key, attempts = self._unusable
        if key == work and attempts >= ATTEMPTS:
            result = await disk_call(write, nothing)
        else:
            try:
                result = await disk_call(write, await answer())
            except _Withdrawn:
                self._unusable = (0, 0)
                return None
            except (KnowledgeError, TimeoutError):
                raise  # the agent, not this work
            except Exception:
                self._unusable = (work, attempts + 1 if key == work else 1)
                raise
        self.problem, self._failures, self._unusable = None, 0, (0, 0)
        return result

    def _unread(self, library: str, now: datetime,
                ) -> tuple[list[reading.Exchange], int, str, list[sqlite3.Row]]:
        with memory_access(self.kb, protect=True) as access, self.kb.db.transaction() as connection:
            if not access.enabled(connection):
                return [], 0, "", []
            batch = reading.unread(connection, library, self._stamp(now - QUIET),
                                   now_ms=int(now.timestamp() * 1000))
            meaningful = {item.chat_id for item in batch
                          if not reading.social_exchange(item.question, item.answer)}
            small = [item for item in batch if item.chat_id not in meaningful]
            # Check the whole unread conversation, including anything beyond the batch boundary.
            for chat_id in {item.chat_id for item in small}:
                rows = connection.execute(
                    "SELECT question,answer FROM chat_exchanges e "
                    "LEFT JOIN memory_read r ON e.id=r.exchange_id "
                    "WHERE chat_id=? AND r.exchange_id IS NULL", (chat_id,))
                if any(not reading.social_exchange(row[0], row[1]) for row in rows):
                    meaningful.add(chat_id)
            reading.mark_read(connection, [item for item in small if item.chat_id not in meaningful])
            work = [item for item in batch if item.chat_id in meaningful]
            return work, len(batch), access.version(connection), _batch_inputs(connection, work, library)

    def _read_version(self) -> str | None:
        with memory_access(self.kb, protect=True) as access, self.kb.db.read() as connection:
            return access.version(connection) if access.enabled(connection) else None

    async def read_next(self, library: str, now: datetime) -> int:
        """Read one batch of paused chats. Returns how many messages it had."""
        state = self._state
        batch, count, version, inputs = await disk_call(self._unread, library, now)
        if not batch:
            return count
        today = f"{now.astimezone():%Y-%m-%d}"

        def current(connection: sqlite3.Connection, stamp: str) -> bool:
            return (state == self._state and stamp == version and len(inputs) == len(batch)
                    and inputs == _batch_inputs(connection, batch, library))

        def write(given: reading.Reading) -> None:
            with memory_access(self.kb, protect=True) as access, self.kb.db.transaction() as connection:
                # Deleted, erased or switched off while the model was reading: nothing comes back.
                if current(connection, access.version(connection)):
                    reading.apply(connection, batch, given, library=library, today=today)
                    dreaming.note_reading(connection)

        def ready() -> bool:
            with memory_access(self.kb, protect=True) as access, self.kb.db.read() as connection:
                return current(connection, access.version(connection))

        def known() -> list[Fact]:
            with self.kb.db.read() as connection:
                return current_facts(connection, library, today)[:reading.KNOWN]

        async def read() -> reading.Reading:
            prompt = reading.prompt(batch, await disk_call(known), now.astimezone().date())
            return await self._ask(reading.INSTRUCTIONS, prompt, reading.SCHEMA, reading.Reading, ready)

        await self._use(batch[0].id, read, write, reading.Reading(episodes=[], facts=[]))
        return count

    def _talking(self, now: datetime) -> bool:
        with self.kb.db.read() as connection:
            return connection.execute(
                "SELECT 1 FROM chat_exchanges WHERE datetime(asked_at) > datetime(?) LIMIT 1",
                (self._stamp(now - QUIET),)).fetchone() is not None

    def _night_due(self, now: datetime) -> bool:
        with self.kb.db.read() as connection:
            last = connection.execute("SELECT max(at) FROM memory_nights").fetchone()[0]
            return ((last is None or last < self._stamp(now - NIGHT_AFTER))
                    and dreaming.anything_new(connection))

    async def dream(self, library: str, now: datetime) -> int | None:
        """One night. Returns its number, or ``None`` when there was nothing to go through."""
        today = f"{now.astimezone():%Y-%m-%d}"

        state = self._state
        version = await disk_call(self._read_version)
        if version is None:
            return None

        def collected() -> Any:
            with self.kb.db.read() as connection:
                return dreaming.material(connection, library, today)

        facts, past = await disk_call(collected)
        if not facts and not past:
            return None

        def ready() -> bool:
            return state == self._state and version == self._read_version()

        def write(given: dreaming.Dream) -> int | None:
            with memory_access(self.kb, protect=True) as access, self.kb.db.transaction() as connection:
                if state != self._state or version != access.version(connection):
                    return None
                fresh, still = dreaming.material(connection, library, today)
                return dreaming.apply(connection, fresh, still, given, now=now)

        return await self._use(_NIGHT, lambda: self._ask(
            dreaming.INSTRUCTIONS, dreaming.prompt(facts, past, today), dreaming.SCHEMA, dreaming.Dream,
            ready),
            write, dreaming.Dream(same=[], replaced=[], erase=[], habits=[]))

    async def tidy_dossier(self, now: datetime) -> bool:
        """One night of one topic of Explore, when a dossier has got a new line."""
        night = await disk_call(self._dossiers.due, now)
        if night is None:
            return False
        await self._use(night.topic_id, lambda: self._ask(
            nights.INSTRUCTIONS, night.prompt(), nights.SCHEMA, nights.Tidying),
            lambda given: self._dossiers.write(night, given, now), nights.Tidying(same=[], answered=[]))
        return True

    async def _ask(self, instructions: str, prompt: str, schema: Mapping[str, Any], model: type[M],
                   ready: Callable[[], bool] | None = None) -> M:
        agent = await disk_call(self._agent)
        engine = await self._engines().require_known(agent.engine)
        turn = AgentTurn(run_id=f"memory-{uuid.uuid4().hex[:12]}", messages=(TurnMessage("user", prompt),),
                         instructions=instructions, tools=None, model=agent.model,
                         effort=background_effort(agent.engine, agent.effort), response_schema=schema)
        # Selecting the account or provisioning the engine may have awaited user input.
        if ready is not None and not await disk_call(ready):
            raise _Withdrawn()
        try:
            async with asyncio.timeout(TIMEOUT_S):
                result = await collect(engine.run(turn))
        except (TimeoutError, asyncio.CancelledError):
            await engine.interrupt(turn.run_id)
            raise
        if isinstance(result.terminal, Failed):
            raise MemoryUnavailable(result.terminal.message)
        return parse_answer(result.text, model)
