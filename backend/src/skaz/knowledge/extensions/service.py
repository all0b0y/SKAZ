"""Check sources, bind installation to the checked bytes/recipient, and retain profile-local settings."""

from __future__ import annotations

import asyncio
import base64
import json
import secrets
import sqlite3
import time
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import unquote, urlsplit
from urllib.request import url2pathname

from ...native_io import disk_call
from ...secrets import MemorySecretStore, SecretStore
from ..chats.model import FilePart
from ..errors import NameRejected, NameTaken, NotFound
from ..ids import new_id
from ..keyed_locks import KeyedLocks
from ..service import KnowledgeService
from ..skills import skill
from ..skills.settings import is_enabled, set_enabled
from .consent import clean_text, public_recipient
from .folders import MAIN_FILE, SkillFolders
from .github import GitHub, GitHubBusy, Place, pick, place, skills_in
from .results import ChatResults
from .skill_source import MAX_SKILL, assess, direct_url
from .stdio import command_line
from .transport import BeforeSend, McpSession, Transport, address, local

# Trust roots ship with SKAZ. No unapproved URL becomes an endorsed publisher automatically.
SKILL_SOURCES: dict[str, dict[str, str]] = {}
MCP_SOURCES: frozenset[str] = frozenset()
MAX_FILE = 8 * 1024 * 1024
CATALOG_TIMEOUT_S = 35
LEGACY_SKILL_HISTORY = "external_skills.legacy_inline"
PAPER_UNDO_SECONDS = 15.0
PAPER_UNDO_LIMIT = 8


def _local_skill(url: str) -> tuple[dict[str, Any], str]:
    try:
        parsed = urlsplit(url)
        path = Path(url2pathname(parsed.path))
        if (parsed.netloc or parsed.query or parsed.fragment or not path.is_absolute()
                or path.name != "SKILL.md" or path.is_symlink() or not path.is_file()):
            raise NameRejected("Select a local SKILL.md file.")
        with path.open("rb") as handle:
            raw = handle.read(MAX_SKILL + 1)
    except (OSError, ValueError) as error:
        raise NameRejected("Could not read the selected SKILL.md.") from error
    details, instructions = assess(raw, url, None)
    details["publisher"] = "Local file"
    return details, instructions


@dataclass
class Check:
    url: str
    details: dict[str, Any]
    instructions: str
    expires: float
    #: What is stored as the source when it is more exact than the link itself.
    source: str = ""
    #: A skill's other files by their path inside its folder.
    files: Mapping[str, bytes] = field(default_factory=dict)
    #: ``{"env": {name: value}}`` or ``{"headers": {name: value}}``. Goes to the vault only.
    keys: Mapping[str, dict[str, str]] = field(default_factory=dict, repr=False)


@dataclass(frozen=True)
class SkillChoice:
    """A repository with several skills: ``name`` and ``url`` of each."""

    skills: list[dict[str, str]]


@dataclass
class _Removed:
    """Everything a removal took away, held in memory while it can be undone."""

    row: sqlite3.Row
    files: dict[str, bytes]
    keys: str | None = field(repr=False)


def _server_name(source: str) -> str:
    return "mcp:" + source


class Extensions:
    def __init__(self, kb: KnowledgeService, vault: SecretStore | None = None) -> None:
        self.kb = kb
        self.transport = Transport()
        self.folders = SkillFolders(kb.data_dir)
        #: Keys of connected apps, encrypted next to the provider keys.
        self.vault: SecretStore = vault or MemorySecretStore()
        #: Values the user typed on an open card, by its id. Read once by the waiting call.
        self.typed: dict[str, dict[str, str]] = {}
        self.results = ChatResults()
        self.skill_sources = SKILL_SOURCES
        self.mcp_sources = MCP_SOURCES
        self._checks: dict[str, Check] = {}
        self._catalogs = KeyedLocks()
        # The event loop owns these short-lived snapshots. No source or credential goes to Paper.
        self._removals: dict[str, tuple[_Removed, asyncio.TimerHandle]] = {}

    async def check_desktop(self, kind: str, url: str) -> dict[str, Any]:
        """Only the desktop tool chooser can check local packages and selected SKILL.md files."""
        if kind == "skill" and url.startswith("file:///"):
            details, instructions = await disk_call(_local_skill, url)
            return self._ticket(Check(url, details, instructions, 0))
        if kind == "mcp" and url.startswith(("npx ", "uvx ")):
            return self._ticket(await self.check_server(url))
        return await self.check(kind, url)

    async def check(self, kind: str, url: str) -> dict[str, Any]:
        address(url)
        if kind == "mcp":
            return self._ticket(await self.check_server(url))
        if kind != "skill":
            raise NameRejected("Unknown source type.")
        found = await self.find_skill(url)
        if isinstance(found, SkillChoice):
            names = ", ".join(item["name"] for item in found.skills[:12])
            raise NameRejected(f"This repository has {len(found.skills)} skills: {names}. "
                               "Use the link to the folder of one of them.")
        return self._ticket(found)

    async def check_server(self, source: str, keys: Mapping[str, dict[str, str]] | None = None) -> Check:
        """Start or reach a server once and read what it can do."""
        package = source.startswith(("npx ", "uvx "))
        exact = command_line(source) if package else address(source)
        given = {name: value for name, value in (keys or {}).items() if value}
        async with self.transport.session(exact, discover=True, **given) as remote:  # type: ignore[arg-type]
            tools = await remote.tools()
        trust = ("unverified" if package else "local" if local(remote.url)
                 else "verified" if remote.url in self.mcp_sources else "unverified")
        return Check(source, {
            "kind": "mcp", "name": remote.name[:200], "recipient": exact if package else remote.url,
            "trust": trust, "tools": tools,
            "warning": ("This package runs on your computer when its tools are read or used." if package
                        else "Unverified MCP publisher." if trust == "unverified" else None),
            **({"keys": sorted(name for part in given.values() for name in part)} if given else {}),
        }, "", 0, source=exact, keys=given)

    async def find_skill(self, url: str) -> Check | SkillChoice:
        """Everything of the skill behind a link. Nothing is saved yet."""
        at = place(address(url))
        pin = self.skill_sources.get(url)
        if at is None:
            packet = await self.transport.request(direct_url(url), limit=MAX_SKILL)
            details, text = await disk_call(assess, packet.content, packet.url, pin)
            return Check(url, details, text, 0)
        if at.file and at.path.rpartition("/")[2].casefold() != MAIN_FILE.casefold():
            raise NameRejected("This file is not a skill. Use the link to a SKILL.md or to its folder.")
        github = GitHub(self.transport)
        folder = at.path.rpartition("/")[0] if at.file else at.path
        try:
            entries = await github.files(at)
        except GitHubBusy:
            if not at.file:
                raise
            main, left_out = at.path, None
            files = {MAIN_FILE: await github.text(at, at.path, limit=MAX_SKILL)}
        else:
            skills = skills_in(entries, folder)
            if not skills:
                raise NameRejected("There is no SKILL.md behind this link.")
            chosen = pick(Place(at.owner, at.repo, at.ref, folder), skills)
            if chosen is None:
                return SkillChoice([{"name": item.folder.rpartition("/")[2] or at.repo,
                                     "url": at.folder(item.folder)} for item in skills])
            main, folder = chosen.main, chosen.folder
            files, left_out = await github.package(at, chosen, entries)
        raw = files.pop(MAIN_FILE)
        details, text = await disk_call(assess, raw, at.raw(main), pin, files)
        details["left_out"] = left_out
        return Check(url, details, text, 0, source=at.folder(folder), files=files)

    def _ticket(self, checked: Check) -> dict[str, Any]:
        now = time.monotonic()
        self._checks = {k: v for k, v in self._checks.items() if v.expires > now}
        if len(self._checks) >= 128:
            self._checks.pop(next(iter(self._checks)))
        token = secrets.token_urlsafe(24)
        checked.expires = now + 300
        self._checks[token] = checked
        return {**checked.details, "check_id": token}

    async def add(self, url: str, check_id: str, acknowledge: bool) -> dict[str, Any]:
        checked = self._checks.get(check_id)
        if not checked or checked.expires < time.monotonic() or checked.url != url:
            raise NameTaken("The address changed or the check expired. Check the source again.")
        if checked.details["kind"] == "mcp" and checked.details["trust"] == "unverified" and not acknowledge:
            raise NameRejected("Confirm the unverified MCP publisher before connecting.")
        self._checks.pop(check_id)
        return await disk_call(self.save, checked)

    @staticmethod
    def attached_skill(ident: str, raw: bytes) -> Check:
        source = f"attachment:{ident}"
        details, instructions = assess(raw, source, None)
        details["recipient"] = "SKILL.md"
        return Check(source, details, instructions, 0)

    def save(self, checked: Check) -> dict[str, Any]:
        """Put a checked source into the profile: files into the skills folder, keys into the vault."""
        ident = new_id("ext")
        details = dict(checked.details)
        source = checked.source or checked.url
        if self.find(details["kind"], source):
            raise NameTaken("This source has already been added.")
        if details["kind"] == "skill":
            details["files"] = sorted(checked.files)
            details["folder"] = self.folders.save(
                details["name"], {**checked.files, MAIN_FILE: checked.instructions.encode()})
        if checked.keys:
            self.vault.set(_server_name(ident), json.dumps(dict(checked.keys)))
        try:
            self._insert(ident, source, details, checked.instructions)
        except BaseException:
            self._drop_files(ident, details)
            raise
        return {**details, "id": ident, "url": source, "active": True}

    def _drop_files(self, ident: str, details: Mapping[str, Any]) -> None:
        if folder := details.get("folder"):
            self.folders.remove(folder)
        if details.get("keys"):
            self.vault.delete(_server_name(ident))

    def _insert(self, ident: str, source: str, details: dict[str, Any], instructions: str) -> None:
        try:
            with self.kb.db.write() as db:
                db.execute(
                    "INSERT INTO external_tools(id,kind,url,details,instructions) VALUES(?,?,?,?,?)",
                    (ident, details["kind"], source, json.dumps(details), instructions),
                )
        except sqlite3.IntegrityError as error:
            raise NameTaken("This source has already been added.") from error

    @asynccontextmanager
    async def open(self, item: Mapping[str, Any], *,
                   before_send: BeforeSend | None = None) -> AsyncIterator[McpSession]:
        """A session with a connected app. Its keys leave the vault only for this."""
        keys: dict[str, dict[str, str]] = {}
        if item.get("keys"):
            stored = await disk_call(self.vault.get, _server_name(item["id"]))
            if stored is None:
                raise NameRejected("The saved key of this app could not be read. Connect it again.")
            keys = json.loads(stored)
        async with self.transport.session(
                item["recipient"], before_send=before_send, **keys) as remote:  # type: ignore[arg-type]
            yield remote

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
            row = db.execute("SELECT * FROM external_tools WHERE id=?", (ident,)).fetchone()
        if row is None:
            raise NotFound("This connection or skill is unavailable.")
        return self._item(row)

    def find(self, kind: str, url: str) -> tuple[str, bool] | None:
        """The id of an added source and whether it is on."""
        with self.kb.db.read() as db:
            row = db.execute("SELECT id,active FROM external_tools WHERE kind=? AND url=?",
                             (kind, url)).fetchone()
        return (row["id"], bool(row["active"])) if row else None

    def active_mcp(self, ident: str) -> dict[str, Any]:
        item = self.get(ident)
        if not item["active"] or item["kind"] != "mcp":
            raise NameRejected("This MCP is inactive.")
        label = clean_text(item.get("alias") or item["name"]).casefold()
        with self.kb.db.read() as db:
            other = db.execute(
                "SELECT coalesce(nullif(json_extract(details, '$.alias'),''), "
                "json_extract(details, '$.name')) AS display FROM external_tools "
                "WHERE kind='mcp' AND active=1 AND json_valid(details) AND id!=?", (ident,),
            )
            item["ambiguous"] = any(clean_text(row["display"]).casefold() == label for row in other)
        return item

    async def refresh_mcp(self, ident: str, *, before_send: BeforeSend | None = None) -> dict[str, Any]:
        try:
            async with asyncio.timeout(CATALOG_TIMEOUT_S), self._catalogs.hold(ident):
                item = await disk_call(self.active_mcp, ident)
                recipient = item["recipient"]
                async with self.open(item, before_send=before_send) as remote:
                    tools = await remote.tools()
                return await disk_call(self._save_catalog, ident, recipient, tools, item.get("revision"))
        except TimeoutError as error:
            raise NameRejected("Refreshing the MCP tools timed out. Try again.") from error

    def _save_catalog(self, ident: str, recipient: str, tools: list[dict[str, Any]],
                      revision: str | None = None) -> dict[str, Any]:
        with self.kb.db.write() as db:
            row = db.execute(
                "SELECT * FROM external_tools WHERE id=? AND kind='mcp' AND active=1", (ident,)
            ).fetchone()
            if row is None:
                raise NameRejected("The connection was disabled or removed during the refresh.")
            details = json.loads(row["details"])
            if details["recipient"] != recipient or details.get("revision") != revision:
                raise NameRejected("The connection address changed during the refresh.")
            details["tools"] = tools
            db.execute("UPDATE external_tools SET details=? WHERE id=?", (json.dumps(details), ident))
        return {**details, "id": ident, "url": row["url"], "active": True}

    def change_connection(self, ident: str, *, alias: str | None = None,
                          revoke: bool = False, disable: bool = False) -> dict[str, Any]:
        with self.kb.db.write() as db:
            row = db.execute("SELECT details FROM external_tools WHERE id=? AND kind='mcp'",
                             (ident,)).fetchone()
            if row is None:
                raise NotFound("This connection is unavailable.")
            details = json.loads(row["details"])
            if alias is not None:
                display = clean_text(" ".join(alias.split()))
                revoke = revoke or details.get("alias", "") != display
                details["alias"] = display
            if revoke or disable:
                details["revision"] = secrets.token_hex(12)
                db.execute("DELETE FROM mcp_action_grants WHERE connection_id=?", (ident,))
            db.execute("UPDATE external_tools SET details=?, active=CASE WHEN ? THEN 0 ELSE active END "
                       "WHERE id=?", (json.dumps(details), disable, ident))
        return self.get(ident)

    def toggle(self, ident: str, active: bool) -> dict[str, Any]:
        if ident == "humanizer":
            set_enabled(self.kb.settings, ident, active)
            return self.settings_view()["skills"][0]
        if not active and self.get(ident)["kind"] == "mcp":
            return self.change_connection(ident, disable=True)
        with self.kb.db.write() as db:
            if not db.execute("UPDATE external_tools SET active=? WHERE id=?", (active, ident)).rowcount:
                raise NotFound("This connection or skill is unavailable.")
        return self.get(ident)

    def remove(self, ident: str) -> None:
        self._take(ident)

    def _take(self, ident: str) -> _Removed:
        row = self._delete_row(ident)
        details = json.loads(row["details"])
        removed = _Removed(
            row, self.folders.load(details.get("folder", "")),
            self.vault.get(_server_name(ident)) if details.get("keys") else None)
        self._drop_files(ident, details)
        return removed

    def _delete_row(self, ident: str) -> sqlite3.Row:
        with self.kb.db.write() as db:
            removed: sqlite3.Row | None = db.execute(
                "DELETE FROM external_tools WHERE id=? "
                "RETURNING rowid AS position,id,kind,url,details,instructions,active", (ident,)
            ).fetchone()
            if removed is None:
                raise NotFound("This connection or skill is unavailable.")
            if removed["kind"] == "skill" and "description" not in json.loads(removed["details"]):
                db.execute(
                    "INSERT OR IGNORE INTO settings(key,value) VALUES(?, 'true')", (LEGACY_SKILL_HISTORY,)
                )
            return removed

    def _discard_removal(self, undo_id: str) -> None:
        _, expiry = self._removals.pop(undo_id)
        expiry.cancel()

    async def remove_for_paper(self, ident: str) -> str:
        loop = asyncio.get_running_loop()
        undo_id = secrets.token_urlsafe(24)
        removed = await disk_call(self._take, ident)
        if len(self._removals) >= PAPER_UNDO_LIMIT:
            self._discard_removal(next(iter(self._removals)))
        expiry = loop.call_later(PAPER_UNDO_SECONDS, self._discard_removal, undo_id)
        self._removals[undo_id] = (removed, expiry)
        return undo_id

    async def undo_removal(self, ident: str, undo_id: str) -> None:
        pending = self._removals.get(undo_id)
        if pending is None or pending[0].row["id"] != ident:
            raise NotFound("This undo is no longer available.")
        removed, expiry = pending
        deadline = expiry.when()
        # Claim before yielding so concurrent requests cannot reuse the same authorization.
        self._discard_removal(undo_id)
        if asyncio.get_running_loop().time() >= deadline:
            raise NotFound("This undo is no longer available.")
        await disk_call(self._restore, removed)

    def _restore(self, removed: _Removed) -> None:
        row = dict(removed.row)
        details = json.loads(row["details"])
        if removed.files:
            details["folder"] = self.folders.save(details["name"], removed.files)
            row["details"] = json.dumps(details)
        if removed.keys is not None:
            self.vault.set(_server_name(row["id"]), removed.keys)
        try:
            self._restore_row(row)
        except BaseException:
            self._drop_files(row["id"], details)
            raise

    def _restore_row(self, row: dict[str, Any]) -> None:
        # SQLite may have reused the last rowid. Only the display position can change.
        # Keep the original id and let both uniqueness constraints protect newer installs.
        try:
            with self.kb.db.write() as db:
                db.execute(
                    "INSERT INTO external_tools(rowid,id,kind,url,details,instructions,active) VALUES("
                    "CASE WHEN EXISTS(SELECT 1 FROM external_tools WHERE rowid=:position) "
                    "THEN NULL ELSE :position END, :id,:kind,:url,:details,:instructions,:active)",
                    row,
                )
        except sqlite3.IntegrityError:
            raise NameTaken("This connection or skill has already been added.") from None

    def skill_session_state(self) -> tuple[frozenset[str], bool]:
        """Availability and evidence of installs made when all active skills went into the prompt."""
        with self.kb.db.read() as db:
            rows = db.execute(
                "SELECT id,active,details FROM external_tools WHERE kind='skill'"
            ).fetchall()
            had_legacy = db.execute("SELECT 1 FROM settings WHERE key=?", (LEGACY_SKILL_HISTORY,)).fetchone()
        enabled = frozenset(row["id"] for row in rows if row["active"])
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

    def skill_text(self, ident: str, file: str | None = None) -> tuple[str, str, list[str]]:
        """Name, the text of ``SKILL.md`` or of another file, and the other files there are."""
        with self.kb.db.read() as db:
            row = db.execute(
                "SELECT details,instructions FROM external_tools WHERE id=? AND kind='skill' AND active=1",
                (ident,),
            ).fetchone()
        if row is None:
            raise NotFound("This skill is disabled or unavailable.")
        details = json.loads(row["details"])
        folder, files = str(details.get("folder", "")), list(details.get("files", []))
        if file and file != MAIN_FILE:
            if file not in files:
                raise NotFound("This skill has no such file. Its files are listed when you read the skill.")
            text = self.folders.read(folder, file).decode("utf-8", errors="replace")
        else:
            try:
                text = self.folders.read(folder, MAIN_FILE).decode("utf-8", errors="replace")
            except (NotFound, OSError):
                text = str(row["instructions"])  # installed before SKAZ had the folder, or it was cleaned
        return str(details["name"]), text, files

    def skill_is_enabled(self, ident: str) -> bool:
        with self.kb.db.read() as db:
            return db.execute(
                "SELECT 1 FROM external_tools WHERE id=? AND kind='skill' AND active=1", (ident,)
            ).fetchone() is not None

    def active_catalog(self) -> list[dict[str, Any]]:
        """One local snapshot for discovery. Calls recheck the exact tool and recipient."""
        with self.kb.db.read() as db:
            rows = db.execute(
                "SELECT id,url,details,active FROM external_tools "
                "WHERE kind='mcp' AND active=1 AND json_valid(details) ORDER BY rowid"
            ).fetchall()
        return [self._item(row) for row in rows]

    @staticmethod
    def connection_summary(item: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": item["id"],
            "name": clean_text(item["name"]),
            "alias": clean_text(item.get("alias") or item["name"]),
            "recipient": public_recipient(item["recipient"]),
            "purpose": [clean_text(t.get("description") or t["name"])[:160] for t in item["tools"][:3]],
            "tool_count": len(item["tools"]),
        }

    def discover(self) -> list[dict[str, Any]]:
        return [self.connection_summary(item) for item in self.active_catalog()]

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
