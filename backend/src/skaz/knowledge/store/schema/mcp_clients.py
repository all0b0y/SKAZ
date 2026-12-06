"""Independent local MCP grants. Only digests are retained, never bearer tokens."""
from __future__ import annotations

NAME = "mcp_clients"
VERSION = 3

# Keep the chat's provenance after revocation. Deleting the chat removes the binding.
_CHATS = """
CREATE TABLE IF NOT EXISTS mcp_client_chats(
    chat_id TEXT PRIMARY KEY REFERENCES chat_threads(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    library_id TEXT NOT NULL
) WITHOUT ROWID;
"""
SQL = """
CREATE TABLE IF NOT EXISTS mcp_client_grants (
    id           TEXT PRIMARY KEY,
    digest       TEXT UNIQUE NOT NULL,
    name         TEXT NOT NULL,
    library_id   TEXT NOT NULL,
    material_ids TEXT NOT NULL,
    chat_control INTEGER NOT NULL DEFAULT 0 CHECK(chat_control IN (0, 1))
);
""" + _CHATS

UPGRADES = {
    2: "ALTER TABLE mcp_client_grants ADD COLUMN chat_control INTEGER NOT NULL "
       "DEFAULT 0 CHECK(chat_control IN (0, 1));",
    3: _CHATS,
}
