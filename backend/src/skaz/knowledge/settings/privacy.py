"""Settings → Privacy: what leaves this Mac, where to and when, under the current choices.

Built from the live settings (speech provider and cloud consent, the decision
layer, the agents, the library), never from a static list, so each line says
whether it happens now. No user text is shown here — only the kinds of data.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from ...native_io import disk_call
from ..account_routes import selected_accounts
from ..agents import redraw_choice
from ..agents.registry import ENGINE_IDS
from ..agents.runtime_mode import BB_ENGINES, bb_desktop_mode
from ..memory.service import AGENT_KEY as MEMORY_AGENT
from ..study.agent import chosen

if TYPE_CHECKING:  # pragma: no cover
    from ...runtime import Runtime


@dataclass(frozen=True)
class Flow:
    what: str
    where: str
    when: str
    enabled: bool


def _destinations(runtime: Runtime) -> dict[str | None, str]:
    """Read only profile metadata. No CLI call, secret or user-provided account name."""
    book = runtime.accounts.store.read()
    selected = selected_accounts(book, "codex").get("openai")
    codex = "Codex · OpenAI (check sign-in in Accounts)"
    if selected:
        row = book.accounts[selected]
        method = "API key" if row.kind == "key" else "ChatGPT"
        state = row.agent_states.get("codex", row.state)
        suffix = "" if state == "ok" else " · " + state
        codex = f"Codex · OpenAI ({method}){suffix}"
    return {
        None: "Choose an agent in Settings → Defaults",
        "codex": codex,
        "claude_code": "Claude Code · Anthropic (your Claude account)",
        "hermes": "Hermes Agent · the provider of the selected model",
        "opencode": "OpenCode · the provider of the selected model",
    }


async def privacy_flows(runtime: Runtime) -> list[Flow]:
    return await disk_call(_flows, runtime)  # settings files and database reads: off the event loop


def _flows(runtime: Runtime) -> list[Flow]:
    settings = runtime.settings_store.load()
    provider = settings.transcription_provider
    cloud = settings.cloud_consent
    decisions = runtime.kb_decisions.provider()
    destinations = _destinations(runtime)
    desktop = bb_desktop_mode()
    default_engine = runtime.kb_background_agents.configured_default()
    wiki_engine = runtime.kb_ingest.settings().engine or default_engine
    root = runtime.kb.view().root
    flows = [
        Flow("Audio of recordings, imported media and dictation", "Soniox (cloud speech recognition)",
             "While recording, importing or dictating", provider == "soniox" and cloud),
        Flow("Audio of recordings, imported media and dictation", "OpenAI (cloud speech recognition)",
             "While recording or importing", provider == "openai" and cloud),
        Flow("Audio of recordings, imported media and dictation", "This Mac (Whisper)",
             "While recording, importing or dictating — nothing leaves this Mac",
             provider == "local-whisper"),
        Flow("Short questions about where new knowledge goes, with short excerpts",
             f"OpenRouter ({runtime.kb_decisions.cloud_model()})",
             "While materials are added to the wiki", decisions == "openrouter_jev"),
        Flow("Short questions about where new knowledge goes, with short excerpts",
             "This Mac (the local decision model)", "While materials are added to the wiki — nothing leaves "
             "this Mac", decisions == "local"),
    ]
    def agent_flow(what: str, engine: str | None, when: str, enabled: bool = True) -> Flow:
        resolved = engine if not desktop or engine in BB_ENGINES else None
        destination = destinations.get(resolved, destinations[None])
        return Flow(what, destination, when, enabled and resolved is not None)

    decider = runtime.kb_decisions.agent()
    if decider is not None:
        flows.append(agent_flow(
            "Short questions about where new knowledge goes, with short excerpts",
            decider.engine, "While materials are added to the wiki", decisions == "subscription"))
    memory = chosen(runtime.kb.settings, MEMORY_AGENT)
    study = chosen(runtime.kb.settings)
    flows += [
        agent_flow("Your messages and the beginning of the answers",
                   memory.engine if memory else default_engine,
                   "Ten minutes after a chat’s last message, to remember what matters",
                   runtime.kb_memory.enabled()),
        agent_flow("Selected sources, questions and answers", study.engine if study else default_engine,
                   "When Study creates decks or tests and checks answers to saved tests"),
        agent_flow("Search topics, article titles, abstracts and related excerpts", default_engine,
                   "When Explore drafts searches or checks for new findings"),
        agent_flow("Text of materials being added to the wiki", wiki_engine,
                   "When a material is added to the wiki"),
    ]
    redraw = redraw_choice.saved(runtime.kb.settings)
    if redraw is not None:
        flows.append(agent_flow("The selected diagram and text inside it", redraw.engine,
                                "When you ask to redraw a diagram"))
    chat = "Your messages, chat history, shared attachments and the library excerpts the agent reads"
    if desktop:
        flows.append(Flow(chat, "The agent and model selected in this chat", "When you ask in a chat", True))
    else:
        flows.extend(agent_flow(chat, engine, "When you ask in a chat", engine == default_engine)
                     for engine in ENGINE_IDS)
    flows += [
        Flow("SKAZ keys in an encrypted file with its encryption key beside it. "
             "Agents can keep separate working copies and sign-ins in this profile.",
             "This Mac (account storage)", "When you save a key, assign it or sign in", True),
        Flow("The address of a link you add", "The website or video site of that link",
             "When you add a link (SKAZ downloads the page or the video's audio)", True),
        Flow("Library files: materials, wiki pages, translations",
             f"This Mac ({root})" if root else "This Mac (the library folder you choose)",
             "Always — the library is plain files on this Mac", True),
        Flow("The activity log (what ran, when, how long — never the text)", "This Mac",
             "Always", True),
    ]
    return flows
