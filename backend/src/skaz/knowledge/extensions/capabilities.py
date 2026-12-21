"""Small, local discovery index. A name is never an authorization or a routing key."""
from __future__ import annotations

import json
import re
from itertools import zip_longest
from typing import TYPE_CHECKING

from ..agents.prompting import connected_app_block
from .consent import clean_text

if TYPE_CHECKING:
    from ..service import KnowledgeService

_NAME = re.compile(r"[\w.-]{1,80}")
_MAX_APPS = 16
_PER_APP = 16
_NAME_BYTES = 640
_PATHS = ", ".join(f"'$.tools[{i}].name'" for i in range(_PER_APP))
_INDEX_SQL = (
    f"SELECT json_array_length(details, '$.tools'), json_extract(details, {_PATHS}) "
    "FROM external_tools WHERE kind='mcp' AND active=1 AND json_valid(details) ORDER BY rowid LIMIT ?"
)


def connected_operations(kb: KnowledgeService) -> str:
    """Advertise identifiers only, without connecting to or executing any server.

    Limit the SQL projection as well as the prompt. Interleave the services so a
    large first catalogue doesn't crowd out every smaller one.
    """
    with kb.db.read() as db:
        rows = db.execute(_INDEX_SQL, (_MAX_APPS + 1,)).fetchall()
    if not rows:
        return ""
    groups: list[list[str]] = []
    partial = len(rows) > _MAX_APPS
    for count, projected in rows[:_MAX_APPS]:
        group = [
            name for name in json.loads(projected)
            if isinstance(name, str) and _NAME.fullmatch(name) and clean_text(name) == name
        ]
        groups.append(group)
        partial |= count != len(group)

    available: list[str] = []
    budget = _NAME_BYTES
    for batch in zip_longest(*groups):
        for name in batch:
            if not name:
                continue
            cost = len(name.encode()) + 2
            if cost > budget:
                partial = True
                continue
            available.append(name)
            budget -= cost
    if not available and not partial:
        return ""
    label = "connected operations" + (" partial" if partial else "")
    return connected_app_block(label, ", ".join(available))
