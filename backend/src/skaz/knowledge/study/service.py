"""Decks and tests in chats, FSRS reviews and saving to Study (0.3.1 S1–S12, W2, A-2…A-4; Q5–Q9, Q14).

The agent makes a deck or a test with one tool call (A-3); SKAZ checks every right answer against its
source (S3), shows the block in the chat at once and lets the agent go on talking (S5). The block's
last row asks "Save to Study" (S6, decided whenever the user wants — Q5); until then the cards live in
the block and their grades wait to enter FSRS. Saved decks are shown again by the agent or from the
deck page in a mode (S8, S12). Everything here runs in worker threads (``disk_call``) except the open
answer check, which waits for an agent.
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import hashlib
import logging
from collections import Counter, OrderedDict
from collections.abc import AsyncIterator, Callable, Coroutine, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Concatenate, Literal, ParamSpec, TypeVar
from weakref import WeakValueDictionary

from ...native_io import disk_call
from ..chats.resolve import MaterialReader
from ..chats.store import WIKI_STUDY_CHAT_ID, ChatRepository
from ..chats.text import plain_text
from ..errors import KnowledgeError, NameRejected, NotFound
from ..ids import new_id
from ..ids import utc_now as _now
from ..ingest.drafts import file_name
from ..ingest.pages import spaced
from ..ingest.protocols import IdentityTextLayer, TextLayer
from ..keyed_locks import KeyedThreadLocks
from ..library.layout import STUDY_DIR, STUDY_SUBDIRS
from ..library.names import fitting_name, numbered_name, validate_name
from ..markdown.page import Cite, PageDocument, PageMeta, parse_page
from ..markdown.text import name_key
from ..permissions.store import RunRef
from ..service import KnowledgeService
from ..store.records import PageRecord
from ..wiki.pages_io import page_path
from ..wiki.service import WikiService
from .activity import CaptureStudyActivity
from .bb_choice import confirmed
from .checks import (
    CardIn,
    CheckedCard,
    CheckedQuestion,
    Dropped,
    QuestionIn,
    Refused,
    allows_agent_knowledge,
    check_all,
    check_card,
    check_question,
    clean_study_title,
    short_matches,
)
from .deck_agent import generate, generate_test, plan_test
from .format import (
    Card,
    DraftCard,
    DraftQuestion,
    Question,
    StudyBasis,
    deck_parts,
    read_cards,
    read_questions,
    test_parts,
)
from .generate import (
    DeckKind,
    DeckRequest,
    GeneratedQuestion,
    InvalidDeck,
    Preview,
    PreviewMismatch,
    Selection,
    StalePreview,
    StudyMake,
    deck_title,
    missed_cards,
    selection,
)
from .items import StudyItems
from .overview import Deck, overview
from .passes import Pass, PassAction, read_pass
from .passes import apply as apply_pass
from .plan import ApprovedPlan, TestPlan, planned
from .review import (
    NO_AGENT_IDEAS,
    NO_IDEAS,
    NOT_IN_ANSWER,
    Judge,
    built_ideas,
    check_call,
    cite_json,
    in_answer,
    is_mistake,
    note_text,
    read_review,
    recheck_call,
    scored,
    sources_of,
)
from .scheduling import (
    DEFAULT_NEW_PER_DAY,
    MODES,
    RATING,
    CardState,
    Grade,
    Mode,
    NewBudget,
    Pick,
    group_of,
    now_utc,
    pick,
    preview,
    review,
)
from .shelf import StudyShelf
from .store import Attempt, BlockKind, Place, Review, Side, StudyBlock, StudyStore

log = logging.getLogger(__name__)

NEW_PER_DAY_KEY = "study.new_per_day"
EXAM_DATE_KEY = "study.exam_date"
Mark = Literal["hard", "known", "hide", "unhide", "unhard", "unclear", "clear"]
#: P3-b: the «Unclear» mark and its removal — on the item, never FSRS.
UNCLEAR_MARKS = ("unclear", "clear")
NOT_FOUND = "This deck or test is no longer in the chat."
EARLIER_ATTEMPT = "This answer belongs to an earlier attempt of the test."
RULER_CHANGED = "The key ideas of this question were just set by another check. Ask the agent again."
NOT_A_DECK = "This page is not a deck."
NOTHING_LEFT = "Every card was dropped: none had an answer with a checked quote from a source."


class StudyError(KnowledgeError):
    status_code = 409


def page_file_name(title: str, kind: BlockKind) -> str:
    """The page's file name for a deck/test title (U3): characters a file can't hold become spaces and
    a long title is cut to fit, as concept pages do; the agent's title is never refused for its name."""
    return fitting_name(file_name(title)) or ("Deck" if kind == "deck" else "Test")


@dataclass(frozen=True)
class Made:
    block: StudyBlock
    dropped: tuple[Dropped, ...]


def _cite_json(cite: Cite) -> dict[str, Any]:
    return {"material_id": cite.material_id, "seg": cite.seg, "quote": cite.quote}


def _cite_of(data: Mapping[str, Any]) -> Cite:
    return Cite(str(data["material_id"]), int(data["seg"]), data.get("quote"))


def _item_basis(item: Mapping[str, Any]) -> StudyBasis:
    if item.get("basis") in ("source", "agent"):
        return "agent" if item["basis"] == "agent" else "source"
    return "source" if item.get("cites") else "agent"


def _order(seed: str, items: Sequence[str]) -> list[str]:
    """A shuffle that stays the same for the same block and question (options don't jump around)."""
    return sorted(items, key=lambda item: hashlib.sha256(f"{seed}:{item}".encode()).hexdigest())


def _total(attempt: Attempt, answers: Mapping[str, Any]) -> float | None:
    """A finished attempt's score after a change of its answers; unfinished ones are summed at «finish»."""
    if attempt.finished_at is None:
        return attempt.correct
    items = answers.get("items") or {}
    return sum(float((items.get(i) or {}).get("score") or 0.0) for i in answers.get("order") or [])


_P = ParamSpec("_P")
_R = TypeVar("_R")
_Key = TypeVar("_Key", bound="str | None")


def _one_at_a_time(
    method: Callable[Concatenate[StudyService, _Key, _P], _R],
) -> Callable[Concatenate[StudyService, _Key, _P], _R]:
    """Changes to one block run one at a time (C-04).

    Each route call runs in its own worker thread and reads, changes and writes the block's whole
    ``state``. Two grades at once kept only the last one; two Saves both wrote a page ("Deck (2)");
    a grade during a Save stayed in the block and never entered FSRS. Holding the block makes the
    second call read what the first one wrote: a second Save is refused as already saved, and a
    grade after a Save goes straight to the saved cards. ``block_id`` ``None`` (the deck page) holds
    nothing: those changes go to the saved cards only.
    """

    @functools.wraps(method)
    def held(self: StudyService, block_id: _Key, /, *args: _P.args, **kwargs: _P.kwargs) -> _R:
        if block_id is None:
            return method(self, block_id, *args, **kwargs)
        with self._block_locks.hold(block_id):
            return method(self, block_id, *args, **kwargs)

    return held


class StudyService:
    def __init__(
        self,
        kb: KnowledgeService,
        wiki: WikiService | None,
        *,
        language: Callable[[], str],
        text_layer: Callable[[], TextLayer] | None = None,
        clock: Callable[[], datetime] = now_utc,
        local_day: Callable[[datetime], str] | None = None,
    ) -> None:
        self.kb = kb
        self.capture_activity: CaptureStudyActivity | None = None
        self.wiki = wiki
        self.store = StudyStore(kb.db)
        #: P3: key ideas and «Unclear» marks, kept on the item across attempts.
        self.items = StudyItems(kb.db)
        self._language = language
        self._text_layer = text_layer or (lambda: IdentityTextLayer())
        self._clock = clock
        self._local_day = local_day or (lambda moment: moment.astimezone().date().isoformat())
        #: A block changed (the chat shows it as a part update). Set up by the chat service.
        self.listeners: list[Callable[[StudyBlock], None]] = []
        #: Judges open answers with the chat's agent (wired by the app; ``None`` in tests without one).
        self.judge: Judge | None = None
        #: A BB chat's turn lives in BB, not in this library's messages: the user's own words of the
        #: message a BB run answers (wired by the app; ``None`` for any other run).
        self.bb_requests: Callable[[RunRef], str | None] | None = None
        self._judging: set[tuple[str, ...]] = set()
        self._tasks: set[asyncio.Task[None]] = set()
        #: The app's event loop: blocks change in worker threads, listeners run on the loop.
        self._loop: asyncio.AbstractEventLoop | None = None
        #: One change at a time per block (C-04); see ``_one_at_a_time``.
        self._block_locks = KeyedThreadLocks()
        # The two deck endpoints share the same request shape. Identical concurrent
        # requests must see one checked answer, even across windows or a rename.
        self._deck_locks: WeakValueDictionary[DeckRequest, asyncio.Lock] = WeakValueDictionary()
        self._deck_previews: OrderedDict[DeckRequest, Preview] = OrderedDict()
        self._expired_previews: OrderedDict[DeckRequest, None] = OrderedDict()
        #: N4-8: when decks and tests were last opened; archive rules.
        self.shelf = StudyShelf(self, lambda: self._clock())
        if wiki is not None:  # the app's own service (the API's read-only one has no wiki)
            kb.after_scan.append(self._sweep_shelf)
            wiki.page_deleted.append(self.store.forget_page_history)

    def _sweep_shelf(self) -> None:
        try:
            self.shelf.sweep()
        except Exception as error:  # the scan itself succeeded; the shelf sweeps again when it is read
            log.warning("Study shelf sweep failed: %s", type(error).__name__)

    # -- helpers ------------------------------------------------------------------------------------

    def remember_loop(self) -> None:
        """Called on the event loop by the tools and routes before they hand work to a thread."""
        with contextlib.suppress(RuntimeError):
            self._loop = asyncio.get_running_loop()

    def _notify(self, block: StudyBlock) -> None:
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            loop = self._loop
            if loop is not None and loop.is_running():
                loop.call_soon_threadsafe(self._deliver, block)
                return
        self._deliver(block)

    def _deliver(self, block: StudyBlock) -> None:
        for listener in list(self.listeners):
            try:
                listener(block)
            except Exception as error:  # a listener must never break a grade
                log.error("Study listener failed for %s: %s", block.id, type(error).__name__)

    def _reader(self) -> MaterialReader:
        return MaterialReader(self.kb, self._text_layer())

    def get(self, block_id: str) -> StudyBlock:
        block = self.store.block(block_id)
        if block is None:
            raise NotFound(NOT_FOUND)
        return block

    def new_per_day(self) -> int:
        value = self.kb.settings.get(NEW_PER_DAY_KEY)
        return int(value) if isinstance(value, int) and 0 <= value <= 9999 else DEFAULT_NEW_PER_DAY

    def set_new_per_day(self, value: int) -> int:
        if not 0 <= value <= 9999:
            raise StudyError("New cards per day is a number from 0 to 9999.")
        self.kb.settings.set(NEW_PER_DAY_KEY, value)
        return value

    def exam_date(self) -> date | None:
        value = self.kb.settings.get(EXAM_DATE_KEY)
        return date.fromisoformat(value) if isinstance(value, str) else None

    def set_exam_date(self, value: date | None) -> None:
        self.kb.settings.set(EXAM_DATE_KEY, value.isoformat() if value else None)

    def _majority_folder(self, cites: Sequence[Cite]) -> str | None:
        folders: Counter[str] = Counter()
        for cite in cites:
            record = self.kb.material_repo.get(cite.material_id)
            if record is not None:
                folders[record.folder_id] += 1
        return folders.most_common(1)[0][0] if folders else None

    def _page_folder(self, page_id: str) -> str:
        """The deck's folder for the new-card limit (Q14): the first folder of its materials."""
        record = self.kb.page_repo.get(page_id) if page_id else None
        return record.folders[0] if record is not None and record.folders else ""

    def _document(self, page_id: str) -> PageDocument:
        _library, path = page_path(self.kb, page_id)
        return parse_page(path.read_bytes().decode("utf-8"))

    # -- the agent makes a deck or a test (S3, S5, A-3) --------------------------------------------

    def turn_user_request(self, ref: RunRef) -> str | None:
        """The user's own request text for the current chat turn ``ref`` answers, or ``None`` when ``ref``
        has no corresponding live user request in this turn (never inferred from assistant text or earlier
        turns)."""
        if not ref.run_id or not ref.chat_id or not ref.message_id or ref.chat_id == WIKI_STUDY_CHAT_ID:
            return None
        if self.bb_requests is not None and (bb := self.bb_requests(ref)) is not None:
            return bb.strip() or None
        messages = ChatRepository(self.kb.db).messages(ref.chat_id)
        if not messages:
            return None
        by_id = {m.id: m for m in messages}
        answer = by_id.get(ref.message_id)
        if answer is None or answer.role != "assistant" or answer.state != "streaming" or not answer.reply_to:
            return None
        question = by_id.get(answer.reply_to)
        if question is None or question.role != "user" or question.seq >= answer.seq:
            return None
        texts = [question.input.text if question.input is not None else plain_text(question.parts)]
        # Resume can put the active answer before newer history. Only this run's absorbed messages count.
        for message_id in ref.clarification_message_ids:
            clarification = by_id.get(message_id)
            if clarification is not None and clarification.role == "user":
                texts.append(
                    clarification.input.text if clarification.input is not None
                    else plain_text(clarification.parts)
                )
        combined = "\n".join(t.strip() for t in texts if t and t.strip())
        return combined or None

    def allows_agent_knowledge(self, ref: RunRef) -> bool:
        """Whether the actual user's request in the current chat turn explicitly asks for agent-knowledge
        study items without negating that permission."""
        return allows_agent_knowledge(self.turn_user_request(ref))

    def _agent_allowed(self, ref: RunRef, allow_agent: bool | None, kind: BlockKind) -> bool:
        if allow_agent is False:
            return False
        if kind == "test" and self.bb_requests is not None and self.bb_requests(ref) is not None:
            # The BB path must consume a single-use approval. No text, including a short
            # confirmation in a follow-up turn, can replace the click.
            return False
        return self.allows_agent_knowledge(ref) or (
            self.bb_requests is not None and confirmed(self.kb.db, ref, kind)
        )

    def make_deck(
        self,
        ref: RunRef,
        title: str,
        cards: Sequence[CardIn | Dropped],
        *,
        allow_agent: bool | None = None,
        bb_consent: bool = False,
        call_key: str | None = None,
    ) -> Made:
        clean = clean_study_title(title)
        reader = self._reader()
        permitted = bb_consent or self._agent_allowed(ref, allow_agent, "deck")
        kept, dropped = check_all(cards, lambda card: check_card(reader, card, allow_agent=permitted))
        if not kept:
            raise StudyError(NOTHING_LEFT + " " + "; ".join(f"card {d.index}: {d.reason}" for d in dropped))
        checked: list[CheckedCard] = kept
        items = [
            {
                "id": new_id("c"),
                "question": c.question,
                "answer": c.answer,
                "basis": c.basis,
                "cites": [_cite_json(cite) for cite in c.cites],
                "links": list(c.links),
                "explanation": c.explanation,
            }
            for c in checked
        ]
        cites = [cite for c in checked for cite in c.cites]
        block = self._new_block(
            ref,
            "deck",
            clean,
            {"cards": items, "order": [i["id"] for i in items],
             "dropped": [{"card": d.index, "reason": d.reason} for d in dropped]},
            call_key=call_key,
            consent=bb_consent and any(c.basis == "agent" for c in checked),
            folder=self._majority_folder(cites),
            mode="new",
            save="pending",
        )
        log.info("Study deck %s shown in chat (%d cards, %d dropped)", block.id, len(items), len(dropped))
        return Made(block, tuple(dropped))

    def make_test(
        self,
        ref: RunRef,
        title: str,
        questions: Sequence[QuestionIn | Dropped],
        *,
        allow_agent: bool | None = None,
        bb_consent: bool = False,
        call_key: str | None = None,
        plan: ApprovedPlan | None = None,
    ) -> Made:
        clean = clean_study_title(title)
        reader = self._reader()
        permitted = bb_consent or self._agent_allowed(ref, allow_agent, "test")
        kept, dropped = check_all(questions, lambda q: check_question(reader, q, allow_agent=permitted))
        if not kept:
            raise StudyError(
                NOTHING_LEFT.replace("card", "question")
                + " "
                + "; ".join(f"question {d.index}: {d.reason}" for d in dropped)
            )
        checked: list[CheckedQuestion] = kept
        items: list[dict[str, Any]] = []
        ideas: dict[str, list[dict[str, Any]]] = {}
        for q in checked:
            item_id = new_id("c")
            if q.ideas:  # P3-a: the key ideas are made with the test and kept on the question
                ideas[item_id] = [
                    {"id": f"k{n}", "text": text, "cites": [cite_json(cite) for cite in cites]}
                    for n, (text, cites) in enumerate(q.ideas, start=1)
                ]
            options: list[dict[str, Any]] = [
                {"id": f"r{n}", "text": text, "origin": q.basis, "right": True}
                for n, text in enumerate(q.answers)
            ]
            options += [
                {"id": f"w{n}", "text": text, "origin": "agent", "right": False}
                for n, text in enumerate(q.wrong)
            ]
            by_id = {str(option["id"]): option for option in options}
            ordered = (
                [by_id[key] for key in _order(item_id, list(by_id))] if q.type in ("choice", "multi") else []
            )
            items.append(
                {
                    "id": item_id,
                    "type": q.type,
                    "question": q.question,
                    "basis": q.basis,
                    "answers": list(q.answers),
                    "wrong": list(q.wrong),
                    "accept": list(q.accept),
                    "options": ordered,
                    "cites": [_cite_json(cite) for cite in q.cites],
                    "links": list(q.links),
                    "explanation": q.explanation,
                }
            )
        cites = [cite for q in checked for cite in q.cites]
        block = self._new_block(
            ref,
            "test",
            clean,
            {"questions": items, "order": [i["id"] for i in items],
             "dropped": [{"question": d.index, "reason": d.reason} for d in dropped]},
            call_key=call_key,
            plan=plan,
            consent=bb_consent and any(q.basis == "agent" for q in checked),
            folder=self._majority_folder(cites),
            mode="all",
            save="pending",
        )
        for item_id, listed in ideas.items():
            self.items.put_ideas(item_id, listed, now=_now(), block_id=block.id, page_id=None)
        self._start_attempt(block, [i["id"] for i in items])
        log.info("Study test %s shown in chat (%d questions, %d dropped)", block.id, len(items), len(dropped))
        return Made(self.get(block.id), tuple(dropped))

    def show_saved(
        self,
        ref: RunRef,
        page_ids: Sequence[str] | None,
        mode: Mode,
        card_ids: Sequence[str] | None = None,
        title: str | None = None,
        *,
        notify: bool = True,
        decks_only: bool = False,
        limit: int | None = None,
    ) -> StudyBlock:
        """Saved decks (or one test) shown again in the chat in a mode (S12): the same block.

        ``notify=False``: the caller puts the block's message in the chat itself (the deck page's "Study").
        """
        if page_ids is None:
            pages = self._active_decks()
            if not pages:
                raise NotFound("There are no decks to review.")
        else:
            requested = list(dict.fromkeys(page_ids))
            pages = self.kb.page_repo.get_many(requested)
            if len(pages) != len(requested) or not pages:
                raise NotFound(
                    "Page not found. Use skaz_study_past_questions or the deck's id from the context."
                )
        kinds = {page.kind for page in pages}
        if decks_only and kinds != {"deck"}:
            raise NotFound(NOT_A_DECK)
        if kinds == {"test"} and len(pages) == 1:
            page = pages[0]
            self.shelf.opened(page.id)
            questions = read_questions(self._document(page.id))
            order = [q.id for q in questions]
            block = self._new_block(
                ref,
                "test",
                page.title,
                {"order": order, "source_pages": [page.id]},
                folder=self._page_folder(page.id),
                mode="all",
                save="saved",
                page_id=page.id,
                origin="show",
                notify=notify,
            )
            self._start_attempt(block, order, notify=notify)
            return self.get(block.id)
        if kinds != {"deck"}:
            raise StudyError("Show decks together, or one test on its own.")
        if mode not in MODES:
            raise StudyError(f"Unknown mode. Use one of: {', '.join(MODES)}.")
        decks = self._decks(pages, card_ids)
        picked = self._pick(decks, mode, self._clock())
        selected = picked.card_ids[:limit]
        opened = [page.id for page in pages]
        if decks_only:
            active = set(selected)
            opened = [deck.page_id for deck in decks if any(s.card_id in active for s in deck.states)]
        self.shelf.opened_many(opened)
        label = title or (pages[0].title if len(pages) == 1 else f"{len(pages)} decks")
        payload: dict[str, Any] = {"order": selected, "source_pages": opened, "held_back": picked.held_back}
        if limit is not None:
            payload["review_limit"] = limit
        return self._new_block(
            ref,
            "deck",
            label,
            payload,
            folder=None,
            mode=mode,
            save="saved",
            page_id=pages[0].id if len(pages) == 1 else None,
            origin="show",
            notify=notify,
        )

    def _active_decks(self) -> list[PageRecord]:
        archived = self.shelf.stored_archived_ids()
        return [page for page in self.kb.page_repo.list_all(kind="deck") if page.id not in archived]

    def _decks(self, pages: Sequence[PageRecord], card_ids: Sequence[str] | None = None) -> list[Deck]:
        allowed = set(card_ids) if card_ids is not None else None
        by_page = {}
        sources = {}
        for page in pages:
            cards = read_cards(self._document(page.id))
            by_page[page.id] = [c.id for c in cards if allowed is None or c.id in allowed]
            sources[page.id] = tuple(dict.fromkeys(cite.material_id for c in cards for cite in c.cites))
        states = self.store.cards([key for keys in by_page.values() for key in keys])
        return [
            Deck(page.id, page.folders[0] if page.folders else "",
                 [states.get(key) or CardState(key, page.id) for key in by_page[page.id]], sources[page.id])
            for page in pages
        ]

    def _pick(self, decks: Sequence[Deck], mode: Mode, moment: datetime) -> Pick:
        pairs = [(state, deck.folder) for deck in decks for state in deck.states]
        budget = NewBudget(self.new_per_day(), dict(self.store.new_today(self._local_day(moment))))
        return pick(pairs, mode, budget, moment)

    def overview(self) -> dict[str, Any]:
        decks = self._decks(self._active_decks())
        moment = self._clock()
        today = date.fromisoformat(self._local_day(moment))
        order = self._pick(decks, "due", moment)
        history = self.store.review_days(today - timedelta(days=83), today)
        titles = self.kb.material_repo.titles(list({key for deck in decks for key in deck.sources}))
        return overview(decks, order, today, self._local_day, history, titles)

    def _new_block(
        self,
        ref: RunRef,
        kind: BlockKind,
        title: str,
        payload: dict[str, Any],
        *,
        folder: str | None,
        mode: str,
        save: Literal["pending", "saved"],
        page_id: str | None = None,
        origin: Literal["agent", "show"] = "agent",
        notify: bool = True,
        call_key: str | None = None,
        consent: bool = False,
        plan: ApprovedPlan | None = None,
    ) -> StudyBlock:
        now = _now()
        if call_key:
            payload["call_key"] = call_key
        if plan:
            payload["planned"] = plan.count
        block = StudyBlock(
            id=new_id("st"),
            chat_id=ref.chat_id,
            message_id=ref.message_id,
            kind=kind,
            title=title,
            engine=ref.engine,
            origin=origin,
            payload=payload,
            page_id=page_id,
            mode=mode,
            folder_id=folder,
            save_status=save,
            save_reason=None,
            place="chat",
            position=0,
            side="question",
            state={},
            created_at=now,
            updated_at=now,
        )
        if consent or plan:
            from .bb_consent import consume

            # Both decisions are spent with the first durable block, never on rejected input.
            with self.kb.db.transaction() as connection:
                if consent and not consume(self.kb.db, ref, deck=kind == "deck"):
                    raise StudyError("This approval has expired or was already used.")
                if plan and (planned(self.kb.db, ref) != plan or not connection.execute(
                    "UPDATE agent_questions SET detail=json_set(detail, '$.used', 1) "
                    "WHERE id=? AND chat_id=? AND COALESCE(json_extract(detail, '$.used'), 0)=0",
                    (plan.id, ref.chat_id),
                ).rowcount):
                    raise StudyError("This plan was already used.")
                self.store.add_block(block)
        else:
            self.store.add_block(block)
        if notify:
            self._notify(block)
        return block

    # -- reading what a block shows -------------------------------------------------------------------

    def cards(self, block: StudyBlock) -> list[tuple[Card, str | None]]:
        """``(card, page id)`` in the block's order; a card deleted from its page meanwhile is left out."""
        if block.origin == "agent" and block.page_id is None:
            return [
                (
                    Card(
                        item["id"],
                        item["question"],
                        item["answer"],
                        tuple(_cite_of(c) for c in item.get("cites", [])),
                        item.get("explanation"),
                        basis=_item_basis(item),
                    ),
                    None,
                )
                for item in block.payload.get("cards", [])
            ]
        pages = list(block.payload.get("source_pages") or ([block.page_id] if block.page_id else []))
        found: dict[str, tuple[Card, str]] = {}
        for page_id in pages:
            try:
                for card in read_cards(self._document(page_id)):
                    found[card.id] = (card, page_id)
            except (NotFound, OSError, ValueError, UnicodeDecodeError):
                continue
        order = list(block.payload.get("order", found))
        return [found[card_id] for card_id in order if card_id in found]

    def questions(self, block: StudyBlock) -> list[Question]:
        if block.page_id is None:
            return [
                Question(
                    item["id"],
                    item["type"],
                    item["question"],
                    tuple(item["answers"]),
                    tuple(_cite_of(c) for c in item.get("cites", [])),
                    tuple(item.get("wrong", [])),
                    tuple(item.get("accept", [])),
                    item.get("explanation"),
                    basis=_item_basis(item),
                )
                for item in block.payload.get("questions", [])
            ]
        try:
            return read_questions(self._document(block.page_id))
        except (NotFound, OSError, ValueError, UnicodeDecodeError):
            return []

    def options(self, block: StudyBlock, question: Question) -> list[dict[str, Any]]:
        if question.type not in ("choice", "multi"):
            return []
        stored = next(
            (
                item.get("options")
                for item in block.payload.get("questions", [])
                if item.get("id") == question.id
            ),
            None,
        )
        if stored:
            return [
                {
                    **dict(option),
                    "origin": "agent"
                    if question.basis == "agent" or option.get("origin") == "agent"
                    else "source",
                    "right": bool(option["right"])
                    if "right" in option
                    else (str(option.get("id", "")).startswith("r") or option.get("origin") == "source"),
                }
                for option in stored
            ]
        options: list[dict[str, Any]] = [
            {"id": f"r{n}", "text": text, "origin": question.basis, "right": True}
            for n, text in enumerate(question.answers)
        ]
        options += [
            {"id": f"w{n}", "text": text, "origin": "agent", "right": False}
            for n, text in enumerate(question.wrong)
        ]
        by_id = {str(option["id"]): option for option in options}
        return [by_id[key] for key in _order(question.id, list(by_id))]

    def states(self, block: StudyBlock, pages: Mapping[str, str | None]) -> dict[str, CardState]:
        """FSRS state per card: saved cards from the database, unsaved ones from the block."""
        if block.page_id is None and block.origin == "agent":
            pending = block.state.get("pending") or {}
            return {
                card_id: CardState(
                    card_id,
                    "",
                    pending.get(card_id, {}).get("fsrs"),
                    int(pending.get(card_id, {}).get("lapses", 0)),
                    int(pending.get(card_id, {}).get("reps", 0)),
                    bool(pending.get(card_id, {}).get("suspended", False)),
                    bool(pending.get(card_id, {}).get("marked_hard", False)),
                )
                for card_id in pages
            }
        stored = self.store.cards(list(pages))
        return {
            card_id: stored.get(card_id) or CardState(card_id, page_id or "")
            for card_id, page_id in pages.items()
        }

    def card_view(self, block: StudyBlock) -> list[dict[str, Any]]:
        cards = self.cards(block)
        states = self.states(block, {card.id: page for card, page in cards})
        mode: Mode = block.mode if block.mode in MODES else "due"
        moment = self._clock()
        grades = block.state.get("grades") or {}
        marked = self.unclear_of([card.id for card, _page in cards])
        out = []
        for card, page_id in cards:
            state = states[card.id]
            out.append(
                {
                    "id": card.id,
                    "page_id": page_id,
                    "question": card.question,
                    "answer": card.answer,
                    "basis": card.basis,
                    "cites": card.cites,
                    "explanation": card.explanation,
                    "group": group_of(state),
                    "state": state.state,
                    "suspended": state.suspended,
                    "marked_hard": state.marked_hard,
                    "intervals": preview(state, mode=mode, at=moment),
                    "graded": grades.get(card.id),
                    "due": state.due.isoformat(timespec="seconds") if state.due else None,
                    "unclear": card.id in marked,
                }
            )
        return out

    def groups(self, rows: Sequence[Mapping[str, Any]]) -> dict[str, int]:
        counts = Counter(str(row["group"]) for row in rows)
        return {name: counts.get(name, 0) for name in ("new", "learning", "known", "hard")}

    # -- moving around and grading ------------------------------------------------------------------------

    @_one_at_a_time
    def move(
        self,
        block_id: str,
        *,
        place: Place | None = None,
        position: int | None = None,
        side: Side | None = None,
    ) -> StudyBlock:
        block = self.get(block_id)
        fields: dict[str, Any] = {"updated_at": _now()}
        if place is not None and place != block.place:
            fields["place"] = place
            if place != "chat":
                # A-4: one study block beside the chat or in a window; the one there goes back to the chat.
                for other in self.store.away_anywhere(block.id):
                    moved = self.store.update_block(other.id, place="chat", updated_at=_now())
                    if moved is not None:
                        self._notify(moved)
        total = len(self.cards(block)) if block.kind == "deck" else len(self._test_order(block))
        if position is not None:
            fields["position"] = max(0, min(position, total))
            fields["side"] = "question"
        if side is not None:
            fields["side"] = side
        updated = self.store.update_block(block.id, **fields)
        assert updated is not None
        self._notify(updated)
        return updated

    @_one_at_a_time
    def grade(self, block_id: str, card_id: str, grade: Grade) -> StudyBlock:
        block = self.get(block_id)
        if block.kind != "deck":
            raise StudyError("Only cards are graded.")
        if grade not in RATING:
            raise StudyError("Grade with again, hard, good or easy.")
        pages = {card.id: page for card, page in self.cards(block)}
        ids = list(pages)
        if card_id not in pages:
            raise NotFound("This card is not in the block.")
        new_state = self._record(block, card_id, pages[card_id], grade)
        # Manual ratings finish the card in this pass, including after a skip or a restart.
        # A rating of Again schedules the next review. A swipe still means revisit this pass.
        current = read_pass(block.state, ids, block.position)
        if card_id in current.queue:
            current.queue.remove(card_id)
            current.thrown = [item for item in current.thrown if item != card_id]
            if grade == "again":
                current.reviewed_again.append(card_id)
                if card_id not in current.again:
                    current.again.append(card_id)
            else:
                current.known.append(card_id)
        new_state["pass"] = current.to_json()
        position = ids.index(current.queue[0]) if current.queue else len(ids)
        updated = self.store.update_block(
            block.id, state=new_state, position=position, side="question", updated_at=_now()
        )
        assert updated is not None
        self._notify(updated)
        return updated

    def _record(self, block: StudyBlock, card_id: str, page_id: str | None, grade: Grade) -> dict[str, Any]:
        """A grade into FSRS (a saved deck) or into the block until it is saved (S6); the new state."""
        mode: Mode = block.mode if block.mode in MODES else "due"
        moment = self._clock()
        state = self.states(block, {card_id: page_id})[card_id]
        after, scheduled = review(state, grade, mode=mode, at=moment)
        grades = {**(block.state.get("grades") or {}), card_id: grade}
        new_state: dict[str, Any] = {**block.state, "grades": grades}
        folder = block.folder_id or (self._page_folder(state.page_id) if state.page_id else "")
        entry = Review(
            card_id,
            state.page_id,
            folder or "",
            int(RATING[grade]),
            mode,
            scheduled,
            state.is_new,
            moment.isoformat(timespec="seconds"),
            self._local_day(moment),
        )
        if block.page_id is None and block.origin == "agent":
            # Not saved yet: the grade waits in the block and enters FSRS when the deck is saved (S6).
            pending = dict(block.state.get("pending") or {})
            pending[card_id] = {
                "fsrs": after.fsrs,
                "lapses": after.lapses,
                "reps": after.reps,
                "suspended": after.suspended,
                "marked_hard": after.marked_hard,
            }
            new_state["pending"] = pending
            if scheduled:
                new_state["reviews"] = [*(block.state.get("reviews") or []), entry.__dict__]
        elif scheduled:
            self.store.put_cards([after], moment.isoformat(timespec="seconds"))
            self.store.add_reviews([entry])
        return new_state

    # -- a pass through the deck (P3-d, decisions 13–15) ------------------------------------------------

    def pile(self, block: StudyBlock) -> Pass:
        ids = [card.id for card, _page in self.cards(block)]
        return read_pass(block.state, ids, block.position)

    @_one_at_a_time
    def study_pass(self, block_id: str, action: PassAction, card_id: str | None = None) -> StudyBlock:
        """«I know this» = Good, the card leaves the pile; a skip = Again once per pass, the card goes
        under the pile; ← brings back the last skipped one; «Go through again» starts a new pass."""
        block = self.get(block_id)
        if block.kind != "deck":
            raise StudyError("Only cards are studied in a pass.")
        pages = {card.id: page for card, page in self.cards(block)}
        ids = list(pages)
        try:
            after, again = apply_pass(read_pass(block.state, ids, block.position), action, card_id, ids)
        except ValueError as error:
            raise NotFound(str(error)) from error
        state: dict[str, Any] = dict(block.state)
        if action == "know" and card_id is not None:
            state = self._record(block, card_id, pages[card_id], "good")
        elif again and card_id is not None:
            state = self._record(block, card_id, pages[card_id], "again")
        if action == "restart":
            state["grades"] = {}
        state["pass"] = after.to_json()
        position = ids.index(after.queue[0]) if after.queue else len(ids)
        updated = self.store.update_block(block.id, state=state, position=position, side="question",
                                          updated_at=_now())
        assert updated is not None
        self._notify(updated)
        return updated

    @_one_at_a_time
    def mark(
        self, block_id: str | None, card_ids: Sequence[str], mark: Mark, *, page_id: str | None = None
    ) -> None:
        """Hard / Known / Don't show from a block or the deck page (S8, S12): into FSRS, the file stays.

        «Unclear» / clear (P3-b) go to the item instead and never touch FSRS.
        """
        if mark in UNCLEAR_MARKS:
            self._set_unclear(block_id, card_ids, mark == "unclear", page_id=page_id)
            return
        block = self.get(block_id) if block_id is not None else None
        moment = self._clock()
        if block is not None and block.page_id is None and block.origin == "agent":
            pending = dict(block.state.get("pending") or {})
            for card_id in card_ids:
                entry = dict(pending.get(card_id) or {})
                state = CardState(
                    card_id,
                    "",
                    entry.get("fsrs"),
                    int(entry.get("lapses", 0)),
                    int(entry.get("reps", 0)),
                    bool(entry.get("suspended")),
                    bool(entry.get("marked_hard")),
                )
                state = self._marked(state, mark, moment)
                pending[card_id] = {
                    "fsrs": state.fsrs,
                    "lapses": state.lapses,
                    "reps": state.reps,
                    "suspended": state.suspended,
                    "marked_hard": state.marked_hard,
                }
            updated = self.store.update_block(
                block.id, state={**block.state, "pending": pending}, updated_at=_now()
            )
            if updated is not None:
                self._notify(updated)
            return
        if block is not None:
            known = {card.id: page for card, page in self.cards(block)}
        else:
            if page_id is None:
                raise NotFound(NOT_A_DECK)
            known = {card.id: page_id for card in read_cards(self._document(page_id))}
        targets = [card_id for card_id in card_ids if card_id in known]
        stored = self.store.cards(targets)
        states = [
            self._marked(stored.get(card_id) or CardState(card_id, known[card_id] or ""), mark, moment)
            for card_id in targets
        ]
        self.store.put_cards(states, moment.isoformat(timespec="seconds"))
        for state in states:
            if mark == "known" and state.fsrs is not None:
                self.store.add_reviews(
                    [
                        Review(
                            state.card_id,
                            state.page_id,
                            self._page_folder(state.page_id),
                            4,
                            "mark",
                            True,
                            state.reps <= 1,
                            moment.isoformat(timespec="seconds"),
                            self._local_day(moment),
                        )
                    ]
                )
        if block is not None:
            self._notify(self.get(block.id))
        for other in self.store.away_anywhere(""):
            if other.kind == "deck" and set(targets) & set(other.payload.get("order") or []):
                self._notify(other)

    # -- «Unclear» (P3-b) --------------------------------------------------------------------------------

    def unclear_of(self, item_ids: Sequence[str]) -> set[str]:
        return {item_id for item_id, row in self.items.get(list(item_ids)).items() if row.unclear}

    def _set_unclear(
        self, block_id: str | None, item_ids: Sequence[str], on: bool, *, page_id: str | None
    ) -> None:
        """Mark or clear items of a block (a card or a question) or of a deck/test page."""
        block = self.get(block_id) if block_id is not None else None
        pages: dict[str, str | None]
        if block is not None:
            if block.kind == "deck":
                pages = {card.id: page for card, page in self.cards(block)}
            else:
                pages = {q.id: block.page_id for q in self.questions(block)}
            kind: Literal["card", "question"] = "card" if block.kind == "deck" else "question"
        else:
            record = self.kb.page_repo.get(page_id) if page_id else None
            if record is None or record.kind not in ("deck", "test"):
                raise NotFound(NOT_A_DECK)
            document = self._document(record.id)
            ids = [c.id for c in read_cards(document)] if record.kind == "deck" else [
                q.id for q in read_questions(document)]
            pages = dict.fromkeys(ids, record.id)
            kind = "card" if record.kind == "deck" else "question"
        targets = [item_id for item_id in item_ids if item_id in pages]
        if not targets:
            raise NotFound("This card or question is not here.")
        where = block.id if block else None
        self.items.set_unclear(targets, kind, on, now=_now(), block_id=where, pages=pages)
        log.info("Study items %s: %d", "marked unclear" if on else "cleared", len(targets))
        if block is not None:
            self._notify(self.get(block.id))

    def clear_unclear(self, item_ids: Sequence[str]) -> int:
        """«Clear now» after a talk with the agent: the user clears marks wherever the items are."""
        rows = self.items.get(list(item_ids))
        targets = [item_id for item_id, row in rows.items() if row.unclear]
        for item_id in targets:
            row = rows[item_id]
            self.items.set_unclear([item_id], row.kind, False, now=_now(), block_id=None, pages={})
        for block_id in {rows[item_id].block_id for item_id in targets if rows[item_id].block_id}:
            block = self.store.block(str(block_id))
            if block is not None:
                self._notify(block)
        return len(targets)

    def _marked(self, state: CardState, mark: Mark, moment: datetime) -> CardState:
        if mark == "hard":
            return replace(state, marked_hard=True)
        if mark == "unhard":
            return replace(state, marked_hard=False)
        if mark == "hide":
            return replace(state, suspended=True)
        if mark == "unhide":
            return replace(state, suspended=False)
        known, _scheduled = review(replace(state, marked_hard=False), "easy", mode="due", at=moment)
        return known

    # -- tests (S4, A-2) ------------------------------------------------------------------------------------

    def _start_attempt(self, block: StudyBlock, order: Sequence[str], *, notify: bool = True) -> Attempt:
        """For a new block or one its caller holds (``retake``)."""
        attempt = Attempt(
            new_id("att"),
            block.id,
            block.page_id,
            {"order": list(order), "items": {}},
            None,
            len(order),
            _now(),
            None,
        )
        self.store.put_attempt(attempt)
        updated = self.store.update_block(
            block.id,
            state={**block.state, "attempt": attempt.id, "order": list(order)},
            position=0,
            updated_at=_now(),
        )
        if updated is not None and notify:
            self._notify(updated)
        return attempt

    def _test_order(self, block: StudyBlock) -> list[str]:
        attempt = self.attempt(block)
        return list(
            (attempt.answers.get("order") if attempt else None) or [q.id for q in self.questions(block)]
        )

    def attempt(self, block: StudyBlock) -> Attempt | None:
        wanted = block.state.get("attempt")
        return next((a for a in self.store.attempts(block.id) if a.id == wanted), None)

    def _question(self, block: StudyBlock, item_id: str) -> Question:
        question = next((q for q in self.questions(block) if q.id == item_id), None)
        if question is None:
            raise NotFound("This question is not in the test.")
        return question

    def _put_answer(self, block: StudyBlock, item_id: str, answer: dict[str, Any], *,
                    attempt_id: str | None = None) -> StudyBlock:
        """``attempt_id``: only into that attempt — a late review of an earlier one is dropped (Q1 p3 M7)."""
        with self._block_locks.hold(block.id):  # answers to two questions at once both stay (C-04)
            attempt = self.attempt(self.get(block.id))
            if attempt is None:
                raise StudyError("Start the test again.")
            if attempt_id is not None and attempt.id != attempt_id:
                raise StudyError(EARLIER_ATTEMPT)
            items = dict(attempt.answers.get("items") or {})
            items[item_id] = answer
            answers = {**attempt.answers, "items": items}
            # A review may land after «See result» (Q1 p3 M1): a finished attempt's total follows it.
            self.store.put_attempt(replace(attempt, answers=answers, correct=_total(attempt, answers)))
            updated = self.store.update_block(block.id, updated_at=_now())
        assert updated is not None
        self._notify(updated)
        return updated

    def answer(
        self, block_id: str, item_id: str, *, choices: Sequence[str] | None = None, text: str | None = None
    ) -> StudyBlock:
        """Choice and short answers are checked by code (S4); open ones wait for "Ask the agent to check"."""
        block = self.get(block_id)
        if block.kind != "test":
            raise StudyError("Only test questions are answered.")
        question = self._question(block, item_id)
        if question.type in ("choice", "multi"):
            picked = list(dict.fromkeys(choices or []))
            options = {str(option["id"]): option for option in self.options(block, question)}
            if not picked or any(choice not in options for choice in picked):
                raise StudyError("Choose one of the options.")
            if question.type == "choice" and len(picked) != 1:
                raise StudyError("Choose one option.")
            right = {key for key, option in options.items() if option.get("right")}
            correct = set(picked) == right
            return self._put_answer(
                block, item_id, {"choices": picked, "checked": True, "score": 1.0 if correct else 0.0}
            )
        given = (text or "").strip()
        if not given:
            raise StudyError("Write an answer first.")
        if question.type == "short":
            correct = short_matches(given, [*question.answers, *question.accept])
            return self._put_answer(
                block, item_id, {"text": given, "checked": True, "score": 1.0 if correct else 0.0}
            )
        return self._put_answer(block, item_id, {"text": given, "checked": False, "score": None})

    async def check_open(self, block_id: str, item_id: str, text: str) -> StudyBlock:
        """The agent reviews an open answer against the key ideas (Q6, P3-a): its opinion, not a fact.

        Returns at once with the answer marked "checking"; the review arrives as a block update, so
        neither the request nor the chat waits for the agent.
        """
        async with self.checking_open(block_id, item_id, text) as block:
            return block

    @contextlib.asynccontextmanager
    async def checking_open(self, block_id: str, item_id: str, text: str) -> AsyncIterator[StudyBlock]:
        """Let the caller capture the pending response before a fast judge can replace it."""
        self.remember_loop()
        block = await disk_call(self.answer, block_id, item_id, text=text)
        question = await disk_call(self._question, block, item_id)
        if question.type != "open":
            raise StudyError("Only open answers are checked by the agent.")
        if self.judge is None:
            raise StudyError("No agent can check answers right now.")
        attempt = await disk_call(self.attempt, block)
        if attempt is None:
            raise StudyError("Start the test again.")
        # Keyed by the attempt: a retake checks its own answer, the old check's result is dropped (M7).
        key = ("check", attempt.id, item_id)
        if key in self._judging:
            yield block
            return
        self._judging.add(key)
        given = text.strip()
        try:
            block = await disk_call(
                self._put_answer,
                block,
                item_id,
                {"text": given, "checked": False, "score": None, "checking": True},
                attempt_id=attempt.id,
            )
        except BaseException:
            self._judging.discard(key)
            raise
        try:
            yield block
        finally:
            self._spawn(self._judge(block, question, given, attempt.id), f"study-judge-{block_id}", key)

    def running(self, attempt_id: str, item_id: str, idea_id: str | None = None) -> bool:
        """The agent checks this answer (or rechecks this key idea) of this attempt right now.

        The stored ``checking`` / ``rechecking`` flags outlive their task when the app quits mid-check
        (Q1 p3 M3); only this in-memory set says the work still runs.
        """
        key = ("check", attempt_id, item_id) if idea_id is None else ("recheck", attempt_id, item_id, idea_id)
        return key in self._judging

    @property
    def checking(self) -> bool:
        return bool(self._tasks)

    def _spawn(self, work: Coroutine[Any, Any, None], name: str, key: tuple[str, ...]) -> None:
        def finished(task: asyncio.Task[None]) -> None:
            # The check stays live until its result has been stored, including the final disk write.
            self._judging.discard(key)
            self._tasks.discard(task)

        task = asyncio.create_task(work, name=name)
        self._tasks.add(task)
        task.add_done_callback(finished)

    def ideas(self, item_id: str) -> list[dict[str, Any]] | None:
        """An open question's key ideas (P3-a decision 7); ``None`` until made or built."""
        row = self.items.one(item_id)
        return [dict(idea) for idea in row.ideas] if row is not None and row.ideas else None

    def _review(
        self, block: StudyBlock, question: Question, given: str, raw: Mapping[str, Any],
        ideas: list[dict[str, Any]] | None,
    ) -> dict[str, Any]:
        """The judge's answer as stored: ideas built for an old test are kept on the question first.

        ``ideas``: the ones the judge was given (``None``: it built them). The judge's points are
        numbered against those, so they are read against those — never a list stored meanwhile.
        """
        reader = self._reader()
        sources = sources_of(reader, question, ideas)
        if ideas is None:
            built = built_ideas(raw, reader, sources, basis=question.basis)
            if not built:
                raise StudyError(NO_AGENT_IDEAS if question.basis == "agent" else NO_IDEAS)
            stored = self.items.put_ideas_once(question.id, built, now=_now(), block_id=block.id,
                                               page_id=block.page_id)
            if [dict(idea) for idea in stored] != [dict(idea) for idea in built]:
                raise StudyError(RULER_CHANGED)  # another check set the ideas first (Q1 p3 L2)
            ideas = built
        review = read_review(raw, ideas, given, reader, sources)
        checked_by = str(raw.get("checked_by") or "") or None
        return scored({"text": given, "review": review, "checked_by": checked_by})

    async def _judge(self, block: StudyBlock, question: Question, given: str, attempt_id: str) -> None:
        assert self.judge is not None
        try:
            ideas = await disk_call(self.ideas, question.id)
            sources = await disk_call(sources_of, self._reader(), question, ideas)
            raw = await self.judge(check_call(block, question, given, ideas, sources))
            entry = await disk_call(self._review, block, question, given, raw, ideas)
        except StudyError as error:
            entry = {"text": given, "checked": False, "score": None, "error": error.message}
        except Exception as error:  # the block says it couldn't, the user can ask again
            log.warning("Open answer check failed for %s: %s", block.id, type(error).__name__)
            entry = {"text": given, "checked": False, "score": None,
                     "error": "The agent couldn't check the answer. Try again."}
        try:
            await disk_call(self._put_answer, await disk_call(self.get, block.id), question.id, entry,
                            attempt_id=attempt_id)
        except KnowledgeError:
            return  # the block or its attempt is gone meanwhile (a new attempt, a deleted chat)

    # -- «I did say this» and «counted by you» (P3-a decision 6a) ------------------------------------

    def _change_answer(self, block_id: str, item_id: str,
                       change: Callable[[dict[str, Any]], dict[str, Any]], *,
                       attempt_id: str | None = None) -> StudyBlock:
        """Change one answer of the current attempt in place; the share and status are recomputed.

        ``attempt_id``: only in that attempt — a late recheck of an earlier one is dropped (Q1 p3 M7).
        """
        with self._block_locks.hold(block_id):
            block = self.get(block_id)
            attempt = self.attempt(block)
            if attempt is None:
                raise StudyError("Start the test again.")
            if attempt_id is not None and attempt.id != attempt_id:
                raise StudyError(EARLIER_ATTEMPT)
            items = dict(attempt.answers.get("items") or {})
            entry = items.get(item_id)
            if not entry or not entry.get("review"):
                raise StudyError("Check this answer with the agent first.")
            items[item_id] = scored(change(dict(entry)))
            answers = {**attempt.answers, "items": items}
            self.store.put_attempt(replace(attempt, answers=answers, correct=_total(attempt, answers)))
            updated = self.store.update_block(block.id, updated_at=_now())
        assert updated is not None
        self._notify(updated)
        return updated

    @staticmethod
    def _with_idea(entry: dict[str, Any], idea_id: str, **fields: Any) -> dict[str, Any]:
        review = dict(entry["review"])
        ideas = [dict(idea) for idea in review.get("ideas") or []]
        if not any(idea["id"] == idea_id for idea in ideas):
            raise NotFound("This key idea is not in the review.")
        review["ideas"] = [{**idea, **fields} if idea["id"] == idea_id else idea for idea in ideas]
        return {**entry, "review": review}

    def count_idea(self, block_id: str, item_id: str, idea_id: str, counted: bool) -> StudyBlock:
        """«Count it»: the user counts a key idea as said (marked «counted by you»), or takes it back."""
        return self._change_answer(block_id, item_id, lambda e: self._with_idea(e, idea_id, by_user=counted))

    async def recheck_idea(self, block_id: str, item_id: str, idea_id: str, fragment: str) -> StudyBlock:
        """«I did say this»: the agent rechecks ONE key idea against words the user selected in their answer.

        Returns at once with the idea marked rechecking; the agent's answer arrives as a block update.
        Agreed → the idea's status and the share change; not agreed → a short note, and the user may
        still count it themselves.
        """
        async with self.rechecking_idea(block_id, item_id, idea_id, fragment) as block:
            return block

    @contextlib.asynccontextmanager
    async def rechecking_idea(self, block_id: str, item_id: str, idea_id: str,
                              fragment: str) -> AsyncIterator[StudyBlock]:
        """Expose the pending idea before launching its background recheck."""
        self.remember_loop()
        if self.judge is None:
            raise StudyError("No agent can check answers right now.")
        block = await disk_call(self.get, block_id)
        question = await disk_call(self._question, block, item_id)
        attempt = await disk_call(self.attempt, block)
        entry = ((attempt.answers.get("items") or {}).get(item_id) if attempt else None) or {}
        review = entry.get("review") or {}
        idea = next((i for i in review.get("ideas") or [] if i.get("id") == idea_id), None)
        if idea is None:
            raise NotFound("This key idea is not in the review.")
        words = " ".join(fragment.split())
        if not in_answer(words, str(entry.get("text") or "")):
            raise StudyError(NOT_IN_ANSWER)
        assert attempt is not None  # the review above is of this attempt
        key = ("recheck", attempt.id, item_id, idea_id)
        if key in self._judging:
            yield block
            return
        self._judging.add(key)
        try:
            block = await disk_call(self._change_answer, block_id, item_id,
                                    lambda e: self._with_idea(e, idea_id, rechecking=True),
                                    attempt_id=attempt.id)
        except BaseException:
            self._judging.discard(key)
            raise
        try:
            yield block
        finally:
            self._spawn(
                self._recheck(block, question, dict(idea), str(entry.get("text") or ""), words, attempt.id),
                f"study-recheck-{block_id}", key,
            )

    async def _recheck(self, block: StudyBlock, question: Question, idea: dict[str, Any], answer: str,
                       words: str, attempt_id: str) -> None:
        assert self.judge is not None
        try:
            sources = await disk_call(sources_of, self._reader(), replace(question, cites=()), [idea])
            raw = await self.judge(recheck_call(block, question, idea, answer, words, sources))
            better = {"covered": 2, "partial": 1, "missing": 0}
            status = str(raw.get("status")) if raw.get("status") in better else "missing"
            note = note_text(raw.get("note"))
            recheck = {"status": status, "note": note, "words": words}
            fields: dict[str, Any] = {"rechecking": False, "recheck": recheck}
            if better[status] > better.get(str(idea.get("status")), 0):
                fields["status"] = status  # agreed: the idea counts as the agent now sees it
        except Exception as error:
            log.warning("Key idea recheck failed for %s: %s", block.id, type(error).__name__)
            failed = {"status": None, "note": "The agent couldn't recheck it. Try again.", "words": words}
            fields = {"rechecking": False, "recheck": failed}
        try:
            await disk_call(self._change_answer, block.id, question.id,
                            lambda e: self._with_idea(e, str(idea["id"]), **fields), attempt_id=attempt_id)
        except KnowledgeError:
            return

    async def settle(self) -> None:
        """Wait for the open-answer checks started so far (tests, shutdown)."""
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)

    @_one_at_a_time
    def finish(self, block_id: str) -> StudyBlock:
        block = self.get(block_id)
        attempt = self.attempt(block)
        if attempt is None:
            raise StudyError("Start the test again.")
        order = list(attempt.answers.get("order") or [])
        items = attempt.answers.get("items") or {}
        correct = sum(float(items.get(item_id, {}).get("score") or 0.0) for item_id in order)
        self.store.put_attempt(replace(attempt, correct=correct, total=len(order), finished_at=_now()))
        updated = self.store.update_block(
            block.id, state={**block.state, "finished": True}, updated_at=_now()
        )
        assert updated is not None
        self._notify(updated)
        return updated

    @_one_at_a_time
    def retake(self, block_id: str, *, mistakes_only: bool) -> StudyBlock:
        block = self.get(block_id)
        last = self.attempt(block)
        order = [q.id for q in self.questions(block)]
        if mistakes_only and last is not None:
            items = last.answers.get("items") or {}
            listed = last.answers.get("order") or order
            order = [item_id for item_id in listed if is_mistake(items.get(item_id))]
            if not order:
                raise StudyError("No mistakes to retake.")
        state = {key: value for key, value in block.state.items() if key != "finished"}
        block = self.store.update_block(block.id, state=state, updated_at=_now()) or block
        self._start_attempt(block, order)
        return self.get(block.id)

    def result(self, block: StudyBlock) -> dict[str, Any] | None:
        if not block.state.get("finished"):
            return None
        attempt = self.attempt(block)
        if attempt is None:
            return None
        items = attempt.answers.get("items") or {}
        order = list(attempt.answers.get("order") or [])
        rows = [
            {"id": item_id, "score": items.get(item_id, {}).get("score"),
             "status": items.get(item_id, {}).get("status")}
            for item_id in order
        ]
        return {
            "correct": attempt.correct or 0.0,
            "total": attempt.total,
            "rows": rows,
            "mistakes": sum(1 for item_id in order if is_mistake(items.get(item_id))),
            # Open answers «almost there» (P3-a); stored answers of before keep their 0.5.
            "partly": sum(1 for row in rows if row["status"] == "almost"
                          or (row["status"] is None and row["score"] == 0.5)),
        }

    # -- saving to Study (S6, Q5) -----------------------------------------------------------------------

    @_one_at_a_time
    def save(self, block_id: str, decision: Literal["allow", "deny"]) -> StudyBlock:
        block = self.get(block_id)
        if block.origin != "agent":
            raise StudyError("This block shows saved pages already.")
        if block.save_status == "saved":
            raise StudyError("Already saved to Study.")
        if decision == "deny":
            updated = self.store.update_block(block.id, save_status="denied", updated_at=_now())
            assert updated is not None
            log.info("Study block %s kept in the chat only", block.id)
            self._notify(updated)
            return updated
        page_id = self._write_page(block)
        listed = block.payload.get("cards" if block.kind == "deck" else "questions") or []
        self.items.set_page([str(item["id"]) for item in listed], page_id)  # P3: ideas, marks follow
        moment = self._clock()
        if block.kind == "deck":
            pending = block.state.get("pending") or {}
            states = [
                CardState(
                    card_id,
                    page_id,
                    entry.get("fsrs"),
                    int(entry.get("lapses", 0)),
                    int(entry.get("reps", 0)),
                    bool(entry.get("suspended")),
                    bool(entry.get("marked_hard")),
                )
                for card_id, entry in pending.items()
            ]
            self.store.put_cards(states, moment.isoformat(timespec="seconds"))
            self.store.add_reviews(
                [
                    Review(
                        **{
                            **entry,
                            "page_id": page_id,
                            "folder_id": entry.get("folder_id") or (block.folder_id or ""),
                        }
                    )
                    for entry in block.state.get("reviews") or []
                ]
            )
        record = self.kb.page_repo.get(page_id)
        # The block now shows the page: its title is the page's name (U3), not the agent's raw one.
        title = Path(record.rel_path).stem if record is not None else block.title
        updated = self.store.update_block(block.id, save_status="saved", page_id=page_id, title=title,
                                          updated_at=_now())
        assert updated is not None
        log.info("Study block %s saved to Study (%s)", block.id, block.kind)
        self._notify(updated)
        return updated

    @_one_at_a_time
    def rename(self, block_id: str, title: str) -> StudyBlock:
        """Rename a deck or test without a new agent run (U3-a); a saved one renames its page too."""
        block = self.get(block_id)
        if block.origin != "agent":
            raise StudyError("Rename this deck from its page.")
        try:
            cleaned = clean_study_title(title)
        except Refused as error:
            raise NameRejected(f"{error} Choose another name.") from error
        if not cleaned:
            raise NameRejected("The name is empty. Choose another name.")
        if block.page_id is not None:
            if self.wiki is None:
                raise StudyError("Renaming a saved page isn't available here.")
            self.wiki.rename_page(block.page_id, page_file_name(cleaned, block.kind))
            record = self.kb.page_repo.get(block.page_id)
            cleaned = Path(record.rel_path).stem if record is not None else cleaned
        updated = self.store.update_block(block.id, title=cleaned, updated_at=_now())
        assert updated is not None
        log.info("Study block %s renamed", block.id)
        self._notify(updated)
        return updated

    def proposed_path(self, block: StudyBlock) -> str:
        if block.page_id is not None:
            record = self.kb.page_repo.get(block.page_id)
            if record is not None:
                return record.rel_path
        return f"{STUDY_DIR}/{STUDY_SUBDIRS[block.kind]}/{page_file_name(block.title, block.kind)}.md"

    def _free_title(self, kind: BlockKind, title: str) -> str:
        library = self.kb.require()
        directory = library.page_directory(kind)
        taken = {
            name_key(Path(page.rel_path).stem)
            for page in self.kb.page_repo.list_all()
            if Path(page.rel_path).parent == Path(library.relative(directory))
        }
        base = page_file_name(title, kind)
        candidate, number = base, 1
        while name_key(candidate) in taken or (directory / f"{candidate}.md").exists():
            number += 1
            candidate = numbered_name(base, number)
        return validate_name(candidate)

    def _write_page(self, block: StudyBlock) -> str:
        if self.wiki is None:
            raise StudyError("Saving to Study isn't available here.")
        language = self._language()
        with self.wiki.write_lock:
            title = self._free_title(block.kind, block.title)
            sources: dict[str, None] = {}
            folders: dict[str, None] = {}
            if block.kind == "deck":
                drafts = []
                for item in block.payload.get("cards", []):
                    cites = tuple(_cite_of(c) for c in item.get("cites", []))
                    drafts.append(
                        (
                            item["id"],
                            DraftCard(
                                item["question"],
                                item["answer"],
                                cites,
                                tuple(item.get("links", [])),
                                item.get("explanation"),
                                basis=_item_basis(item),
                            ),
                        )
                    )
                    for cite in cites:
                        sources.setdefault(cite.material_id, None)
                parts = deck_parts(drafts, language, new_id)
            else:
                questions = []
                for item in block.payload.get("questions", []):
                    cites = tuple(_cite_of(c) for c in item.get("cites", []))
                    questions.append(
                        (
                            item["id"],
                            DraftQuestion(
                                item["type"],
                                item["question"],
                                tuple(item["answers"]),
                                cites,
                                tuple(item.get("links", [])),
                                tuple(item.get("wrong", [])),
                                tuple(item.get("accept", [])),
                                item.get("explanation"),
                                basis=_item_basis(item),
                            ),
                        )
                    )
                    for cite in cites:
                        sources.setdefault(cite.material_id, None)
                parts = test_parts(questions, language, new_id)
            for material_id in sources:
                material = self.kb.material_repo.get(material_id)
                if material is not None:
                    folders.setdefault(material.folder_id, None)
            if block.folder_id and block.folder_id in folders:
                folders = {block.folder_id: None, **folders}
            meta = PageMeta(
                skaz_id=new_id("pg"),
                kind=block.kind,
                title=title,
                language=language,
                folders=tuple(folders),
                sources=tuple(sources),
                extra={"skaz_chat": block.chat_id},
            )
            self.kb.create_page(PageDocument(meta=meta, parts=spaced(parts)))
        self.wiki.after_change()
        return meta.skaz_id

    # -- deck pages (S12) -------------------------------------------------------------------------------

    def _deck_selection(self, reader: MaterialReader, request: DeckRequest) -> Selection:
        # A finished test already has checked answers. Never send a user's failed
        # attempts to the agent or invent replacements for them.
        block = (self.store.block(request.sources[0])
                 if len(request.sources) == 1 and request.make == "deck" else None)
        if not block or block.kind != "test":
            # Read the library, excerpts and destinations together. The lock
            # is released before splitting passages or calling the model.
            with self.kb.writing():
                return selection(reader, request)
        result = self.result(block)
        attempt = self.attempt(block)
        if not result or not attempt or request.kind != "qa":
            raise InvalidDeck("Finish the test before making question cards from the misses.")
        missed = [row["id"] for row in result["rows"] if is_mistake(row)]
        questions = {q.id: q for q in self.questions(block)}
        wrong = [questions[k] for k in missed if k in questions]
        cards = missed_cards(reader, block.id, wrong, request.count)
        version = hashlib.sha256(repr((attempt.id, cards)).encode()).digest()
        return Selection(block.title, version, mistakes=cards)

    def _check_deck_version(self, plan: Preview) -> None:
        try:
            current = self._deck_selection(self._reader(), plan.request)
        except (NotFound, InvalidDeck) as error:
            raise StalePreview() from error
        if current.version != plan.version:
            raise StalePreview()

    def _remember_preview(self, key: DeckRequest, plan: Preview) -> None:
        self._deck_previews[key] = plan
        self._deck_previews.move_to_end(key)
        self._expired_previews.pop(key, None)
        if len(self._deck_previews) > 16:
            expired, _ = self._deck_previews.popitem(last=False)
            # Remember recent evictions without retaining the user's text.
            self._expired_previews[expired] = None
            if len(self._expired_previews) > 256:
                self._expired_previews.popitem(last=False)

    async def preview_deck(
        self, sources: list[str], count: int | None, kind: DeckKind, title: str | None,
        *, make: StudyMake = "deck", instruction: str | None = None, outline: TestPlan | None = None,
        create: bool = False, if_match: str | None = None,
    ) -> Preview:
        # The approved plan carries the number of questions the user settled on.
        request = DeckRequest(tuple(dict.fromkeys(sources)), outline.count if outline else count, kind, make,
                              (instruction or "").strip(), outline)
        key = replace(request, sources=tuple(sorted(request.sources)))
        async with self._deck_locks.setdefault(key, asyncio.Lock()):
            cached = self._deck_previews.get(key)
            # A different window may have previewed a newer version, or this
            # service may have restarted. Never regenerate for a conditional save.
            if if_match is not None and (not cached or if_match != cached.etag):
                raise PreviewMismatch()
            if create and key in self._expired_previews:
                raise StalePreview()
            reader = await disk_call(self._reader)
            try:
                selected = await disk_call(self._deck_selection, reader, request)
            except (InvalidDeck, NotFound) as error:
                if if_match is not None:
                    raise PreviewMismatch() from error
                if create and cached and not await disk_call(self.store.block, request.sources[0]):
                    raise StalePreview() from error
                raise
            if create and cached and cached.version != selected.version:
                raise PreviewMismatch() if if_match is not None else StalePreview()
            name = deck_title((title or "").strip() or selected.title)
            name = await disk_call(self._free_title, request.make, name)
            if cached and cached.version == selected.version:
                self._remember_preview(key, cached)
                return replace(cached, title=name)
            cards = selected.mistakes
            questions: tuple[GeneratedQuestion, ...] = ()
            if not cards:
                if self.wiki is None:
                    raise StudyError("Creating decks and tests isn't available here.")
                if request.make == "test":
                    questions = await generate_test(self.wiki.ingest, reader, selected, request)
                else:
                    cards = await generate(self.wiki.ingest, reader, selected, request)
            plan = Preview(name, cards, request, selected.version, questions)
            # Never return a stale answer if the user edited a source during generation.
            await disk_call(self._check_deck_version, plan)
            self._remember_preview(key, plan)
            return plan

    async def plan_test(self, sources: list[str], count: int | None,
                        instruction: str | None = None) -> tuple[str, TestPlan]:
        """The title and the plan the New dialog shows before a test is written."""
        request = DeckRequest(tuple(dict.fromkeys(sources)), count, "qa", "test", (instruction or "").strip())
        reader = await disk_call(self._reader)
        selected = await disk_call(self._deck_selection, reader, request)
        if self.wiki is None:
            raise StudyError("Creating decks and tests isn't available here.")
        plan = await plan_test(self.wiki.ingest, selected, request)
        return await disk_call(self._free_title, "test", deck_title(selected.title)), plan

    def publish_deck(self, preview: Preview, page_id: str) -> None:
        """Save the previewed cards as a deck page, or the previewed questions as a test page."""
        with self.kb.writing():
            # A page or material may change after the job was queued.
            self._check_deck_version(preview)
            language = self._language()
            test = preview.request.make == "test"
            cites = ([c for q in preview.questions for c in q.item.cites] if test
                     else [c for card in preview.cards for c in card.draft.cites])
            sources = dict.fromkeys(c.material_id for c in cites)
            folders: dict[str, None] = {}
            for source in sources:
                material = self.kb.material_repo.get(source)
                if not material:
                    raise NotFound("A source was removed. Preview again.")
                folders[material.folder_id] = None
            picked = ([q.source for q in preview.questions] if test
                      else [card.source for card in preview.cards])
            for key in dict.fromkeys(picked):
                page = self.kb.page_repo.get(key)
                if page:
                    folders.update(dict.fromkeys(page.folders))
            meta = PageMeta(skaz_id=page_id, kind="test" if test else "deck", title=preview.title,
                            language=language, sources=tuple(sources), folders=tuple(folders))
            if not test:
                drafts = [(new_id("c"), card.draft) for card in preview.cards]
                self.kb.create_page(PageDocument(meta, spaced(deck_parts(drafts, language, new_id))))
                return
            questions = [(new_id("c"), q.item) for q in preview.questions]
            self.kb.create_page(PageDocument(meta, spaced(test_parts([
                (item_id, DraftQuestion(q.type, q.question, q.answers, q.cites, q.links, q.wrong, q.accept,
                                        q.explanation, basis=q.basis))
                for item_id, q in questions
            ], language, new_id))))
            for item_id, q in questions:
                if q.ideas:  # made with the test, like a chat-made one (P3-a)
                    self.items.put_ideas(item_id, [
                        {"id": f"k{n}", "text": text, "cites": [cite_json(cite) for cite in idea_cites]}
                        for n, (text, idea_cites) in enumerate(q.ideas, start=1)
                    ], now=_now(), block_id=None, page_id=page_id)

    def made_in(self, block: StudyBlock) -> tuple[str, str] | None:
        """The chat that made this deck or test, ``(id, title)``, while that chat still exists."""
        chat_id: str | None = block.chat_id if block.origin == "agent" else None
        if chat_id is None and block.page_id is not None:
            try:
                chat_id = self._document(block.page_id).meta.extra.get("skaz_chat")
            except (OSError, UnicodeDecodeError, ValueError, KnowledgeError):
                return None
        if not isinstance(chat_id, str) or not chat_id or chat_id == WIKI_STUDY_CHAT_ID:
            return None
        chat = ChatRepository(self.kb.db).get(chat_id)
        return (chat.id, chat.title) if chat is not None else None

    def deck(self, page_id: str) -> dict[str, Any]:
        record = self.kb.page_repo.get(page_id)
        if record is None or record.kind != "deck":
            raise NotFound(NOT_A_DECK)
        cards = read_cards(self._document(page_id))
        states = self.store.cards([card.id for card in cards])
        marked = self.unclear_of([card.id for card in cards])
        moment = self._clock()
        rows = []
        for card in cards:
            state = states.get(card.id) or CardState(card.id, page_id)
            rows.append(
                {
                    "id": card.id,
                    "page_id": page_id,
                    "question": card.question,
                    "answer": card.answer,
                    "basis": card.basis,
                    "cites": card.cites,
                    "explanation": card.explanation,
                    "group": group_of(state),
                    "state": state.state,
                    "suspended": state.suspended,
                    "marked_hard": state.marked_hard,
                    "intervals": preview(state, mode="due", at=moment),
                    "graded": None,
                    "due": state.due.isoformat(timespec="seconds") if state.due else None,
                    "unclear": card.id in marked,
                }
            )
        due = sum(
            1
            for card in cards
            if (s := states.get(card.id)) is not None
            and not s.suspended
            and s.due is not None
            and s.due <= moment
        )
        return {
            "page_id": page_id,
            "title": record.title,
            "cards": rows,
            "groups": self.groups(rows),
            "due": due,
            "unclear": len(marked),
        }

    def agent_summary(self, page_id: str) -> str:
        """A deck or test as the agent reads it (S12): each card with its FSRS group and when it is due."""
        record = self.kb.page_repo.get(page_id)
        if record is None:
            raise NotFound("Page not found.")
        if record.kind == "test":
            questions = read_questions(self._document(page_id))
            lines = [f"Test “{record.title}” (id {page_id}), {len(questions)} questions:"]
            lines += [
                f"[{q.id} · {q.type}{' · agent knowledge' if q.basis == 'agent' else ''}] "
                f"{q.question} → {' / '.join(q.answers)}"
                for q in questions
            ]
            return "\n".join(lines)
        if record.kind != "deck":
            raise StudyError("This page is neither a deck nor a test.")
        view = self.deck(page_id)
        groups = ", ".join(f"{name} {count}" for name, count in view["groups"].items())
        lines = [
            f"Deck “{record.title}” (id {page_id}): {len(view['cards'])} cards ({groups}); "
            f"due now {view['due']}."
        ]
        for row in view["cards"]:
            due = f", due {row['due']}" if row["due"] else ""
            hidden = ", hidden from reviews" if row["suspended"] else ""
            basis = " · agent knowledge" if row.get("basis") == "agent" else ""
            lines.append(
                f"[{row['id']} · {row['group']}{basis}{due}{hidden}] {row['question']} :: {row['answer']}"
            )
        return "\n".join(lines)

    def start_from_deck(
        self, page_id: str, ref: RunRef, mode: Mode, card_ids: Sequence[str] | None
    ) -> StudyBlock:
        return self.show_saved(ref, [page_id], mode, card_ids)

    def ask_context(self, block_id: str, item_id: str) -> tuple[str, str, str] | None:
        """P3-c «Ask the agent»: the test question for the chat — no answer before the user has one."""
        from .ask import question_context

        return question_context(self, block_id, item_id)

    def open_context(self, block_id: str) -> str | None:
        """What the agent is told is open (W2 "Agent sees"): the block, where it is, the current item."""
        from .ask import results_context

        block = self.store.block(block_id)
        if block is None:
            return None
        where = {"chat": "in the chat", "panel": "beside the chat", "window": "in its own window"}[
            block.place
        ]
        if block.kind == "deck":
            cards = self.cards(block)
            if not cards:
                return None
            index = min(block.position, len(cards) - 1)
            card, _page = cards[index]
            side = "answer side" if block.side == "answer" else "question side (the answer is not shown yet)"
            if card.basis == "agent":
                side += "; not based on the user's materials"
            if card.id in self.unclear_of([card.id]):
                side += "; the user marked it Unclear"
            body = (
                f"Flashcards “{block.title}” ({len(cards)} cards), open {where}. Card {index + 1} of "
                f"{len(cards)} ({card.id}), {side}.\nQuestion: {card.question}"
            )
            if block.side == "answer":
                body += f"\nAnswer: {card.answer}"
            return body
        questions = self.questions(block)
        if not questions:
            return None
        finished = results_context(self, block)
        if finished is not None:
            return finished
        attempt = self.attempt(block)
        order = list((attempt.answers.get("order") if attempt else None) or [q.id for q in questions])
        index = min(block.position, len(order) - 1)
        question = next((q for q in questions if q.id == order[index]), questions[0])
        answered = bool(attempt and (attempt.answers.get("items") or {}).get(question.id, {}).get("checked"))
        state = "answered" if answered else "not answered yet — don't give the answer away unless asked"
        if question.basis == "agent":
            state += "; not based on the user's materials"
        if question.id in self.unclear_of([question.id]):
            state += "; the user marked it Unclear"
        return (
            f"Test “{block.title}” ({len(order)} questions), open {where}. "
            f"Question {index + 1} of {len(order)} "
            f"({question.id}, {question.type}), {state}.\nQuestion: {question.question}"
        )
