"""Check sources, bind installation to the checked bytes/recipient, and retain profile-local settings."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import secrets
import sqlite3
import time
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Any, cast
from urllib.parse import unquote, urlsplit

from ...native_io import disk_call
from ..chats.model import FilePart
from ..errors import NameRejected, NameTaken, NotFound
from ..ids import new_id
from ..keyed_locks import KeyedLocks
from ..service import KnowledgeService
from ..skills import skill
from ..skills.settings import is_enabled, set_enabled
from .package import Package, read_package, reference_path
from .skill_source import MAX_SKILL, assess, download_url
from .transport import BeforeSend, Transport, address, local

# Trust roots ship with SKAZ. No unapproved URL becomes an endorsed publisher automatically.
SKILL_SOURCES: dict[str, dict[str, str]] = {}
MCP_SOURCES: frozenset[str] = frozenset()
MAX_FILE = 8 * 1024 * 1024
CATALOG_TIMEOUT_S = 35
LEGACY_SKILL_HISTORY = "external_skills.legacy_inline"
PACKAGE_JOIN = ' LEFT JOIN external_tool_packages p ON p.skill_id=e.id OR p.mcp_id=e.id'


@dataclass
class Check:
    url: str
    details: dict[str, Any]
    instructions: str
    expires: float
    package: Package | None = None
    library: tuple[str, int] | None = None


@dataclass(frozen=True)
class SkillResource:
    name: str
    text: str
    generation: int | None
    mcp_id: str | None


class Extensions:
    def __init__(self, kb: KnowledgeService) -> None:
        self.kb = kb
        self.transport = Transport()
        self.skill_sources = SKILL_SOURCES
        self.mcp_sources = MCP_SOURCES
        self._checks: dict[str, Check] = {}
        self._catalogs = KeyedLocks()

    async def check(self, kind: str, url: str) -> dict[str, Any]:
        address(url)
        instructions = ""
        if kind == "mcp":
            details = await self._inspect_mcp(url, discover=True)
        elif kind == "skill":
            packet = await self.transport.request(download_url(url), limit=MAX_SKILL)
            details, instructions = await disk_call(
                assess, packet.content, packet.url, self.skill_sources.get(url)
            )
        else:
            raise NameRejected("Unknown source type.")
        return self._ticket(url, details, instructions)

    async def _inspect_mcp(self, url: str, *, discover: bool) -> dict[str, Any]:
        async with self.transport.session(url, discover=discover) as remote:
            tools = await remote.tools()
            publisher = "verified" if remote.url in self.mcp_sources else "unverified"
            trust = "local" if local(remote.url) else publisher
            return {"kind": "mcp", "name": remote.name[:200], "recipient": remote.url, "trust": trust,
                    "tools": tools, "warning": "Unverified MCP publisher." if trust == "unverified" else None}

    async def check_package(self, raw: bytes) -> dict[str, Any]:
        library = self.kb.material_access_stamp()
        if library is None:
            raise NameRejected('Open a library before checking a skill package.')
        package = await disk_call(read_package, raw)
        url = 'package:' + hashlib.sha256(raw).hexdigest()
        details, instructions = await disk_call(assess, package.skill, url, None)
        details.update(publisher='Local ZIP package', warning='Unverified skill package and declared MCP.')
        if self.kb.material_access_stamp() != library:
            raise NameRejected('The library changed. Check the package again.')
        result = self._ticket(url, details, instructions, package=package, library=library)
        return {**result, 'url': url, 'mcp_recipient': package.recipient}

    def _ticket(self, url: str, details: dict[str, Any], instructions: str, *,
                package: Package | None = None, library: tuple[str, int] | None = None) -> dict[str, Any]:
        now = time.monotonic()
        self._checks = {k: v for k, v in self._checks.items() if v.expires > now}
        if len(self._checks) >= 128:
            self._checks.pop(next(iter(self._checks)))
        token = secrets.token_urlsafe(24)
        self._checks[token] = Check(url, details, instructions, now + 300, package, library)
        return {**details, "check_id": token}

    async def add(self, url: str, check_id: str, acknowledge: bool) -> dict[str, Any]:
        checked = self._checks.get(check_id)
        if not checked or checked.expires < time.monotonic() or checked.url != url:
            raise NameTaken("The address changed or the check expired. Check the source again.")
        if checked.details["kind"] == "mcp" and checked.details["trust"] == "unverified" and not acknowledge:
            raise NameRejected("Confirm the unverified MCP publisher before connecting.")
        if checked.package is not None:
            if not acknowledge:
                raise NameRejected('Confirm the ZIP and its declared MCP recipient before connecting.')
            if checked.library != self.kb.material_access_stamp():
                raise NameRejected('The library changed. Check the package again.')
            self._checks.pop(check_id)
            # Only explicit desktop confirmation contacts the declared endpoint. No redirects for this route.
            mcp = await self._inspect_mcp(checked.package.recipient, discover=False)
            return await disk_call(self._insert, checked, mcp)
        self._checks.pop(check_id)
        return await disk_call(self._insert, checked)

    def install_attachment(self, ident: str, raw: bytes) -> dict[str, Any]:
        source = f"attachment:{ident}"
        details, instructions = assess(raw, source, None)
        details["recipient"] = "SKILL.md"
        return self._insert(Check(source, details, instructions, 0))

    def _insert(self, checked: Check, mcp: dict[str, Any] | None = None) -> dict[str, Any]:
        ident = new_id("ext")
        details = checked.details
        try:
            with self.kb.db.write() as db:
                if mcp is not None and checked.library != self.kb.material_access_stamp():
                    raise NameRejected('The library changed. Check the package again.')
                db.execute(
                    "INSERT INTO external_tools(id,kind,url,details,instructions) VALUES(?,?,?,?,?)",
                    (ident, details["kind"], checked.url, json.dumps(details), checked.instructions),
                )
                if checked.package is not None:
                    assert mcp is not None
                    child = new_id('ext')
                    # The child has its own identity, even when a standalone connection uses the same URL.
                    db.execute('INSERT INTO external_tools(id,kind,url,details) VALUES(?,?,?,?)',
                               (child, 'mcp', checked.url + '#mcp', json.dumps(mcp)))
                    db.execute('INSERT INTO external_tool_packages(skill_id,mcp_id,resources) VALUES(?,?,?)',
                               (ident, child, json.dumps(checked.package.files)))
        except sqlite3.IntegrityError as error:
            raise NameTaken("This source has already been added.") from error
        return {**details, "id": ident, "url": checked.url, "active": True}

    def settings_view(self) -> dict[str, list[dict[str, Any]]]:
        human = skill("humanizer")
        groups: dict[str, list[dict[str, Any]]] = {
            "mcp": [],
            "skills": [
                {
                    "kind": "skill",
                    "id": human.id,
                    "name": human.name,
                    "built_in": True,
                    "active": is_enabled(self.kb.settings, human.id),
                    "version": human.version,
                }
            ],
        }
        with self.kb.db.read() as db:
            rows = db.execute(
                "SELECT id,kind,url,details,active FROM external_tools ORDER BY rowid"
            ).fetchall()
        for row in rows:
            groups["mcp" if row["kind"] == "mcp" else "skills"].append(self._item(row))
        return groups

    @staticmethod
    def _item(row: sqlite3.Row) -> dict[str, Any]:
        return {
            **json.loads(row["details"]),
            "id": row["id"],
            "url": row["url"],
            "active": bool(row["active"]),
        }

    def get(self, ident: str) -> dict[str, Any]:
        with self.kb.db.read() as db:
            row = db.execute('SELECT e.*,p.skill_id AS package_id,p.generation FROM external_tools e'
                             + PACKAGE_JOIN + ' WHERE e.id=?', (ident,)).fetchone()
        if row is None:
            raise NotFound("This connection or skill is unavailable.")
        return {**self._item(row), 'package_id': row['package_id'], 'generation': row['generation']}

    def active_mcp(self, ident: str) -> dict[str, Any]:
        item = self.get(ident)
        if not item["active"] or item["kind"] != "mcp":
            raise NameRejected("This MCP is inactive.")
        return item

    async def refresh_mcp(self, ident: str, *, before_send: BeforeSend | None = None) -> dict[str, Any]:
        try:
            async with asyncio.timeout(CATALOG_TIMEOUT_S), self._catalogs.hold(ident):
                item = await disk_call(self.active_mcp, ident)
                recipient = item["recipient"]

                async def guard() -> None:
                    if item['package_id'] is not None:
                        await disk_call(self.require_mcp_generation, item)
                    if before_send is not None and (pending := before_send()) is not None:
                        await pending

                async with self.transport.session(recipient, before_send=guard) as remote:
                    tools = await remote.tools()
                await guard()
                await disk_call(self._save_catalog, ident, recipient, tools, item['generation'])
                return {**item, 'tools': tools}
        except TimeoutError as error:
            raise NameRejected("Refreshing the MCP tools timed out. Try again.") from error

    def require_mcp_generation(self, item: dict[str, Any]) -> None:
        current = self.active_mcp(item['id'])
        if current['generation'] != item['generation'] or current['recipient'] != item['recipient']:
            raise NameRejected('The MCP package or connection changed. Request the call again.')

    def _save_catalog(self, ident: str, recipient: str, tools: list[dict[str, Any]],
                      generation: int | None) -> None:
        with self.kb.db.write() as db:
            row = db.execute(
                "SELECT e.details,p.generation FROM external_tools e" + PACKAGE_JOIN
                + " WHERE e.id=? AND e.kind='mcp' AND e.active=1", (ident,)
            ).fetchone()
            if row is None or row['generation'] != generation:
                raise NameRejected("The connection was disabled or removed during the refresh.")
            details = json.loads(row["details"])
            if details["recipient"] != recipient:
                raise NameRejected("The connection address changed during the refresh.")
            details["tools"] = tools
            db.execute("UPDATE external_tools SET details=? WHERE id=?", (json.dumps(details), ident))


    @staticmethod
    def _package(db: sqlite3.Connection, ident: str) -> sqlite3.Row | None:
        row = db.execute('SELECT skill_id,mcp_id FROM external_tool_packages WHERE skill_id=? OR mcp_id=?',
                         (ident, ident)).fetchone()
        return cast(sqlite3.Row | None, row)

    def toggle(self, ident: str, active: bool) -> dict[str, Any]:
        if ident == "humanizer":
            set_enabled(self.kb.settings, ident, active)
            return self.settings_view()["skills"][0]
        with self.kb.db.write() as db:
            package = self._package(db, ident)
            if package is not None:
                if db.execute('UPDATE external_tools SET active=? WHERE id IN (?,?) AND active<>?',
                              (active, package['skill_id'], package['mcp_id'], active)).rowcount:
                    db.execute('UPDATE external_tool_packages SET generation=generation+1 WHERE skill_id=?',
                               (package['skill_id'],))
            elif not db.execute("UPDATE external_tools SET active=? WHERE id=?", (active, ident)).rowcount:
                raise NotFound("This connection or skill is unavailable.")
        return self.get(ident)

    def remove(self, ident: str) -> None:
        with self.kb.db.write() as db:
            package = self._package(db, ident)
            if package is not None:
                db.execute('DELETE FROM external_tools WHERE id IN (?,?)',
                           (package['skill_id'], package['mcp_id']))
                return
            removed = db.execute(
                "DELETE FROM external_tools WHERE id=? RETURNING kind,details", (ident,)
            ).fetchone()
            if removed is None:
                raise NotFound("This connection or skill is unavailable.")
            if removed["kind"] == "skill" and "description" not in json.loads(removed["details"]):
                db.execute(
                    "INSERT OR IGNORE INTO settings(key,value) VALUES(?, 'true')", (LEGACY_SKILL_HISTORY,)
                )

    def skill_session_state(self) -> tuple[frozenset[str], bool]:
        """Availability and evidence of installs made when all active skills went into the prompt."""
        with self.kb.db.read() as db:
            rows = db.execute(
                "SELECT e.id,e.active,e.details,p.generation FROM external_tools e"
                + PACKAGE_JOIN + " WHERE e.kind='skill'"
            ).fetchall()
            had_legacy = db.execute("SELECT 1 FROM settings WHERE key=?", (LEGACY_SKILL_HISTORY,)).fetchone()
        enabled = frozenset(skill_generation(row['id'], row['generation']) for row in rows if row['active'])
        # Catalog rows installed by the inline-prompt implementation have no description field.
        legacy = had_legacy is not None or any(
            "description" not in json.loads(row["details"]) for row in rows
        )
        return enabled, legacy

    def skill_catalog(self) -> list[dict[str, Any]]:
        with self.kb.db.read() as db:
            rows = db.execute(
                "SELECT id,details FROM external_tools WHERE kind='skill' AND active=1 ORDER BY id"
            ).fetchall()
        catalog = []
        for row in rows:
            item = json.loads(row["details"])
            catalog.append({
                "id": row["id"], "name": item["name"], "description": item.get("description", ""),
            })
        return catalog

    def skill_resource(self, ident: str, path: str | None) -> SkillResource:
        if path is not None:
            reference_path(path)
        with self.kb.db.read() as db:
            row = db.execute(
                "SELECT e.details,e.instructions,p.generation,p.resources,p.mcp_id FROM external_tools e"
                + PACKAGE_JOIN + " WHERE e.id=? AND e.kind='skill' AND e.active=1",
                (ident,),
            ).fetchone()
        if row is None:
            raise NotFound("This skill is disabled or unavailable.")
        name = str(json.loads(row['details'])['name'])
        if path is None:
            text = row['instructions']
        else:
            text = json.loads(row['resources']).get(path) if row['resources'] is not None else None
        if not isinstance(text, str):
            raise NotFound('This file is not in the checked skill package.')
        return SkillResource(name, text, row['generation'], row['mcp_id'])

    def skill_is_enabled(self, ident: str, generation: int | None = None) -> bool:
        with self.kb.db.read() as db:
            row = db.execute("SELECT p.generation FROM external_tools e" + PACKAGE_JOIN
                             + " WHERE e.id=? AND e.kind='skill' AND e.active=1", (ident,)).fetchone()
        return row is not None and row['generation'] == generation

    def discover(self) -> list[dict[str, Any]]:
        return [
            {
                "id": item["id"],
                "name": item["name"],
                "recipient": item["recipient"],
                "tool_count": len(item["tools"]),
            }
            for item in self.settings_view()["mcp"]
            if item["active"]
        ]

    def save_file(self, message_id: str, name: str, mime: str, content: bytes) -> FilePart:
        ident = new_id("file")
        with self.kb.db.write() as db:
            db.execute(
                "INSERT INTO chat_result_files(id,message_id,name,mime_type,content) VALUES(?,?,?,?,?)",
                (ident, message_id, name, mime, content),
            )
        return FilePart(ident, name, mime, len(content))

    def file(self, chat_id: str, message_id: str, file_id: str) -> dict[str, Any]:
        with self.kb.db.read() as db:
            row = db.execute(
                "SELECT f.* FROM chat_result_files f JOIN chat_messages m ON m.id=f.message_id "
                "WHERE f.id=? AND m.id=? AND m.chat_id=? AND m.role='assistant'",
                (file_id, message_id, chat_id),
            ).fetchone()
        if row is None:
            raise NotFound("This file is unavailable in this chat.")
        return {
            "id": file_id,
            "name": row["name"],
            "mime_type": row["mime_type"],
            "size": len(row["content"]),
            "data": base64.b64encode(row["content"]).decode("ascii"),
        }


def skill_generation(ident: str, generation: int | None) -> str:
    return ident if generation is None else f'{ident}@{generation}'


def result_file(content: dict[str, Any]) -> tuple[str, str, bytes] | None:
    kind = content.get("type")
    if kind in ("image", "audio"):
        res = content
        raw = res.get("data")
    elif kind == "resource" and isinstance(content.get("resource"), dict):
        res = content["resource"]
        raw = res.get("blob")
    else:
        return None
    mime = res.get("mimeType") or "application/octet-stream"
    if not isinstance(mime, str) or len(mime) > 120:
        raise NameRejected("Invalid file format in the MCP response.")
    uri = str(res.get("uri") or "")
    name = res.get("name") or PurePosixPath(unquote(urlsplit(uri).path)).name
    name = name or {
        "image/png": "result.png",
        "image/jpeg": "result.jpg",
        "application/pdf": "result.pdf",
    }.get(mime, "result.bin")
    if (
        not isinstance(name, str)
        or name in (".", "..")
        or len(name) > 255
        or any(c in "/\\" or ord(c) < 32 for c in name)
    ):
        raise NameRejected("Invalid file name in the MCP response.")
    if isinstance(raw, str):
        try:
            data = base64.b64decode(raw, validate=True)
        except ValueError as error:
            raise NameRejected("The MCP returned invalid file bytes.") from error
    elif isinstance(res.get("text"), str):
        data = res["text"].encode()
    else:
        raise NameRejected("The MCP did not return the original file.")
    if len(data) > MAX_FILE:
        raise NameRejected("The result file exceeds 8 MB.")
    return name, mime, data
