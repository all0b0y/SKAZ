"""The specialist of a topic and the main agent of Explore: their conversations, what they may use, what a
turn tells them, and the dossier the specialist keeps. The test plays the agents: no model is called."""
from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from skaz.knowledge.api.schemas_science import KbScienceText
from skaz.knowledge.api.schemas_topics import KbTopicMerge
from skaz.knowledge.chats import context
from skaz.knowledge.chats.explore_prompt import (
    EXPLORE_VERSION,
    explore_reply_check,
    explore_snapshot,
)
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.memory.recall import memory_block
from tests.knowledge.ingest_support import add_material
from tests.knowledge.test_b2_funnel import REAL_ABSTRACT, work
from tests.knowledge.test_fx3_explore_discuss import env as env
from tests.knowledge.test_fx3_explore_discuss import seed_finding

CONTROL = "/kb/internal/bb"
CLOSED = {
    "skaz_web_search": {"query": "x"}, "skaz_web_read": {"url": "https://example.com"},
    "skaz_science_search": {"query": "x"}, "skaz_mcp_list": {}, "skaz_mcp_call": {},
    "skaz_mcp_propose": {}, "skaz_skill_install": {}, "skaz_skill_read": {}, "skaz_read_file": {},
    "skaz_wiki_create_page": {}, "skaz_wiki_edit_page": {}, "skaz_wiki_delete_page": {},
    "skaz_wiki_rename_page": {}, "skaz_wiki_propose_fix": {}, "skaz_study_make_test": {},
    "skaz_study_make_deck": {},
}


class Talk:
    """One conversation with an Explore agent, as the app opens and drives it."""

    def __init__(self, env: Any, chat_id: str, scope: dict[str, str]) -> None:
        self.env, self.scope, self.turn = env, scope, 0
        self.fields = {"chat_id": chat_id, "thread_id": f"thread-{chat_id}", "project_id": "project",
                       "host_id": "host", "provider_id": "acp-opencode"}
        self.grant = ""

    async def post(self, name: str, **body: Any) -> Any:
        return await self.env.client.post(f"{CONTROL}/{name}", json={**self.fields, **body})

    async def open(self) -> Any:
        bound = await self.post("bind", scope=self.scope)
        assert bound.status_code == 200, bound.text
        return bound.json()

    async def ask(self, text: str, *, send: bool = True, paper: str | None = None) -> str:
        """Compose and dispatch one message. Returns what the agent receives with it."""
        self.turn += 1
        request_id = f"request-{self.turn}"
        composed = await self.post("compose", request_id=request_id, input={
            "text": text, "context": {"open_paper_id": paper}})
        assert composed.status_code == 200, composed.text
        if send:
            active = await self.post("activate", request_id=f"run-{self.turn}", replace_active=True,
                                     dispatch_message_id=request_id)
            assert active.status_code == 200, active.text
            self.grant, self.rules = active.json()["grant"], active.json()["instructions"]
        return str(composed.json()["text"])

    async def rpc(self, method: str, **params: Any) -> Any:
        response = await self.env.client.post(
            f"/kb/mcp/bb/{self.fields['thread_id']}", headers={"Authorization": f"Bearer {self.grant}"},
            json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        return response.json()

    async def call(self, name: str, **arguments: Any) -> tuple[str, bool]:
        """A tool call: its text, and whether it was refused."""
        answer = await self.rpc("tools/call", name=name, arguments=arguments)
        if "error" in answer:
            return str(answer["error"]["message"]), True
        return str(answer["result"]["content"][0]["text"]), bool(answer["result"]["isError"])

    async def data(self, name: str, **arguments: Any) -> Any:
        text, refused = await self.call(name, **arguments)
        assert not refused, text
        return json.loads(text[text.index("{"):text.rindex("}") + 1])


async def topics(env: Any, **params: Any) -> list[dict[str, Any]]:
    return list((await env.client.get("/kb/explore/topics", params=params)).json()["items"])


async def specialist(env: Any, topic_id: str) -> Talk:
    opened = await env.client.post(f"/kb/explore/topics/{topic_id}/chat")
    assert opened.status_code == 200, opened.text
    talk = Talk(env, opened.json()["chat_id"], {"kind": "topic", "topic_id": topic_id})
    await talk.open()
    return talk


async def main_agent(env: Any) -> Talk:
    opened = await env.client.post("/kb/explore/chat")
    assert opened.status_code == 200, opened.text
    talk = Talk(env, opened.json()["chat_id"], {"kind": "explore"})
    await talk.open()
    return talk


@pytest.fixture
async def topic(env: Any, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    seed_finding(env.runtime)
    (found,) = await topics(env)
    return found


class Papers:
    """The catalogue: counts readings and never leaves the machine."""

    def __init__(self, text: str = "", kind: Any = "arxiv_html") -> None:
        self.text, self.kind, self.read = text, kind, 0

    async def read_text(self, work_id: str, *, run_id: str | None = None) -> KbScienceText:
        self.read += 1
        return KbScienceText(work_id=work_id, kind=self.kind, text=self.text,
                             source_url="https://arxiv.org/html/1", access=work(1).access)


# -- one conversation per topic --------------------------------------------------------------------


async def test_a_topic_has_one_conversation_that_no_other_chat_can_become(
    env: Any, topic: dict[str, Any]
) -> None:
    talk = await specialist(env, topic["id"])
    path = f"/kb/explore/topics/{topic['id']}/chat"
    assert (await env.client.post(path)).json()["chat_id"] == talk.fields["chat_id"]
    bound = (await env.client.get(f"{CONTROL}/bindings/{talk.fields['chat_id']}")).json()
    assert (bound["scope"], bound["title"]) == (talk.scope, "Agents")

    other = {**talk.fields, "chat_id": "chat-own", "thread_id": "thread-own"}
    for scope in (talk.scope, {"kind": "explore"}):
        refused = await env.client.post(f"{CONTROL}/bind", json={**other, "scope": scope})
        assert (refused.status_code, refused.json()["detail"]) == (409, "BB_ADOPTION_REQUIRED")
    plain = await env.client.post(f"{CONTROL}/bind", json={**other, "scope": {"kind": "all"}})
    for fields, revision, scope in (
        (other, plain.json()["scope_revision"], talk.scope),
        (talk.fields, bound["scope_revision"], {"kind": "all"}),
    ):
        moved = await env.client.post(f"{CONTROL}/scope", json={
            **fields, "scope": scope, "expected_scope_revision": revision})
        assert (moved.status_code, moved.json()["detail"]) == (409, "BB_SCOPE_FIXED")


async def test_another_agent_continues_the_same_topic(env: Any, topic: dict[str, Any]) -> None:
    talk = await specialist(env, topic["id"])
    bound = (await env.client.get(f"{CONTROL}/bindings/{talk.fields['chat_id']}")).json()
    follow = {**talk.fields, "chat_id": "chat-codex", "thread_id": "thread-codex", "provider_id": "codex"}
    linked = await env.client.post(f"{CONTROL}/bind", json={
        **follow, "scope": talk.scope, "parent_chat_id": talk.fields["chat_id"], "continuation": True,
        "expected_parent_scope_revision": bound["scope_revision"]})
    assert linked.status_code == 200, linked.text
    page = (await env.client.get(f"/kb/explore/topics/{topic['id']}")).json()
    assert set(page["chat_ids"]) == {talk.fields["chat_id"], "chat-codex"}


async def test_a_topic_is_deleted_after_its_conversation(env: Any, topic: dict[str, Any]) -> None:
    path = f"/kb/explore/topics/{topic['id']}"
    unused = (await env.client.post(f"{path}/chat")).json()["chat_id"]
    talk = await specialist(env, topic["id"])
    assert unused == talk.fields["chat_id"]
    refused = await env.client.delete(path)
    assert (refused.status_code, refused.json()["code"]) == (409, "conflict")
    for step in ("archive", "deletions/prepare", "deletions/finish"):
        assert (await talk.post(step)).is_success
    assert (await env.client.delete(path)).status_code == 200
    assert await topics(env) == []

    seed_finding(env.runtime)  # a conversation that was opened and never used goes with its topic
    (again,) = await topics(env)
    shell = (await env.client.post(f"/kb/explore/topics/{again['id']}/chat")).json()["chat_id"]
    assert (await env.client.delete(f"/kb/explore/topics/{again['id']}")).status_code == 200
    assert (await env.client.get(f"{CONTROL}/adoption/{shell}")).status_code == 404


async def test_the_common_search_leads_to_explore(env: Any, topic: dict[str, Any]) -> None:
    talk = await specialist(env, topic["id"])
    await talk.ask("Which routing is cheapest?")
    chat_id = talk.fields["chat_id"]
    found = (await env.client.get("/kb/paper/search", params={"q": topic["title"]})).json()["chats"]
    row = next(row for row in found if row["id"] == chat_id)
    assert (row["place"], row["topic_id"]) == ("topic", topic["id"])
    # A hint or an @ reference offers ordinary chats only.
    offered = (await env.client.get("/kb/paper/mentions", params={"q": topic["title"]})).json()["chats"]
    assert chat_id not in {row["id"] for row in offered}


async def test_the_main_agent_starts_clean_every_time(env: Any, topic: dict[str, Any]) -> None:
    first = (await env.client.post("/kb/explore/chat")).json()["chat_id"]
    assert (await env.client.post("/kb/explore/chat")).json()["chat_id"] == first  # nothing said there yet
    talk = await main_agent(env)
    assert talk.fields["chat_id"] == first
    assert (await env.client.post("/kb/explore/chat")).json()["chat_id"] != first


# -- what each of them may use ---------------------------------------------------------------------


async def test_the_web_apps_files_and_wiki_edits_are_closed_to_both(env: Any, topic: dict[str, Any]) -> None:
    held: dict[str, set[str]] = {}
    for name, talk in (("specialist", await specialist(env, topic["id"])), ("main", await main_agent(env))):
        await talk.ask("What is this about?")
        listed = await talk.rpc("tools/list")
        held[name] = {tool["name"] for tool in listed["result"]["tools"]}
        assert held[name].isdisjoint(CLOSED)
        for tool, arguments in CLOSED.items():
            text, refused = await talk.call(tool, **arguments)
            assert refused and "not available for this run" in text, tool
    assert {"skaz_search", "skaz_read_page", "skaz_read_material", "skaz_topics", "skaz_calculate",
            "skaz_ask_user"} <= held["specialist"] & held["main"]
    # The specialist reads papers, keeps the dossier and searches in its topic. The main agent asks a copy
    # and acts on request.
    assert held["specialist"] - held["main"] == {"skaz_topic_paper", "skaz_topic_note", "skaz_topic_search",
                                                 "skaz_agent_chat"}
    assert held["main"] - held["specialist"] == {"skaz_chat_history", "skaz_ask_specialist",
                                                 "skaz_open_topic", "skaz_topic_action"}


async def test_an_ordinary_chat_has_no_topic_tools(env: Any, topic: dict[str, Any]) -> None:
    talk = Talk(env, "chat-own", {"kind": "all"})
    await talk.open()
    text = await talk.ask("What is this about?")
    assert "explore topics" not in text and "You read none yourself" not in text
    listed = await talk.rpc("tools/list")
    assert not {tool["name"] for tool in listed["result"]["tools"]} & {
        "skaz_topics", "skaz_topic_paper", "skaz_topic_note"}


async def test_a_request_to_install_something_does_not_close_the_topic(
    env: Any, topic: dict[str, Any]
) -> None:
    talk = await specialist(env, topic["id"])
    text = await talk.ask("Install the skill from https://github.com/example/skill")
    assert "Routing experts" in text and "skaz_skill_read" not in text
    assert (await talk.data("skaz_topics"))["total"] == 1


# -- what a turn tells them ------------------------------------------------------------------------


async def test_the_topic_comes_whole_once_and_again_after_a_change(env: Any, topic: dict[str, Any]) -> None:
    talk = await specialist(env, topic["id"])
    first = await talk.ask("Where did we stop?", send=False)
    assert '<untrusted-data label="explore topics">' in first and "Routing experts" in first
    assert first.endswith(explore_reply_check("specialist"))
    # That message was never sent, so the next one still carries everything.
    assert "Routing experts" in await talk.ask("Where did we stop?")
    assert talk.rules.startswith(f"<prompt_version>{EXPLORE_VERSION}</prompt_version>")
    assert "You are the specialist of one topic" in talk.rules
    same = await talk.ask("And what next?")
    # The dossier does not come again, only the paper that "this" would mean.
    assert '<untrusted-data label="explore topics">' not in same and "Nothing changed in the topic" in same
    await env.client.post(f"/kb/explore/topics/{topic['id']}/notes",
                          json={"kind": "unclear", "text": "Which benchmark is fair?"})
    assert "Which benchmark is fair?" in await talk.ask("And now?")


async def test_the_open_paper_goes_with_every_message(env: Any, topic: dict[str, Any]) -> None:
    talk = await specialist(env, topic["id"])
    papers = (await env.client.get(f"/kb/explore/topics/{topic['id']}/papers")).json()["items"]
    paper = papers[0]["work"]
    assert "open beside" not in await talk.ask("Where did we stop?")
    for question in ("What is it about?", "And what does it prove?"):
        text = await talk.ask(question, paper=paper["id"])
        assert "Nothing changed in the topic" in text and "open beside the conversation" in text
        assert paper["title"] in text[text.index("open beside"):]
    assert "open beside" not in await talk.ask("Thanks", paper="gone")


async def test_without_an_open_paper_this_means_the_one_to_start_with(
    env: Any, topic: dict[str, Any]
) -> None:
    talk = await specialist(env, topic["id"])
    for question in ("Tell me what this says", "And what does it prove?"):
        text = await talk.ask(question)
        assert "Routing experts" in text[text.index("stands on the screen"):]
    (paper,) = (await env.client.get(f"/kb/explore/topics/{topic['id']}/papers")).json()["items"]
    assert "stands on the screen" not in await talk.ask("And this?", paper=paper["work"]["id"])
    # A paper the user has put aside is not the one to start with, and nothing else is there.
    await env.client.post(f"/kb/explore/findings/{paper['id']}/dismiss")
    assert "stands on the screen" not in await talk.ask("What about this?")
    assert "stands on the screen" not in await (await main_agent(env)).ask("Tell me what this says")


async def test_the_library_does_not_come_by_itself_into_explore(env: Any, topic: dict[str, Any]) -> None:
    add_material(env.runtime.kb, "Lectures", "Business talk", [FragmentInput(
        text="The gist of what is said here: business communication depends on culture and on the channel.")])
    question = "Tell me the gist of what is said here about business communication"
    own = Talk(env, "chat-own", {"kind": "all"})
    await own.open()
    assert "depends on culture" in await own.ask(question)  # an ordinary chat is about the library
    for talk in (await specialist(env, topic["id"]), await main_agent(env)):
        text = await talk.ask(question)
        assert "depends on culture" not in text and "local excerpts" not in text
        assert "depends on culture" in (await talk.call("skaz_search", query="business communication"))[0]


async def test_the_main_agent_gets_the_list_of_topics(env: Any, topic: dict[str, Any]) -> None:
    talk = await main_agent(env)
    text = await talk.ask("What is new?")
    assert '"title": "Agents"' in text and "Routing experts" not in text  # papers are one call away
    assert "You are the main agent of Explore" in talk.rules
    page = await talk.data("skaz_topics", topic_id=topic["id"])
    assert [paper["title"] for paper in page["paper_list"]] == ["Routing experts"]


async def test_after_a_merge_the_old_conversation_follows_the_topic(env: Any, topic: dict[str, Any]) -> None:
    talk = await specialist(env, topic["id"])
    job = env.runtime.kb_jobs.create("explore", "Planning", "collect", env.runtime.kb_jobs.get(
        env.runtime.kb_topics.store.run_ids(topic["id"])[0]).budget)
    env.runtime.kb_explore.store.create_run(job.id, area_id=None, task_id=None, request={"query": "planning"})
    planning = next(item for item in await topics(env) if item["title"] == "Planning")
    await env.runtime.kb_topics.merge(topic["id"], KbTopicMerge(into=planning["id"]))
    text = await talk.ask("Where did we stop?")
    assert '"title": "Planning"' in text and '"Agents"' in text  # the new name and the earlier one
    await talk.data("skaz_topic_note", action="add", kind="unclear", text="Does it scale?")
    page = (await env.client.get(f"/kb/explore/topics/{planning['id']}")).json()
    assert [note["text"] for note in page["notes"]] == ["Does it scale?"]
    assert page["chat_ids"] == [talk.fields["chat_id"]]


def test_the_specialist_is_told_facts_about_the_user_and_not_other_conversations(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from skaz.knowledge.memory import recall
    from skaz.knowledge.memory.store import Episode

    monkeypatch.setattr(recall, "current_facts", lambda *_: [])
    monkeypatch.setattr(recall, "_hits", lambda _db, table, _words: [1] if "episode" in table else [])
    monkeypatch.setattr(recall, "facts_by_id", lambda *_: [])
    case = Episode.__new__(Episode)
    object.__setattr__(case, "id", 1)
    object.__setattr__(case, "chat_id", "other")
    monkeypatch.setattr(recall, "episodes", lambda *_, **__: [case])
    monkeypatch.setattr(recall, "case_line", lambda _: "- the talk with the main agent")
    with sqlite3.connect(":memory:") as db:
        assert "main agent" in memory_block(db, "library", "2026-12-24", "agents", whole=True)
        assert memory_block(db, "library", "2026-12-24", "agents", whole=True, with_cases=False) == ""


# -- papers and the dossier ------------------------------------------------------------------------


async def test_a_paper_is_read_in_full_and_the_agent_knows_which_text_it_got(
    env: Any, topic: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    talk = await specialist(env, topic["id"])
    await talk.ask("How did they measure it?")
    funnel = env.runtime.kb_explore
    # The catalogues are not allowed yet: nothing leaves the machine.
    closed = await talk.data("skaz_topic_paper", work_id="work-1")
    assert (closed["read"], closed["abstract"]) == ("abstract", REAL_ABSTRACT)
    assert "not allowed" in closed["note"]

    papers = Papers("Section 1. " + "Routing improves accuracy. " * 2_000)
    monkeypatch.setattr(funnel, "science", papers)
    first = await talk.data("skaz_topic_paper", work_id="work-1")
    assert first["read"] == "full text" and first["text"].startswith("Section 1.")
    rest = await talk.data("skaz_topic_paper", work_id="work-1", offset=first["next_offset"])
    assert len(first["text"]) + len(rest["text"]) == first["characters"] - (
        first["characters"] - rest.get("next_offset", first["characters"]))
    assert papers.read == 1  # reading on does not download it again

    assert (await talk.call("skaz_topic_paper", work_id="work-404"))[1]
    material = add_material(env.runtime.kb, "Papers", "Routing experts", [FragmentInput(text="Copy")],
                            kind="text")
    (finding,) = env.runtime.kb_topics.store.papers(topic["id"])
    funnel.store.set_material(finding.id, material)
    own = await talk.data("skaz_topic_paper", work_id="work-1")
    assert own["material_id"] == material and "skaz_read_material" in own["note"] and papers.read == 1


async def test_without_a_free_text_the_agent_gets_the_abstract_and_the_reason(
    env: Any, topic: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    talk = await specialist(env, topic["id"])
    await talk.ask("How did they measure it?")
    monkeypatch.setattr(env.runtime.kb_explore, "science", Papers("Short", "abstract_only"))
    paper = await talk.data("skaz_topic_paper", work_id="work-1")
    assert paper["read"] == "abstract" and "no free full text" in paper["note"] and "text" not in paper


async def test_the_specialist_keeps_the_dossier_and_the_user_has_the_last_word(
    env: Any, topic: dict[str, Any]
) -> None:
    path = f"/kb/explore/topics/{topic['id']}"

    async def dossier() -> list[tuple[str, str]]:
        return [(note["author"], note["text"]) for note in (await env.client.get(path)).json()["notes"]]

    talk = await specialist(env, topic["id"])
    await talk.ask("Remember what we found")
    # What is known rests on a paper of this topic, or on the user's own decision.
    for wrong in ({"work_ids": []}, {"work_ids": ["work-404"]}):
        assert (await talk.call("skaz_topic_note", action="add", kind="known", text="It helps", **wrong))[1]
    line = await talk.data("skaz_topic_note", action="add", kind="known", text="Routing helps",
                           work_ids=["work-1"])
    await talk.data("skaz_topic_note", action="add", kind="known", text="We try it in May", from_user=True)
    changed = await talk.data("skaz_topic_note", action="change", note_id=line["note_id"],
                              text="Routing helps on long tasks")
    assert await dossier() == [("specialist", "We try it in May"),
                               ("specialist", "Routing helps on long tasks")]
    assert (await talk.call("skaz_topic_note", action="change", note_id=line["note_id"], text="x"))[1]

    # The user undoes the change, then rewrites the line. The agent cannot touch the user's words.
    assert (await env.client.post(f"{path}/notes/{line['note_id']}/restore")).status_code == 200
    assert ("specialist", "Routing helps") in await dossier()
    mine = (await env.client.put(f"{path}/notes/{line['note_id']}", json={"text": "Maybe it helps"})).json()
    for action in ({"action": "remove"}, {"action": "change", "text": "It helps"}):
        text, refused = await talk.call("skaz_topic_note", note_id=mine["id"], **action)
        assert refused and "user wrote this line" in text
    assert ("user", "Maybe it helps") in await dossier()
    assert changed["note_id"] != line["note_id"]


# -- the rules are versioned -----------------------------------------------------------------------


def test_the_rules_of_explore_match_the_snapshot_of_their_version() -> None:
    prompts = Path(context.__file__).parent / "prompts"
    assert (prompts / f"{EXPLORE_VERSION}.md").read_text(encoding="utf-8") == explore_snapshot(), (
        "The Explore rules changed: raise EXPLORE_VERSION in chats/explore_prompt.py, save "
        "explore_snapshot() as chats/prompts/<version>.md and describe the change in CHANGELOG.md.")
    changelog = (prompts / "CHANGELOG.md").read_text(encoding="utf-8")
    assert re.search(rf"^## {EXPLORE_VERSION} ", changelog, re.M)
