"""Desktop-issued material-reading grants, independent of in-chat MCP run tokens."""
from __future__ import annotations

import hashlib
import json
import secrets
from dataclasses import dataclass

from ..ids import new_id
from ..service import KnowledgeService

PREFIX = "skaz-client-"
# Do not derive this from readOnlyHint: new tools must not inherit client access.
CLIENT_TOOLS = frozenset({"skaz_search", "skaz_read_material", "skaz_get_fragment", "skaz_run_program"})
CHAT_TOOLS = frozenset({"skaz_chat_open", "skaz_chat_read", "skaz_chat_start"})


@dataclass(frozen=True)
class ClientGrant:
    id: str
    name: str
    material_ids: tuple[str, ...]
    available: bool
    chat_control: bool = False


@dataclass(frozen=True)
class McpClientScope:
    client_id: str
    material_ids: frozenset[str]
    library_stamp: tuple[str, int]
    chat_control: bool = False

    @property
    def tools(self) -> frozenset[str]:
        return CLIENT_TOOLS | CHAT_TOOLS if self.chat_control else CLIENT_TOOLS


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class McpClientGrants:
    def __init__(self, kb: KnowledgeService) -> None:
        self.kb = kb

    def issue(self, name: str, library_id: str, material_ids: list[str],
              chat_control: bool = False) -> tuple[ClientGrant, str]:
        stamp = self.kb.material_access_stamp()
        if stamp is None:
            raise ValueError("Connect a library and wait for it to be ready.")
        if stamp[0] != library_id:
            raise ValueError("The library changed. Choose materials again.")
        ids = tuple(dict.fromkeys(material_ids))
        if not ids or any(self.kb.material_repo.get(mid) is None for mid in ids):
            raise ValueError("Choose existing materials from this library.")
        if self.kb.material_access_stamp() != stamp:
            raise ValueError("The library changed. Choose materials again.")
        grant = ClientGrant(new_id("mcp-client"), name, ids, available=True, chat_control=chat_control)
        token = PREFIX + secrets.token_urlsafe(32)
        with self.kb.db.write() as db:
            db.execute("INSERT INTO mcp_client_grants(id, digest, name, library_id, material_ids, "
                       "chat_control) VALUES (?, ?, ?, ?, ?, ?)",
                       (grant.id, _digest(token), grant.name, stamp[0], json.dumps(ids), int(chat_control)))
        return grant, token

    def snapshot(self) -> tuple[str | None, list[ClientGrant]]:
        with self.kb.db.read() as db:
            rows = db.execute(
                "SELECT id, name, material_ids, library_id, chat_control FROM mcp_client_grants "
                "ORDER BY rowid",
            )
            items = rows.fetchall()
        stamp = self.kb.material_access_stamp()
        library_id = stamp[0] if stamp else None
        return library_id, [
            ClientGrant(row["id"], row["name"], tuple(json.loads(row["material_ids"])),
                        available=row["library_id"] == library_id, chat_control=bool(row["chat_control"]))
            for row in items
        ]

    def revoke(self, grant_id: str) -> None:
        with self.kb.db.write() as db:
            db.execute("DELETE FROM mcp_client_grants WHERE id = ?", (grant_id,))

    def resolve(self, token: str) -> McpClientScope | None:
        if not token.startswith(PREFIX) or len(token) != len(PREFIX) + 43:
            return None
        stamp = self.kb.material_access_stamp()
        if stamp is None:
            return None
        with self.kb.db.read() as db:
            row = db.execute(
                "SELECT id, material_ids, chat_control FROM mcp_client_grants "
                "WHERE digest = ? AND library_id = ?",
                (_digest(token), stamp[0]),
            ).fetchone()
        if row is None or self.kb.material_access_stamp() != stamp:
            return None
        return McpClientScope(row["id"], frozenset(json.loads(row["material_ids"])), stamp,
                              chat_control=bool(row["chat_control"]))

    def active(self, scope: McpClientScope) -> bool:
        """For a delegated run, validate the original authority without forwarding the owner's token."""
        with self.kb.db.read() as db:
            row = db.execute("SELECT material_ids, chat_control FROM mcp_client_grants "
                             "WHERE id = ? AND library_id = ?", (scope.client_id, scope.library_stamp[0])
                             ).fetchone()
        return (row is not None and bool(row["chat_control"]) == scope.chat_control
                and scope.material_ids == frozenset(json.loads(row["material_ids"]))
                and self.kb.material_access_stamp() == scope.library_stamp)
