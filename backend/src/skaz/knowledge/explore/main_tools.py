"""What the agents of Explore do at the user's request.

The main agent asks a copy of a specialist, takes the user to a topic and does small things with topics. It
reads no papers: its calls are all it knows later about a topic besides the dossier. A specialist searches in
its own topic and, when asked, looks once into the conversation with the main agent. Every call is a step in
``explore_calls`` and a line on the screen. An action needs the user's own words from the message being
answered, and can be undone.
"""
from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import TYPE_CHECKING, Any, Literal, Self

from pydantic import Field, model_validator

from ...native_io import disk_call
from ..agents.tools import SkazTool, ToolContext, ToolInputError, _Args
from ..api.contract_routes import ContractFailure
from ..api.schemas_calls import NOTE_TO_SPECIALIST_CHARS, KbCallAnswer
from ..api.schemas_science import SCIENCE_TOPIC_CHARS
from ..errors import KnowledgeError
from .actions import AgentActions
from .calls import Call
from .own_request import own_request
from .which_topic import marks, names, rivals

if TYPE_CHECKING:
    from ..permissions.store import RunRef

ASK_SPECIALIST = "skaz_ask_specialist"
OPEN_TOPIC = "skaz_open_topic"
TOPIC_ACTION = "skaz_topic_action"
TOPIC_SEARCH = "skaz_topic_search"
AGENT_CHAT = "skaz_agent_chat"
MAIN_ONLY = frozenset({ASK_SPECIALIST, OPEN_TOPIC, TOPIC_ACTION})

#: Copies asked for one message: a comparison of a few topics, never a tour through all of them.
ASKS_A_MESSAGE = 4
#: From this question in a row to one topic it is better to go there.
SUGGEST_GOING = 3
#: One look of a specialist into the main conversation.
LOOK_BACK = 8
LOOK_CHARS = 1_500
_ASK_TIMEOUT_S = 280.0
_SIDE_BY_SIDE_S = 0.4

_Request = Field(min_length=2, max_length=500,
                 description="The user's own words from the message you are answering that ask for exactly "
                             "this, copied character for character.")


class AskSpecialistArgs(_Args):
    topic_id: str = Field(min_length=1, max_length=128)
    question: str = Field(min_length=3, max_length=1_000, description=(
        "One question that stands on its own, in the user's language: the copy does not see this "
        "conversation. Only what the user wants to know: the screen names the papers and says what was "
        "read."))
    work_ids: list[str] = Field(default_factory=list, max_length=4, description=(
        "Papers the question is about, when you know their work_id. They are read in full when possible."))


class OpenTopicArgs(_Args):
    topic_id: str = Field(min_length=1, max_length=128)
    note: str = Field(min_length=3, max_length=NOTE_TO_SPECIALIST_CHARS, description=(
        "For the specialist, in the user's language: what the user wants there, one or two sentences. The "
        "user sees and can correct it. Never retell this conversation."))
    request: str | None = Field(default=None, min_length=2, max_length=500, description=(
        "The user's own words from the message you are answering that ask to go there, copied character for "
        "character: the topic opens at once. Omit when it is only a suggestion: the user gets a button."))
    others: list[str] = Field(default_factory=list, max_length=2,
                              description="Without request: other topics they may have meant.")


class TopicActionArgs(_Args):
    action: Literal["search", "next_papers", "correct_search", "add_paper", "pin", "unpin", "archive",
                    "restore", "watch", "unwatch"]
    request: str = _Request
    topic_id: str | None = Field(default=None, min_length=1, max_length=128, description=(
        "The topic. For search: omit it to start a new topic. For correct_search: omit it when one search "
        "runs."))
    query: str | None = Field(default=None, min_length=2, max_length=SCIENCE_TOPIC_CHARS, description=(
        "search: what to look for, a short phrase in the user's language. It becomes the name of a new "
        "topic. correct_search: what the user wants changed, in their words."))
    work_id: str | None = Field(default=None, min_length=1, max_length=128,
                                description="add_paper: which one.")
    every: Literal["week", "day"] = Field(default="week", description=(
        "watch: how often to look for new papers. day only when the user says so."))

    @model_validator(mode="after")
    def complete(self) -> Self:
        if self.action in ("search", "correct_search"):
            if not self.query:
                raise ValueError("Give query: what to look for, or what to change.")
        elif self.action == "add_paper":
            if not self.work_id:
                raise ValueError("Give work_id of the paper from skaz_topics.")
        elif not self.topic_id:
            raise ValueError("Give topic_id.")
        return self


class TopicSearchArgs(_Args):
    """The topic is not named: a specialist searches only in its own."""

    action: Literal["search", "next_papers", "correct_search"]
    request: str = _Request
    query: str | None = Field(default=None, min_length=2, max_length=SCIENCE_TOPIC_CHARS, description=(
        "search: what to look for, a short phrase in the user's language that is clear without this "
        "conversation. correct_search: what the user wants changed, in their words."))

    @model_validator(mode="after")
    def complete(self) -> Self:
        if self.action != "next_papers" and not self.query:
            raise ValueError("Give query: what to look for, or what to change.")
        return self


class AgentChatArgs(_Args):
    request: str = _Request


def step_line(call: Call) -> dict[str, Any]:
    """A step as the main agent remembers it: whom, what and what came back."""
    line: dict[str, Any] = {"step": call.kind, "topic": call.title, "when": call.created_at[:16]}
    if call.topic_id:
        line["topic_id"] = call.topic_id
    if call.kind == "ask":
        line["asked"] = call.text[:300]
        if call.answer is not None:
            said = " ".join([*(one.text for one in call.answer.from_papers), call.answer.conclusion])
            line["came_back"] = said.strip()[:400] or call.answer.missing[:400]
        if call.details.get("saved"):
            line["kept_in_the_dossier"] = True
    elif call.kind == "search":
        act = call.details.get("act")
        line["step"] = {"next": "next papers", "correct": "corrected the search"}.get(act or "", "search")
        if call.text:
            line["correction" if act == "correct" else "looked_for"] = call.text[:200]
    elif call.kind == "watch":
        line["every"] = call.details.get("every")
    elif call.kind == "add":
        line["paper"] = (call.details.get("paper") or {}).get("title")
    if call.state != "done":
        line["state"] = call.state
    return line


def _answer_line(answer: KbCallAnswer) -> dict[str, Any]:
    return {
        "from_the_papers": [{"text": one.text, "paper": one.paper.title, "work_id": one.paper.work_id,
                             "passage_found": one.checked} for one in answer.from_papers],
        "conclusion": answer.conclusion, "missing": answer.missing,
        "read": [{
            "paper": one.paper.title,
            "what": "part of the full text" if one.part else "full text" if one.full_text else "abstract",
        } for one in answer.read],
    }


def _query_key(query: str | None) -> str:
    return " ".join((query or "").casefold().split())


class MainTools:
    def __init__(self, actions: AgentActions, turn: Callable[[str], RunRef | None],
                 message: Callable[[RunRef], str | None], own_topic: Callable[[str], str | None]) -> None:
        self.actions = actions
        #: run id → the message being answered.
        self._turn = turn
        self._message = message
        self._own_topic = own_topic
        #: Messages whose words name another topic too, and whether that was said about a question.
        self._told: set[tuple[str, bool]] = set()
        # A parallel call can arrive before the first one is visible in the message's history.
        self._starting: set[tuple[str, str, str | None, str]] = set()

    def tools(self) -> tuple[SkazTool, ...]:
        return (
            SkazTool(ASK_SPECIALIST, "Ask a temporary copy of a topic's specialist one question. It reads "
                     "the dossier and the papers, answers once and is gone; the topic stays as it is. The "
                     "user sees its answer as it is, above yours. For several topics call it once for each.",
                     AskSpecialistArgs, run=self._ask, timeout_s=_ASK_TIMEOUT_S, max_output_bytes=32_000,
                     untrusted_result=True, user_file=True),
            SkazTool(OPEN_TOPIC, "The way into a topic, where its specialist goes on. With request the "
                     "screen moves there at once and the specialist gets the note. Without it the user gets "
                     "a button.",
                     OpenTopicArgs, run=self._open, timeout_s=15.0),
            SkazTool(TOPIC_ACTION, "Do one thing the user asked for in this message: search the paper "
                     "catalogues (a new topic, or something else for one), show the next papers of a topic "
                     "(it searches wider by itself when none wait), correct a search that runs, add a paper "
                     "of a topic to Materials, pin, unpin, archive or restore a topic, watch it for new "
                     "papers or stop that. The user sees it with Undo.",
                     TopicActionArgs, run=self._act, timeout_s=90.0),
            SkazTool(TOPIC_SEARCH, "Search the paper catalogues for this topic, as the user asked in this "
                     "message: something new to look for, the next papers (it searches wider by itself when "
                     "none wait), or a correction of the search that runs. The user sees it with Undo.",
                     TopicSearchArgs, run=self._search, timeout_s=90.0),
            SkazTool(AGENT_CHAT, "The end of the user's latest conversation with the main agent of Explore. "
                     "Only when the user asks in this message to look there; the user sees that you looked.",
                     AgentChatArgs, run=self._peek, timeout_s=15.0, untrusted_result=True, user_file=True),
        )

    # -- who asks, and for what ------------------------------------------------------------------------

    async def _active(self, context: ToolContext | None) -> RunRef:
        ref = await disk_call(self._turn, context.run_id) if context is not None else None
        if ref is None:
            raise ToolInputError("Topics are not available in this chat.")
        return ref

    async def _asked(self, ref: RunRef, request: str, *, correction: bool = False) -> None:
        message = await disk_call(self._message, ref)
        if message is None:
            raise ToolInputError("The answer to this message is over.")
        if (reason := own_request(message, request, correction=correction)) is not None:
            raise ToolInputError(reason)
        if await disk_call(self.actions.calls.is_note, ref.chat_id, message):
            raise ToolInputError("This message is a note from the main agent, not the user's words. Offer "
                                 "it in words and wait for their answer.")

    async def _which(self, ref: RunRef, topic_id: str | None, request: str | None = None) -> None:
        """Whether the user's words name the topic the agent took. An action (with ``request``) on one of
        two topics that they name equally well is for the user to settle. A question goes out at once unless
        another topic is named better. Either is said once for a message, and then the agent decides."""
        told = (ref.message_id, request is None)
        if topic_id is None or told in self._told:
            return
        topics = await disk_call(names, self.actions.desk.store)
        chosen = next((topic for topic in topics if topic.id == topic_id), None)
        if chosen is None:
            return
        words = request
        if words is None or not marks(words, chosen.about):
            words = await disk_call(self._message, ref)
        others = rivals(words or "", chosen, topics, better=request is None)
        if not others:
            return
        if request is None:
            # A comparison asks several topics at once: the question to the other one may be on its way.
            await asyncio.sleep(_SIDE_BY_SIDE_S)
            asked = {step.topic_id for step in await self._steps(ref) if step.kind == "ask"}
            if any(topic.id in asked for topic in others):
                return
        self._told.add(told)
        named = ", ".join(f"“{topic.title}” ({topic.id})" for topic in others[:3])
        if request is None:
            raise ToolInputError(
                f"Nobody was asked yet: the user's words name another topic better: {named}. Ask that one. "
                f"If they do mean “{chosen.title}”, call this again as it is.")
        raise ToolInputError(
            f"Nothing was done: the user's words fit “{chosen.title}” and just as well {named}. Unless they "
            "have said which one, ask now with skaz_ask_user, then call this again with their choice.")

    async def _own(self, ref: RunRef) -> str:
        topic_id = await disk_call(self._own_topic, ref.chat_id)
        if topic_id is None:
            raise ToolInputError("Only the specialist of a topic can do this.")
        return topic_id

    async def _steps(self, ref: RunRef) -> list[Call]:
        return await disk_call(self.actions.calls.of_message, ref.chat_id, ref.message_id)

    # -- the tools -------------------------------------------------------------------------------------

    async def _ask(self, context: ToolContext | None, args: AskSpecialistArgs) -> dict[str, Any]:
        ref = await self._active(context)
        if sum(1 for step in await self._steps(ref) if step.kind == "ask") >= ASKS_A_MESSAGE:
            raise ToolInputError(
                f"At most {ASKS_A_MESSAGE} questions for one message. Answer with what you have.")
        await self._which(ref, args.topic_id)
        try:
            # Nothing else limits a tool that waits for an agent, and a copy may never answer.
            async with asyncio.timeout(_ASK_TIMEOUT_S):
                call = await self.actions.ask(ref, args.topic_id, args.question, args.work_ids)
        except TimeoutError as error:
            raise ToolInputError("The specialist took too long and was stopped. Tell the user so.") from error
        except KnowledgeError as error:
            raise ToolInputError(
                f"The specialist did not answer: {error.message} Tell the user so.") from error
        assert call.answer is not None
        result = {"status": "answered", "topic": call.title, **_answer_line(call.answer),
                  "note": "The user has this answer on the screen. Do not repeat it: one short sentence, or "
                          "a comparison when you asked several topics."}
        if (not args.work_ids and not any(item.full_text or item.part for item in call.answer.read)
                and await disk_call(self.actions.copies.needs_work_ids, args.topic_id, args.question)):
            result["note"] += (" No paper was identified for full reading. Find the paper in skaz_topics "
                               "and ask again with its work_id in work_ids.")
        if int(call.details.get("in_a_row") or 0) >= SUGGEST_GOING:
            result["suggest"] = "Several questions in a row to this topic: suggest going there to discuss it."
        return result

    async def _open(self, context: ToolContext | None, args: OpenTopicArgs) -> dict[str, Any]:
        ref = await self._active(context)
        if args.request is not None:
            await self._asked(ref, args.request)
            await self._which(ref, args.topic_id, args.request)
        if any(step.kind == "open" for step in await self._steps(ref)):
            raise ToolInputError("The way into a topic is on the screen already. One is enough.")
        try:
            call = await self.actions.open(ref, args.topic_id, args.note, go=args.request is not None,
                                           others=args.others)
        except KnowledgeError as error:
            raise ToolInputError(error.message) from error
        if args.request is None:
            return {"status": "offered", "topic": call.title, "note": "The user has a button to go there."}
        return {"status": "opened", "topic": call.title,
                "note": "The screen goes to the topic now and its specialist begins. Finish with one short "
                        "sentence and do not discuss the topic here."}

    async def _act(self, context: ToolContext | None, args: TopicActionArgs) -> dict[str, Any]:
        ref = await self._active(context)
        await self._asked(ref, args.request, correction=args.action == "correct_search")
        await self._which(ref, args.topic_id, args.request)
        return await self._once(ref, args)

    async def _search(self, context: ToolContext | None, args: TopicSearchArgs) -> dict[str, Any]:
        ref = await self._active(context)
        await self._asked(ref, args.request, correction=args.action == "correct_search")
        return await self._once(ref, TopicActionArgs(
            action=args.action, request=args.request, topic_id=await self._own(ref), query=args.query))

    async def _once(self, ref: RunRef, args: TopicActionArgs) -> dict[str, Any]:
        key = None
        if args.action == "search":
            key = (ref.chat_id, ref.message_id, args.topic_id, _query_key(args.query))
            if key in self._starting:
                raise ToolInputError("This is done already for this message.")
            self._starting.add(key)
        try:
            if any(self._same(step, args) for step in await self._steps(ref)):
                raise ToolInputError("This is done already for this message.")
            call = await self._do(ref, args)
        except ContractFailure as error:
            raise ToolInputError(f"It did not work ({error.code}). Tell the user so.") from error
        except KnowledgeError as error:
            raise ToolInputError(error.message) from error
        finally:
            if key is not None:
                self._starting.discard(key)
        if call is None:
            return {"status": "unchanged", "note": "It is like that already. Nothing was done."}
        if call.state == "waiting":
            return {"status": "waiting", "note": "The paper catalogues are not allowed yet. The user has a "
                    "button for it on the screen; it starts by itself after that."}
        if call.state != "done":
            raise ToolInputError("It did not work. Tell the user so.")
        done: dict[str, Any] = {"status": "done", "topic": call.title, "undo": "on the screen"}
        if call.kind == "watch":
            done["note"] = ("SKAZ looks for new papers by itself while it is open and tells the user here. "
                            "The first ones come at the next check, not now.")
        if call.details.get("act") == "correct":
            done["note"] = ("Papers already shown stay on screen. The search checks the remaining papers "
                            "against the correction and reuses earlier wiki comparisons.")
        elif call.details.get("did") == "papers":
            done["note"] = "The next papers are on the screen."
        elif call.kind == "search":
            done["note"] = ("The search runs and shows its progress on the screen. Results are not here yet: "
                            "do not wait for them and do not promise any.")
        return done

    @staticmethod
    def _same(step: Call, args: TopicActionArgs) -> bool:
        if step.state in ("failed", "undone"):
            return False
        act = {"search": "start", "next_papers": "next", "correct_search": "correct"}.get(args.action)
        if act is not None:
            if act == "start" and _query_key(step.text) != _query_key(args.query):
                return False
            return (step.kind == "search" and step.details.get("act", "start") == act
                    and (args.topic_id is None or step.topic_id == args.topic_id))
        if args.action == "watch" and step.details.get("every") != args.every:
            return False
        if args.action == "add_paper":
            return step.kind == "add" and (step.details.get("paper") or {}).get("work_id") == args.work_id
        return step.kind == args.action and step.topic_id == args.topic_id

    async def _do(self, ref: RunRef, args: TopicActionArgs) -> Call | None:
        if args.action == "search":
            assert args.query is not None
            return await self.actions.search(ref, args.query, args.topic_id)
        if args.action == "correct_search":
            assert args.query is not None
            return await self.actions.correct_search(ref, args.query, args.topic_id)
        if args.action == "next_papers":
            assert args.topic_id is not None
            return await self.actions.next_papers(ref, args.topic_id)
        if args.action == "add_paper":
            assert args.work_id is not None
            return await self.actions.add_paper(ref, args.work_id)
        assert args.topic_id is not None
        if args.action in ("watch", "unwatch"):
            every = args.every if args.action == "watch" else None
            return await self.actions.watch(ref, args.topic_id, every)
        return await self.actions.change_topic(ref, args.action, args.topic_id)

    async def _peek(self, context: ToolContext | None, args: AgentChatArgs) -> dict[str, Any]:
        ref = await self._active(context)
        await self._asked(ref, args.request)
        topic_id = await self._own(ref)
        said = await disk_call(self.actions.look_back, LOOK_BACK)
        if not any(step.kind == "peek" for step in await self._steps(ref)):
            await disk_call(self.actions.looked, ref, topic_id)
        if not said:
            return {"status": "empty", "note": "There is no conversation with the main agent yet."}
        return {"status": "ok", "conversation": [
            {"when": one["asked_at"][:16], "user": one["question"][:LOOK_CHARS],
             "agent": (one["answer"] or "")[:LOOK_CHARS]} for one in said]}
