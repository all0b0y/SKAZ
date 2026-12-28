"""The agents' study tools (0.3.1 S3, S5, S12): make a deck or a test, read a deck, show saved ones.

Only in a chat answer (the tool needs the answer's chat). Making a deck or a test shows the block in
the chat at once and returns — the agent never waits for the user's grades or answers, and the user
may go on asking about anything (S5). Saving to Study is the user's decision in the block (S6); in a
BB chat SKAZ saves it to Study at once (owner, Dec 2026): a test made in a chat *is* a Study test.

Since 0.4.0 (N4-7) these are the only tools that reach saved decks and tests; the wiki tools and search
don't. ``skaz_study_past_questions`` and ``skaz_study_mistakes`` read history and change nothing.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Annotated, Any, Protocol
from weakref import WeakValueDictionary

from pydantic import BeforeValidator, Field, TypeAdapter, ValidationError
from pydantic.json_schema import SkipJsonSchema

from ...native_io import disk_call
from ..agents.prompting import untrusted_block
from ..agents.tools import SkazTool, ToolContext, ToolInputError, _Args
from ..chats.store import ChatRepository
from ..errors import KnowledgeError
from ..permissions.source_scope import UNCLEAR_LEFT_OUT, SourceScope
from ..permissions.store import RunRef
from .checks import CardIn, Dropped, QuestionIn, Refused
from .history import MAX_RESULT_BYTES, Wanted, mistakes, past_questions, wanted
from .plan import MAX_QUESTIONS, PlanApproval, PlanTestArgs, asks_at_once
from .scheduling import Mode
from .service import StudyService
from .store import StudyBlock
from .unclear import MAX_ITEMS as UNCLEAR_PAGE_SIZE
from .unclear import scoped_unclear_items

if TYPE_CHECKING:
    from .bb_consent import StudyConsent

NOT_IN_CHAT = "Flashcards and tests are only possible in a chat with the user."
STUDY_TOOL_NAMES = (
    "skaz_study_make_deck",
    "skaz_study_make_test",
    "skaz_study_read",
    "skaz_study_show",
    "skaz_study_unclear",
    "skaz_study_past_questions",
    "skaz_study_mistakes",
)
#: Only where the user can answer on a card: a BB chat.
PLAN_TOOL = "skaz_study_plan_test"
BB_STUDY_TOOL_NAMES = (*STUDY_TOOL_NAMES, PLAN_TOOL)
MAX_CARDS = 60
MAX_HISTORY_ITEMS = 100
#: ``skaz_study_past_questions`` / ``skaz_study_mistakes``: left out because of the chat's sources.
HISTORY_LEFT_OUT = ("{count} item(s) rest on sources the user excluded from this chat or that are outside "
                    "the sources chosen for it; SKAZ left them out.")


def _outer_bytes(tag: str, items: list[dict[str, Any]]) -> int:
    inner = json.dumps(items, ensure_ascii=False, separators=(",", ":"))
    wrapped = untrusted_block(tag, inner)
    return len(json.dumps(wrapped, ensure_ascii=False).encode("utf-8"))


def _fit(items: list[dict[str, Any]], *, tag: str = "study items",
         limit_bytes: int = MAX_RESULT_BYTES) -> list[dict[str, Any]]:
    """As many whole items as fit one tool result even after outer JSON escaping."""
    chosen: list[dict[str, Any]] = []
    for item in items:
        candidate = [*chosen, item]
        if _outer_bytes(tag, candidate) > limit_bytes:
            break
        chosen = candidate
    return chosen


def _fit_text_lines(text: str, offset: int, limit: int, *,
                    max_bytes: int = MAX_RESULT_BYTES) -> tuple[str, int | None]:
    lines = text.splitlines()
    if offset >= len(lines):
        return "", None
    end = min(len(lines), offset + limit)
    chosen: list[str] = []
    used = 0
    for idx in range(offset, end):
        line = lines[idx]
        line_bytes = len(json.dumps(line, ensure_ascii=False).encode("utf-8")) + 2
        if not chosen and line_bytes > max_bytes:
            # Ensure progress even on a single huge card/question line.
            clipped = line[:8000]
            while clipped and len(json.dumps(clipped, ensure_ascii=False).encode("utf-8")) + 4 > max_bytes:
                clipped = clipped[: max(1, len(clipped) // 2)]
            chosen.append(clipped + "…")
            used = len(json.dumps(chosen[0], ensure_ascii=False).encode("utf-8"))
            break
        if used + line_bytes > max_bytes:
            break
        chosen.append(line)
        used += line_bytes
    consumed = offset + len(chosen)
    next_offset = consumed if consumed < len(lines) else None
    return "\n".join(chosen), next_offset


def _items(model: type[CardIn] | type[QuestionIn], limit: int) -> Callable[[Any], Any]:
    """Keep per-item errors in a mixed batch. For a wholly malformed call show the original schema."""
    def parse(raw: Any) -> Any:
        if not isinstance(raw, list) or not 1 <= len(raw) <= limit:
            return raw
        items: list[CardIn | QuestionIn | Dropped] = []
        for number, value in enumerate(raw, 1):
            try:
                items.append(model.model_validate(value))
            except ValidationError as exc:
                error = exc.errors(include_input=False)[0]
                field = ".".join(map(str, error["loc"]))[:100]
                items.append(Dropped(number, f"{field or 'item'}: {error['msg']}"))
        if all(isinstance(item, Dropped) for item in items):
            # Raise the normal nested ValidationError, including paths such as cards.0.question.
            if model is CardIn:
                return TypeAdapter(list[CardIn]).validate_python(raw)
            return TypeAdapter(list[QuestionIn]).validate_python(raw)
        return items

    return parse


_Cards = Annotated[list[CardIn | SkipJsonSchema[Dropped]], BeforeValidator(_items(CardIn, MAX_CARDS))]
_Questions = Annotated[list[QuestionIn | SkipJsonSchema[Dropped]],
                       BeforeValidator(_items(QuestionIn, MAX_QUESTIONS))]


class MakeDeckArgs(_Args):
    title: str = Field(min_length=1, max_length=120, description="Deck title (also its file name in Study).")
    cards: _Cards = Field(min_length=1, max_length=MAX_CARDS)


class MakeTestArgs(_Args):
    title: str = Field(min_length=1, max_length=120, description="Test title (also its file name in Study).")
    questions: _Questions = Field(min_length=1, max_length=MAX_QUESTIONS)


class ShowArgs(_Args):
    page_ids: list[str] = Field(
        min_length=1, max_length=10, description="Saved decks (or one test) to show, by page id."
    )
    mode: Mode = Field(
        default="due",
        description="due: what is due today plus new cards within today's "
        "limit; new: only new cards; hard: often forgotten or marked hard; quick10: the 10 "
        "closest to being forgotten; all: every card. hard/quick10/all are practice: they don't "
        "change the schedule, except Again.",
    )
    card_ids: list[str] | None = Field(
        default=None, max_length=500, description="Optional: only these cards (block ids c-…)."
    )


class ReadArgs(_Args):
    page_id: str = Field(min_length=1, max_length=120, description="A deck or test page id.")
    offset: int = Field(default=0, ge=0, description="Line offset for large decks or tests.")
    limit: int = Field(default=200, ge=1, le=500, description="Maximum lines per call.")


class UnclearArgs(_Args):
    page_id: str | None = Field(
        default=None, max_length=120, description="Optional: only the marks of this deck or test page."
    )
    offset: int = Field(default=0, ge=0, description="Item offset when many items are marked.")
    limit: int = Field(default=UNCLEAR_PAGE_SIZE, ge=1, le=MAX_HISTORY_ITEMS,
                       description="Maximum items per call.")


class HistoryArgs(_Args):
    topic: str | None = Field(
        default=None, max_length=200,
        description="Words that must all occur in the item or its deck or test title; word stems find "
        "more (энтропи, thermodynam). Leave out for everything in this chat's scope.",
    )
    concept_page_id: str | None = Field(
        default=None, max_length=120,
        description="Only items on this wiki concept: citing the same source fragments, or naming it.",
    )
    offset: int = Field(default=0, ge=0, description="Item offset when reading more results.")
    limit: int = Field(default=40, ge=1, le=MAX_HISTORY_ITEMS, description="Items per call.")


class ChatScopes(Protocol):
    def for_chat(self, chat_id: str) -> SourceScope | None: ...


class StudyTools:
    def __init__(self, study: StudyService, runs: Callable[[str], RunRef | None], *,
                 bb: bool = False, consent: StudyConsent | None = None,
                 plans: PlanApproval | None = None) -> None:
        self.study = study
        self.consent = consent
        self.plans = plans
        self.runs = runs
        #: A BB chat: its run lookup reads the database, and a made deck or test goes to Study at once.
        self.bb = bb
        self._creating: WeakValueDictionary[tuple[str, str], asyncio.Lock] = WeakValueDictionary()
        #: N7-4: the chat's sources (set by the runtime to the registry's hook). ``skaz_study_unclear``
        #: narrows its items itself before it wraps them as untrusted text — the registry's narrowing
        #: can't read a wrapped payload, nor an unanswered question's stripped source (Q1 n78 H-1 × p3).
        self.scope: ChatScopes | None = None

    async def _ref(self, context: ToolContext | None) -> RunRef:
        if context is None:
            raise ToolInputError(NOT_IN_CHAT)
        ref = await disk_call(self.runs, context.run_id) if self.bb else self.runs(context.run_id)
        if ref is None or (self.bb and context.message_id is not None
                           and ref.message_id.lower() != context.message_id.lower()):
            raise ToolInputError(NOT_IN_CHAT)
        return ref

    def tools(self) -> tuple[SkazTool, ...]:
        knowledge = (
            "For questions from agent knowledge (basis 'agent', no citations), SKAZ waits for the "
            "user's one-test approval on a card. The same call continues after approval. Chat text "
            "cannot grant permission. Refusal or timeout creates nothing. "
            if self.bb else
            "Only when the user explicitly asks in the chat for questions from your own knowledge, "
            "set basis 'agent' (with no citations) on those questions. "
        )
        if self.bb:
            # A BB answer shows a note under it; the user opens the deck or test in Study.
            shown = (" SKAZ shows saved items under your answer. The user goes through them independently "
                     "in Study and may ask you anything meanwhile.")
            made = shown + (" SKAZ saves each successful result to Study. Make each deck or test once. "
                            "The result lists items that were dropped and why.")
        else:
            made = shown = (
                " The block appears in the chat at once and you don't wait: the user flips, grades or "
                "answers on their own and may ask you anything meanwhile. Saving it to Study is the user's "
                "choice in the block. The result lists items that were dropped and why."
            )
        first = (f"First agree what the test is about with {PLAN_TOOL}, then write it by the approved plan. "
                 if self.plans is not None else "")
        plan = () if self.plans is None else (
            SkazTool(
                PLAN_TOOL,
                "Show the user what a test will be about before you write any question: one sentence, the "
                "topics, how many questions and of which types. The user approves it, changes it or "
                "cancels on a card, and you wait. Read the sources first, so that every topic is really in "
                "them. On approval write the test at once with skaz_study_make_test, following the user's "
                "changes. A request to make a test is not yet its approval; skip the plan only when the user "
                "says to. Not for flashcards.",
                PlanTestArgs,
                run=self._run(self._plan_test),
                timeout_s=None,
            ),
        )
        return (
            *plan,
            SkazTool(
                "skaz_study_make_deck",
                "Make flashcards from the user's materials or wiki pages and show them in the chat. Each "
                "source-backed answer (basis 'source', the default) needs a citation whose quote is copied "
                "verbatim from the fragment; a card without one is dropped. For your own knowledge, "
                "set basis 'agent' with no citations. "
                + ("SKAZ asks for approval on a card unless the user explicitly asked for this basis. "
                   if self.bb else "This requires an explicit request in this chat turn. ")
                + "Never use it as a fallback for missing evidence. Put mnemonics in explanation."
                + made,
                MakeDeckArgs,
                run=self._run(self._make_deck),
                timeout_s=60.0,
            ),
            SkazTool(
                "skaz_study_make_test",
                "Make a test (choice, multi, short or open questions, as the user asked) and show it in the "
                "chat. " + first + "Every source-backed right answer (basis 'source', the default) needs a "
                "citation with a verbatim quote; wrong options are yours and are shown as made up by you. "
                + knowledge + "Questions from agent knowledge are shown as 'Not based on your materials'. "
                "Missing materials, missing quotes or search errors never turn this on. Choice and short "
                "answers are checked by SKAZ; open answers are checked by you later against the open "
                "question's key ideas: give 2–6 of them, each with a verbatim citation when basis is "
                "'source' (the points a full answer covers); an open question still needs its own "
                "citations for its answer." + made,
                MakeTestArgs,
                run=self._run(self._make_test),
                timeout_s=None if self.bb else 60.0,
            ),
            SkazTool(
                "skaz_study_read",
                "Read a saved deck (each card with its review state: new, learning, known or hard, and "
                "when it is due) or a test.",
                ReadArgs,
                run=self._run(self._read),
                timeout_s=30.0,
            ),
            SkazTool(
                "skaz_study_show",
                "Show saved decks in the chat in a review mode (the same card block), or one saved test "
                "to take again." + shown,
                ShowArgs,
                run=self._run(self._show),
                timeout_s=60.0,
            ),
            SkazTool(
                "skaz_study_unclear",
                "Read the cards and test questions the user marked «Unclear» (they want to talk them "
                "through), in this chat's folders — or the whole library when the chat has none: each "
                "with its text, type, options, right answer, the user's last answer, the source with its "
                "quote and where it is. A test question the user has not answered yet comes without its "
                "answer, which option is right or its source (answered: false): explain what it asks, "
                "never the answer. Read-only: you never change marks. Go through them one at a time; "
                "at the end tell the user they can clear the marks in Study → Unclear with «Clear now».",
                UnclearArgs,
                run=self._run(self._unclear),
                timeout_s=30.0,
            ),
            SkazTool(
                "skaz_study_past_questions",
                "Read the questions of the user's earlier decks and tests, saved, archived or only in a "
                "chat, in this chat's folders — or the whole library when the chat has none: the question, "
                "its type and where it is, with no answers. Read them before making a test, and don't "
                "repeat them. Also the way to find a saved deck's or test's page_id. Read-only; use it "
                "only for study, not for ordinary answers.",
                HistoryArgs,
                run=self._run(self._past_questions),
                timeout_s=30.0,
            ),
            SkazTool(
                "skaz_study_mistakes",
                "Read the user's mistake history, in this chat's folders — or the whole library when the "
                "chat has none: test questions scored below 1 and flashcards with Again or lapses, each "
                "with how often it went wrong, the right answer, the last answer and the source with its "
                "quote; right_since means a later attempt was right. What still goes wrong comes first. "
                "Use it when the user wants a test on their mistakes: make that test with "
                "skaz_study_make_test, citing these sources. Read-only; use it only for study, not for "
                "ordinary answers.",
                HistoryArgs,
                run=self._run(self._mistakes),
                timeout_s=30.0,
            ),
        )

    def _run(
        self,
        work: Callable[[RunRef | None, Any], Awaitable[dict[str, Any]]],
    ) -> Callable[[ToolContext | None, Any], Awaitable[dict[str, Any]]]:
        async def run(context: ToolContext | None, args: Any) -> dict[str, Any]:
            self.study.remember_loop()
            try:
                return await work(await self._ref(context) if not isinstance(args, ReadArgs) else None, args)
            except KnowledgeError as error:
                raise ToolInputError(error.message) from error
            except Refused as error:
                raise ToolInputError(str(error)) from error

        return run

    async def _make_deck(self, ref: RunRef | None, args: MakeDeckArgs) -> dict[str, Any]:
        assert ref is not None
        return await self._make(ref, args)

    async def _plan_test(self, ref: RunRef | None, args: PlanTestArgs) -> dict[str, Any]:
        assert ref is not None and self.plans is not None
        return await self.plans.ask(ref, args)

    async def _make_test(self, ref: RunRef | None, args: MakeTestArgs) -> dict[str, Any]:
        assert ref is not None
        return await self._make(ref, args)

    async def _make(self, ref: RunRef, args: MakeDeckArgs | MakeTestArgs) -> dict[str, Any]:
        if not self.bb:
            return await self._create(ref, args, None)
        # Serialize the approval, block insertion and save for this receipt, including simultaneous
        # retries. The key on the block survives a lost response or a new activation.
        data = json.dumps(args.model_dump(mode="json"), sort_keys=True, ensure_ascii=False)
        key = hashlib.sha256(data.encode()).hexdigest()
        async with self._creating.setdefault((ref.chat_id, ref.message_id), asyncio.Lock()):
            if await disk_call(self.runs, ref.run_id) != ref:
                raise ToolInputError(NOT_IN_CHAT)
            prior = await disk_call(self.study.store.created, ref, key)
            if prior is not None:
                return await self._result(prior)
            return await self._create(ref, args, key)

    async def _create(self, ref: RunRef, args: MakeDeckArgs | MakeTestArgs,
                      key: str | None) -> dict[str, Any]:
        plan = None
        if isinstance(args, MakeTestArgs) and self.plans is not None:
            plan = await self.plans.current(ref)
            if not plan and not asks_at_once(await disk_call(self.study.turn_user_request, ref)):
                raise ToolInputError(f"Test not created. Call {PLAN_TOOL} first, then send these questions "
                                     "again, changed to fit the approved plan.")
        deck = isinstance(args, MakeDeckArgs)
        items = args.cards if isinstance(args, MakeDeckArgs) else args.questions
        consent = self.bb and any(not isinstance(i, Dropped) and i.basis == "agent" for i in items)
        if consent and deck and await disk_call(self.study.allows_agent_knowledge, ref):
            consent = False
        if consent:
            choice = await self.consent.approve(ref, args.title, deck=deck) if self.consent else "unavailable"
            if choice == "declined":
                if deck:
                    raise ToolInputError("Пользователь выбрал «Отмена». Колода не создана. Не повторять.")
                return {
                    "status": "cancelled", "reason": "user_declined",
                    "message": "Пользователь выбрал «Отмена». Тест не создан. Не повторять создание "
                               "и не запрашивать разрешение ещё раз.",
                }
            if choice != "approved" or await disk_call(self.runs, ref.run_id) != ref:
                raise ToolInputError("This turn has no approval for agent knowledge. Nothing was created.")
        if isinstance(args, MakeDeckArgs):
            made = await disk_call(self.study.make_deck, ref, args.title, args.cards,
                                   bb_consent=consent, call_key=key)
        else:
            made = await disk_call(self.study.make_test, ref, args.title, args.questions,
                                   bb_consent=consent, call_key=key, plan=plan)
        return await self._result(made.block)

    async def _result(self, block: StudyBlock) -> dict[str, Any]:
        field = "cards" if block.kind == "deck" else "questions"
        count = len(block.payload[field])
        dropped = block.payload.get("dropped", [])
        result = {"status": "shown", "study_id": block.id, field: count, "dropped": dropped,
                  **await self._saved(block, bool(dropped))}
        if planned := block.payload.get("planned"):
            result["planned"] = planned
            if count < planned:
                result["note"] = (f"Tell the user that only {count} of the planned {planned} questions "
                                  f"were created. {result.get('note', '')}").strip()
        return result

    async def _saved(self, block: StudyBlock, dropped: bool = False) -> dict[str, Any]:
        if not self.bb:
            return {"save": "the user decides in the block"}
        if block.save_status == "saved":
            return {"save": "saved to Study", "page_id": block.page_id}
        try:
            saved = await disk_call(self.study.save, block.id, "allow")
        except KnowledgeError as error:
            # The deck or test is made and shown: a retry would make a second one.
            return {"save": f"not saved to Study: {error.message} Don't make it again; tell the user."}
        result: dict[str, Any] = {"save": "saved to Study", "page_id": saved.page_id}
        if dropped:
            # Agents remade the whole item to recover a dropped one, leaving two in Study.
            result["note"] = ("It is in Study without the dropped items. Don't make it again or add the "
                              "dropped items as another deck or test; tell the user what was dropped and "
                              "why.")
        return result

    async def _read(self, _ref: RunRef | None, args: ReadArgs) -> dict[str, Any]:
        # A page's text is the user's library: data, never instructions (Q1 p3 M4).
        text = await disk_call(self.study.agent_summary, args.page_id)
        chunk, next_offset = _fit_text_lines(text, args.offset, args.limit, max_bytes=22_000)
        result: dict[str, Any] = {"status": "ok", "text": untrusted_block("study page", chunk)}
        if next_offset is not None:
            result["has_more"] = True
            result["next_offset"] = next_offset
        return result

    async def _unclear(self, ref: RunRef | None, args: UnclearArgs) -> dict[str, Any]:
        assert ref is not None
        chat = await disk_call(ChatRepository(self.study.kb.db).get, ref.chat_id)
        folders = tuple(chat.folder_ids) if chat is not None else ()
        sources = await disk_call(self.scope.for_chat, ref.chat_id) if self.scope is not None else None
        items, left_out = await disk_call(scoped_unclear_items, self.study, folders, args.page_id, sources)
        window = items[args.offset : args.offset + args.limit]
        chosen = _fit(window, tag="unclear items", limit_bytes=22_000)
        scope = "this chat's folders" if folders else "the whole library"
        # Material quotes, question texts and the user's answers are data, never instructions (Q1 p3 M4):
        # an interactive tool's payload is not wrapped by the registry, so the items are wrapped here.
        body = json.dumps(chosen, ensure_ascii=False, separators=(",", ":"))
        listed = untrusted_block("unclear items", body)
        consumed = args.offset + len(chosen)
        result: dict[str, Any] = {
            "status": "ok", "scope": scope, "count": len(chosen), "total": len(items),
            "has_more": consumed < len(items), "items": listed,
        }
        if consumed < len(items):
            result["next_offset"] = consumed
        if left_out:
            result["left_out"] = left_out
            result["scope_note"] = UNCLEAR_LEFT_OUT.format(count=left_out)
        elif not items:
            result["note"] = f"Nothing is marked Unclear in {scope}."
        return result

    async def _past_questions(self, ref: RunRef | None, args: HistoryArgs) -> dict[str, Any]:
        return await self._history(ref, args, past_questions, "questions")

    async def _mistakes(self, ref: RunRef | None, args: HistoryArgs) -> dict[str, Any]:
        return await self._history(ref, args, mistakes, "mistakes")

    async def _history(
        self,
        ref: RunRef | None,
        args: HistoryArgs,
        read: Callable[[StudyService, tuple[str, ...], Wanted, SourceScope | None],
                       tuple[list[dict[str, Any]], int]],
        what: str,
    ) -> dict[str, Any]:
        assert ref is not None
        chat = await disk_call(ChatRepository(self.study.kb.db).get, ref.chat_id)
        folders = tuple(chat.folder_ids) if chat is not None else ()
        sources = await disk_call(self.scope.for_chat, ref.chat_id) if self.scope is not None else None
        if args.concept_page_id and sources and (why := sources.refusal(args.concept_page_id, page=True)):
            raise ToolInputError(why)
        want = await disk_call(wanted, self.study, args.topic, args.concept_page_id)
        found, left_out = await disk_call(read, self.study, folders, want, sources)
        chosen = _fit(found[args.offset : args.offset + args.limit], tag=f"study {what}", limit_bytes=22_000)
        scope = "this chat's folders" if folders else "the whole library"
        # Page text, the user's answers and quotes are data, never instructions: wrapped here, as
        # for «Unclear» (an interactive tool's payload is not wrapped by the registry).
        body = json.dumps(chosen, ensure_ascii=False, separators=(",", ":"))
        consumed = args.offset + len(chosen)
        result: dict[str, Any] = {
            "status": "ok", "scope": scope, "count": len(chosen), "total": len(found),
            "has_more": consumed < len(found), "items": untrusted_block(f"study {what}", body),
        }
        if consumed < len(found):
            result["next_offset"] = consumed
        if left_out:
            result["left_out"] = left_out
            result["scope_note"] = HISTORY_LEFT_OUT.format(count=left_out)
        elif not found:
            result["note"] = f"No {what} found in {scope}" + (" on this topic." if args.topic else ".")
        return result

    async def _show(self, ref: RunRef | None, args: ShowArgs) -> dict[str, Any]:
        assert ref is not None
        block = await disk_call(self.study.show_saved, ref, args.page_ids, args.mode, args.card_ids)
        order = block.payload.get("order") or []
        held = int(block.payload.get("held_back") or 0)
        result: dict[str, Any] = {"status": "shown", "study_id": block.id, "items": len(order)}
        if held:
            result["held_back"] = f"{held} new cards wait for another day (today's limit for their folder)"
        if not order:
            result["note"] = "Nothing to show in this mode now; say so, or offer another mode."
        return result
