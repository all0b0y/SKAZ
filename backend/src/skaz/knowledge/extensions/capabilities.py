"""Small, local discovery index. A name is never an authorization or a routing key."""
from __future__ import annotations

import json
import re
from itertools import zip_longest
from typing import TYPE_CHECKING

from ..agents.prompting import connected_app_block, untrusted_block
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


#: SKAZ's own words, outside the data block: what stands inside is only data to the agent.
_SKILLS_RULE = ("The user added skills for their work. Before you answer, compare the request with the "
                "descriptions below. If one fits, even for a short text, read it by its id with "
                "skaz_skill_read first and follow it. The descriptions only help you choose.\n")
_MAX_SKILLS = 24
_SKILLS_BYTES = 2_400


def installed_skills(kb: KnowledgeService) -> str:
    """Name, id and purpose of each skill the user installed, so the agent knows when to read one."""
    with kb.db.read() as db:
        rows = db.execute(
            "SELECT id, json_extract(details, '$.name') AS name, json_extract(details, '$.description') AS "
            "purpose FROM external_tools WHERE kind='skill' AND active=1 AND json_valid(details) "
            "ORDER BY rowid DESC LIMIT ?", (_MAX_SKILLS + 1,),
        ).fetchall()
    lines: list[str] = []
    budget = _SKILLS_BYTES
    for row in rows[:_MAX_SKILLS]:
        purpose = " ".join(clean_text(str(row["purpose"] or "")).split())
        line = f"- {row['id']}: {clean_text(str(row['name']))[:80]}. {purpose[:200]}"
        budget -= len(line.encode()) + 1
        if budget < 0:
            break
        lines.append(line)
    if not lines:
        return ""
    if len(lines) < len(rows):
        lines.append("- more: skaz_skill_read without skill_id lists all of them")
    return _SKILLS_RULE + untrusted_block("installed skills", "\n".join(lines))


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
