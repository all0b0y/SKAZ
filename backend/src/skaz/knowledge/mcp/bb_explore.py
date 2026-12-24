"""The two agents of Explore in BB chats: what each may use, and what its turn tells it about topics.

The specialist of a topic reads the library, every topic and the papers, and writes only its own dossier. It
knows facts about the user, not their other conversations. The main agent reads topics, the library and
earlier chats, and changes nothing. Neither has the web, connected apps, files, skills or wiki edits.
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
from ..errors import NotFound
from ..explore.agent_tools import READ_TOOLS, TOPIC_NOTE, note_line, paper_line, topic_line
from ..explore.topic_rules import live_topic
from ..memory.recall import AGAIN_AFTER, turns_before
from ..service import KnowledgeService
from .bb_models import BbCompose, BindingScope, ExploreSources, TopicSources

if TYPE_CHECKING:
    from ..explore.topics import TopicDesk

_SCOPE: TypeAdapter[BindingScope] = TypeAdapter(BindingScope)
#: Canvases and other answer blocks come to Explore together with its own screen for them.
LIBRARY_TOOLS = frozenset(TOOL_NAMES) - {"skaz_answer_blocks"}
SPECIALIST_TOOLS = LIBRARY_TOOLS | READ_TOOLS | {TOPIC_NOTE}
MAIN_TOOLS = LIBRARY_TOOLS | READ_TOOLS
#: How much of a topic a turn carries. The rest is one call away.
TURN_PAPERS = 12
TURN_TOPICS = 20
KEPT_CHATS = 256

_SPECIALIST = "The topic of this conversation, as SKAZ keeps it now."
_MAIN = "The user's topics, as SKAZ keeps them now."
_OPEN = "The user has this paper open beside the conversation. \"It\" and \"this paper\" mean this one."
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

    def __init__(self, desk: TopicDesk) -> None:
        self.desk = desk
        self._lock = threading.Lock()
        #: chat id → (what was sent, with which message).
        self._sent: OrderedDict[str, tuple[str, str]] = OrderedDict()

    def block(self, request: BbCompose) -> str:
        scope = explore_scope(self.desk.kb, request.chat_id)
        if scope is None:
            return ""
        try:
            header, body = self._topic(scope.topic_id) if isinstance(scope, TopicSources) else self._topics()
        except NotFound:
            return ""
        return "\n\n".join(filter(None, (self._kept(request, scope, header, body), self._open(request))))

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

    def _open(self, request: BbCompose) -> str:
        """The paper on the screen goes with every message: it changes without a word in the chat."""
        work_id = request.input.context.open_paper_id
        found = self.desk.store.paper(work_id) if work_id else None
        if found is None:
            return ""
        view = self.desk.funnel.finding_views([found[0]])[0]
        return f"{_OPEN}\n{untrusted_block('open paper', json.dumps(paper_line(view), ensure_ascii=False))}"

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
        body = {
            **_steady(topic_line(page.topic)), "dossier": [note_line(note) for note in page.notes],
            "papers_waiting": [paper_line(paper) for paper in waiting[:TURN_PAPERS]],
            "papers_waiting_total": len(waiting),
            "other_topics": [{"topic_id": topic.id, "title": topic.title} for topic in others[:TURN_TOPICS]],
        }
        return _SPECIALIST, body

    def _topics(self) -> tuple[str, dict[str, Any]]:
        topics = self.desk.store.topics(archived=False)
        return _MAIN, {"topics": [_steady(topic_line(topic)) for topic in topics[:TURN_TOPICS]],
                       "total": len(topics)}


def _steady(line: dict[str, Any]) -> dict[str, Any]:
    """Without what every message of the conversation itself changes."""
    return {key: value for key, value in line.items() if key != "user_last_wrote"}
