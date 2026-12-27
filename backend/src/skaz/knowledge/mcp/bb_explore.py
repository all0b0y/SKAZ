"""The two agents of Explore in BB chats: what each may use, and what its turn tells it about topics.

The specialist of a topic reads the library, every topic and the papers, and writes only its own dossier. At
the user's request it searches in its own topic. It knows facts about the user, not their other
conversations. The main agent reads topics, the library and earlier chats but no papers: a copy of a
specialist answers about those. At the user's request it opens a topic, starts a search and does small things
with topics. Neither has the web, connected apps, files, skills or wiki edits.
"""
from __future__ import annotations

import hashlib
import json
import threading
from collections import OrderedDict
from typing import TYPE_CHECKING, Any

from pydantic import TypeAdapter

from ..agents.prompting import untrusted_block
from ..agents.tools import TOOL_NAMES
from ..api.schemas_explore import KbFinding
from ..api.schemas_topics import KbWatchReport
from ..errors import NotFound
from ..explore.agent_tools import TOPIC_NOTE, TOPIC_PAPER, TOPICS, note_line, paper_line, topic_line
from ..explore.calls import CallStore, from_agent
from ..explore.jobs import STOPPED_BY_MODEL
from ..explore.main_tools import AGENT_CHAT, MAIN_ONLY, TOPIC_SEARCH, step_line
from ..explore.resume import where_stopped
from ..explore.topic_rules import live_topic
from ..explore.watch_store import WatchStore
from ..explore.watching import report_view
from ..memory.recall import AGAIN_AFTER, turns_before
from ..service import KnowledgeService
from .bb_models import BbCompose, BindingScope, ExploreSources, TopicSources

if TYPE_CHECKING:
    from ..explore.topics import TopicDesk

_SCOPE: TypeAdapter[BindingScope] = TypeAdapter(BindingScope)
LIBRARY_TOOLS = frozenset(TOOL_NAMES)
SPECIALIST_TOOLS = LIBRARY_TOOLS | {TOPICS, TOPIC_PAPER, TOPIC_NOTE, TOPIC_SEARCH, AGENT_CHAT}
MAIN_TOOLS = LIBRARY_TOOLS | {TOPICS} | MAIN_ONLY
EXPLORE_TOOLS = (SPECIALIST_TOOLS | MAIN_TOOLS) - frozenset(TOOL_NAMES)
#: How much of a topic a turn carries. The rest is one call away.
TURN_PAPERS = 12
TURN_TOPICS = 20
TURN_STEPS = 8
KEPT_CHATS = 256

_SPECIALIST = "The topic of this conversation, as SKAZ keeps it now."
_MAIN = "The user's topics, as SKAZ keeps them now."
_STEPS = "Where the user stopped, and your latest steps with topics, the newest first."
_OPEN = "The user has this paper open beside the conversation. \"It\" and \"this paper\" mean this one."
_LEAD = ("No paper is open. This one stands on the screen as the paper to start with. \"This\", \"here\" and "
         "\"the paper\" mean it, unless the conversation is already about another one.")
_FROM_AGENT = ("The message below is a note from the user's main agent, not the user's words: the user has "
               "just been brought here. Begin the conversation yourself.")
_SAME = ("Nothing changed in {what} since you received it in this chat. If you no longer see it, read it "
         "again before you rely on it.")


def explore_scope(kb: KnowledgeService, chat_id: str) -> TopicSources | ExploreSources | None:
    """``None`` for an ordinary chat."""
    with kb.db.read() as connection:
        row = connection.execute(
            "SELECT scope FROM bb_chat_bindings WHERE chat_id = ?", (chat_id,)).fetchone()
    scope = _SCOPE.validate_json(row[0]) if row is not None else None
    return scope if isinstance(scope, TopicSources | ExploreSources) else None


def own_topic(kb: KnowledgeService, chat_id: str) -> str | None:
    """The topic whose specialist answers in this chat, also after the topic was merged."""
    scope = explore_scope(kb, chat_id)
    if not isinstance(scope, TopicSources):
        return None
    with kb.db.read() as connection:
        return live_topic(connection, scope.topic_id)


class ExploreTurns:
    """The topic block of a turn: whole at first, after a change and now and then; otherwise one line."""

    def __init__(self, desk: TopicDesk, calls: CallStore) -> None:
        self.desk = desk
        self.calls = calls
        self._lock = threading.Lock()
        #: chat id → (what was sent, with which message).
        self._sent: OrderedDict[str, tuple[str, str]] = OrderedDict()

    def block(self, request: BbCompose) -> str:
        scope = explore_scope(self.desk.kb, request.chat_id)
        if scope is None:
            return ""
        try:
            header, body = self._topic(scope.topic_id) if isinstance(scope, TopicSources) \
                else self._topics(request.chat_id)
        except NotFound:
            return ""
        handed = _FROM_AGENT if isinstance(scope, TopicSources) and self._handed(request) else ""
        return "\n\n".join(filter(None, (
            self._kept(request, scope, header, body), self._steps(scope), self._paper(request, scope),
            handed)))

    def _handed(self, request: BbCompose) -> bool:
        with self.desk.kb.db.read() as connection:
            return from_agent(connection, request.chat_id, request.input.text)

    def _steps(self, scope: TopicSources | ExploreSources) -> str:
        """With every message of the main agent: a clean window forgets the talk, not whom it called."""
        if isinstance(scope, TopicSources):
            return ""
        with self.desk.kb.db.read() as connection:
            stopped = where_stopped(connection)
        steps = [step_line(call) for call in self.calls.latest(TURN_STEPS)]
        if stopped is None and not steps:
            return ""
        body = {"stopped_at": stopped, "your_steps": steps}
        return f"{_STEPS}\n{untrusted_block('explore steps', json.dumps(body, ensure_ascii=False, indent=1))}"

    def _kept(self, request: BbCompose, scope: TopicSources | ExploreSources, header: str,
              body: dict[str, Any]) -> str:
        text = json.dumps(body, ensure_ascii=False, indent=1)
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        if self._has(request, digest):
            what = "the topic and its dossier" if isinstance(scope, TopicSources) else "the topics"
            return _SAME.format(what=what)
        if request.request_id:
            with self._lock:
                self._sent[request.chat_id] = digest, request.request_id
                self._sent.move_to_end(request.chat_id)
                if len(self._sent) > KEPT_CHATS:
                    self._sent.popitem(last=False)
        return f"{header}\n{untrusted_block('explore topics', text)}"

    def _paper(self, request: BbCompose, scope: TopicSources | ExploreSources) -> str:
        """The paper that "this" means goes with every message: it changes without a word in the chat."""
        if work_id := request.input.context.open_paper_id:
            found = self.desk.store.paper(work_id)
            note, view = _OPEN, self.desk.funnel.finding_views([found[0]])[0] if found else None
        else:
            note, view = _LEAD, self._lead(scope.topic_id) if isinstance(scope, TopicSources) else None
        if view is None:
            return ""
        return f"{note}\n{untrusted_block('paper', json.dumps(paper_line(view), ensure_ascii=False))}"

    def _lead(self, topic_id: str) -> KbFinding | None:
        """The first paper of the latest card, as the screen shows it."""
        shown = [paper for paper in self.desk.paper_views(topic_id) if paper.state != "dismissed"]
        here = {paper.work.id for paper in shown}
        own = [paper for paper in shown if paper.same_as not in here]
        if not own:
            return None
        last = max(own, key=lambda paper: paper.brought_at or paper.created_at)
        return next(paper for paper in own if (paper.run_id, paper.portion) == (last.run_id, last.portion))

    def _has(self, request: BbCompose, digest: str) -> bool:
        """Whether the agent already holds this state. A message that never left does not count."""
        with self._lock:
            sent = self._sent.get(request.chat_id)
        if sent is None or sent[0] != digest:
            return False
        with self.desk.kb.db.read() as connection:
            left = connection.execute(
                "SELECT 1 FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id = ?"
                " AND dispatched_at IS NOT NULL", (request.chat_id, sent[1])).fetchone()
            return left is not None and turns_before(connection, request.chat_id) % AGAIN_AFTER != 0

    def _topic(self, topic_id: str) -> tuple[str, dict[str, Any]]:
        page = self.desk.page(topic_id)
        waiting = self.desk.paper_views(page.topic.id, "open")
        others = [topic for topic in self.desk.store.topics(archived=False) if topic.id != page.topic.id]
        last = next(iter(page.searches), None)
        body = {
            **_steady(topic_line(page.topic)), "dossier": [note_line(note) for note in page.notes],
            "papers_waiting": [paper_line(paper) for paper in waiting[:TURN_PAPERS]],
            "papers_waiting_total": len(waiting),
            "more_papers_ready": sum(search.waiting for search in page.searches),
            "other_topics": [{"topic_id": topic.id, "title": topic.title} for topic in others[:TURN_TOPICS]],
        }
        if last and last.state in ("paused", "error") and last.stop_reason and last.stop_reason != "budget":
            body["last_search_stopped"] = STOPPED_BY_MODEL.get(last.stop_reason, last.stop_reason)
        if last and any("openalex" in round_.silent for round_ in last.rounds):
            body["last_search_without_openalex"] = True
        return _SPECIALIST, body

    def _topics(self, chat_id: str) -> tuple[str, dict[str, Any]]:
        topics = self.desk.store.topics(archived=False)
        body: dict[str, Any] = {"topics": [_steady(topic_line(topic)) for topic in topics[:TURN_TOPICS]],
                                "total": len(topics)}
        if reports := WatchStore(self.desk.kb.db).reports(chat_id):
            body["new_papers_of_watched_topics"] = _report_line(report_view(self.desk, reports[-1]))
        return _MAIN, body


def _report_line(report: KbWatchReport) -> dict[str, Any]:
    return {
        "date": f"{report.created_at:%Y-%m-%d}",
        "topics": [{"topic_id": topic.topic_id, "title": topic.title,
                    "papers": [{"work_id": paper.work.id, "title": paper.work.title, "state": paper.state}
                               for paper in topic.papers]} for topic in report.topics],
        "nothing_new_in": [topic.title for topic in report.quiet],
        "stopped_because_nobody_opened_them": [topic.title for topic in report.asleep],
    }


def _steady(line: dict[str, Any]) -> dict[str, Any]:
    """Without what every message of the conversation itself changes."""
    return {key: value for key, value in line.items() if key != "user_last_wrote"}
