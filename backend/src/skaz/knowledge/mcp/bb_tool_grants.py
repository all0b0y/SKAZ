"""Electron-only approvals. Store operation identities, never call arguments or credentials."""
from __future__ import annotations

import json
import sqlite3
from typing import Annotated, Literal

from pydantic import Field, model_validator

from ..extensions.consent import action_key, clean_text
from .bb_bindings import BbBindingConflict, BbChatBindings
from .bb_models import BbThread, Identifier, ProviderId, _Input

ToolKey = Annotated[str, Field(
    pattern=r"^(web_search|web_read|calculate|mcp:ext-[0-9a-f]{12}:[A-Za-z0-9._:-]{1,256})$",
)]


class ToolAction(_Input):
    action: Literal["list", "grant", "clear"]
    thread_id: Identifier
    project_id: Identifier
    host_id: Identifier
    provider_id: ProviderId
    key: ToolKey | None = None

    @model_validator(mode="after")
    def check_key(self) -> ToolAction:
        if self.action == "grant" and self.key is None:
            raise ValueError("Grant requires a tool key.")
        if self.action != "grant" and "key" in self.model_fields_set:
            raise ValueError("Only grant accepts a tool key.")
        return self


def _revision(db: sqlite3.Connection, ident: str, operation: str) -> str | None:
    row = db.execute("SELECT details FROM external_tools WHERE id=? AND kind='mcp' AND active=1",
                     (ident,)).fetchone()
    if row is None:
        return None
    item = json.loads(row["details"])
    label = clean_text(item.get("alias") or item.get("name") or "").casefold()
    tools = [tool for tool in item.get("tools", []) if tool.get("name") == operation]
    if not label or len(tools) != 1 or not item.get("recipient"):
        return None
    others = db.execute(
        "SELECT coalesce(nullif(json_extract(details, '$.alias'),''), json_extract(details, '$.name')) "
        "FROM external_tools WHERE kind='mcp' AND active=1 AND id!=?", (ident,),
    )
    if any(clean_text(other[0] or "").casefold() == label for other in others):
        return None
    # Old installs have no revision until their first change. A catalog refresh can also
    # change the meaning of an operation without changing the connection revision.
    return action_key(item, tools[0])


def _grant(db: sqlite3.Connection, chat: str, key: str, web_off: bool) -> None:
    # Native consent lets a harness ask SKAZ. It must never approve a product search.
    if web_off and key in ("web_search", "web_read"):
        raise BbBindingConflict("BB_WEB_DISABLED")
    connection_id = revision = None
    if key.startswith("mcp:"):
        _, connection_id, operation = key.split(":", 2)
        revision = _revision(db, connection_id, operation)
        if revision is None:
            raise BbBindingConflict("BB_TOOL_UNAVAILABLE")
    db.execute(
        "INSERT INTO bb_chat_tool_grants(chat_id,tool_key,connection_id,revision) VALUES (?,?,?,?) "
        "ON CONFLICT(chat_id,tool_key) DO UPDATE SET revision=excluded.revision, "
        "connection_id=excluded.connection_id",
        (chat, key, connection_id, revision),
    )


def tool_grants(bindings: BbChatBindings, chat_id: str, action: ToolAction) -> dict[str, object]:
    thread = BbThread(chat_id=chat_id, thread_id=action.thread_id, project_id=action.project_id,
                      host_id=action.host_id, provider_id=action.provider_id)
    with bindings.kb.db.write() as db:
        bound = bindings.resolve(db, thread)
        if bound.binding.continuation_leaf_id:
            raise BbBindingConflict("BB_BINDING_MISMATCH")
        web_off = bindings.rules.chat(chat_id).web_mode == "off"
        if action.action == "clear":
            db.execute("DELETE FROM bb_chat_tool_grants WHERE chat_id=?", (chat_id,))
            db.execute("DELETE FROM mcp_action_grants WHERE chat_id=?", (chat_id,))
            db.execute("DELETE FROM permission_grants WHERE chat_id=?", (chat_id,))
            db.execute("DELETE FROM web_search_grants WHERE chat_id=?", (chat_id,))
        elif action.key is not None:
            _grant(db, chat_id, action.key, web_off)
        keys = []
        rows = db.execute("SELECT tool_key, connection_id, revision FROM bb_chat_tool_grants WHERE chat_id=?",
                          (chat_id,)).fetchall()
        for key, ident, revision in rows:
            if key == "calculate" or (not web_off and key in ("web_search", "web_read")) or (
                ident and revision and key.startswith(f"mcp:{ident}:")
                and _revision(db, ident, key.split(":", 2)[2]) == revision
            ):
                keys.append(key)
            else:
                db.execute("DELETE FROM bb_chat_tool_grants WHERE chat_id=? AND tool_key=?", (chat_id, key))
        count = db.execute(
            "SELECT (SELECT COUNT(*) FROM mcp_action_grants WHERE chat_id=?) + "
            "(SELECT COUNT(*) FROM permission_grants WHERE chat_id=?) + "
            "(SELECT COUNT(*) FROM web_search_grants WHERE chat_id=?)", (chat_id, chat_id, chat_id),
        ).fetchone()[0]
        return {"keys": sorted(keys), "productCount": count}
