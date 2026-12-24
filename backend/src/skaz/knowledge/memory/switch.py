"""Whether the memory works: its own switch, and «Use Me in chats» above it."""
from __future__ import annotations

from contextlib import suppress

from ..me import MeError
from ..me.access import graph_store
from ..service import KnowledgeService

#: Settings → Me → Remember from chats.
SETTING = "chat_memory"


def memory_enabled(kb: KnowledgeService) -> bool:
    """With Me off nothing about the user goes to an agent, so nothing is collected either."""
    if kb.settings.get(SETTING, True) is False:
        return False
    graph = graph_store(kb)
    if graph is not None:
        with suppress(MeError):
            return graph.open().controls.enabled
        return False
    return True
