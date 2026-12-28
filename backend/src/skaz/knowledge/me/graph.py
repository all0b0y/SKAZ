"""The isolated Me Graph vault and its single-writer transactions.

Small graphs use one encrypted snapshot. Large graphs publish a manifest over
immutable encrypted parts so ordinary chat turns need no episode bodies.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import ExitStack, contextmanager, suppress
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal, TypeVar
from uuid import uuid4

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, ValidationError

from ..ids import utc_now
from ..store.database import KnowledgeDatabase
from . import ID_PATTERN, MAX_VERSIONS, PROFILE, SKILL_CAP, MeConflict, MeError, MeNotFound, archive
from .erasure import Erasure, exchange_ids
from .experience import Attempt, Outcome, ReplyExperience, forget_component, updated, withdraw
from .observations import (
    SHARED_CHAT,
    Admission,
    Hypothesis,
    Ledger,
    Receipt,
    Surface,
    TrustedEvent,
    forget,
    reduce_event,
    retract,
    revocation_key,
    revoked,
)
from .vault import MeVault, MeVaultUnreadable

_T = TypeVar("_T")

Area = Literal["chat", "practice", "personal"]
EntryKind = Literal["instruction", "fact", "procedure", "legacy_import"]
Origin = Literal["user", "agent", "restore"]
Phase = Literal["preparing", "verified", "graph"]
GRAPH_ACTIVE = "me-graph.active"
_IDLE_EXPIRY_BATCH = 128


@contextmanager
def _profile_mutex(path: Path, *, directory: bool = False) -> Iterator[None]:
    flags = os.O_RDONLY if directory else os.O_CREAT | os.O_RDWR
    descriptor = os.open(path, flags, 0o600)
    try:
        if sys.platform == "win32":
            import msvcrt

            msvcrt.locking(descriptor, msvcrt.LK_LOCK, 1)
            try:
                yield
            finally:
                with suppress(OSError):
                    os.lseek(descriptor, 0, os.SEEK_SET)
                    msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(descriptor, fcntl.LOCK_EX)
            yield
    finally:
        os.close(descriptor)


class GraphUnavailable(MeError):
    code = "recovery_required"
    status_code = 503

    def __init__(self) -> None:
        super().__init__("Your Me entries could not be opened. Chat still works without personalization.")


class ErasePending(GraphUnavailable):
    code = "erase_pending"

    def __init__(self) -> None:
        MeError.__init__(self, "Memory cleanup is unfinished. Retry to finish erasing both memories.")


class _Record(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


class GraphControls(_Record):
    enabled: bool = True
    personal: bool = True
    study_chosen: bool = False
    chat_chosen: bool = False
    study_previous: bool | None = None
    chat_previous: bool | None = None
    study: bool = False
    chat: bool = False
    epoch: str = Field(default_factory=lambda: uuid4().hex)
    study_epoch: str = Field(default_factory=lambda: uuid4().hex)
    chat_epoch: str = Field(default_factory=lambda: uuid4().hex)

    def learning_epoch(self, surface: Surface) -> str | None:
        if not self.enabled:
            return None
        if surface == "study":
            return self.study_epoch if self.study else None
        return self.chat_epoch if self.chat else None


class GraphEntry(_Record):
    id: str
    revision: int
    text: str
    area: Area
    kind: EntryKind
    origin: Origin = "user"
    enabled: bool = True
    deleted: bool = False
    created_at: str | None = None
    scope: str | None = None
    source_ref: str | None = None
    title: str | None = None
    description: str | None = None
    summary: str | None = None
    legacy_kind: str | None = None
    provenance_unknown: bool = False
    restored_agent_text: bool = False
    renamed_by_user: bool = False
    source_chats: frozenset[str] = frozenset()
    source_messages: frozenset[str] = frozenset()


class GraphEdit(_Record):
    entry_id: str
    before: int
    after: int
    action: Literal["create", "append", "replace", "delete"]
    chat_id: str
    message_id: str
    undone: bool = False


class SourceChange(_Record):
    receipt: str = Field(default_factory=lambda: uuid4().hex)
    sources: frozenset[str]
    scope: str | None = None
    keep_experience: bool = False


class PendingRevocations(_Record):
    sources: frozenset[str] = frozenset()
    scopes: frozenset[str] = frozenset()
    discard_sources: frozenset[str] = frozenset()
    preserve: frozenset[str] = frozenset()
    staged: SourceChange | None = None

    def add(self, sources: frozenset[str], scope: str | None, keep_experience: bool) -> PendingRevocations:
        scopes = self.scopes | {scope} if scope is not None else self.scopes
        preserve = self.preserve
        if scope is not None:
            if not keep_experience:
                preserve = preserve - {scope}
            elif scope not in self.scopes:
                preserve = preserve | {scope}
        discard = self.discard_sources if keep_experience and scope else self.discard_sources | sources
        return PendingRevocations(sources=self.sources | sources, scopes=scopes,
                                  preserve=preserve, discard_sources=discard)


class GraphState(_Record):
    schema_version: Literal[2] = 2
    generation: str = Field(default_factory=lambda: uuid4().hex)
    last_erase: str | None = None
    phase: Phase = "graph"
    revision: int = 0
    entries_revision: int | None = None
    migration_revision: int = 0
    legacy_digest: str | None = None
    controls: GraphControls = Field(default_factory=GraphControls)
    entries: dict[str, list[GraphEntry]] = Field(default_factory=dict)
    edits: dict[str, GraphEdit] = Field(default_factory=dict)
    removed_sources: frozenset[str] = frozenset()
    removed_scopes: frozenset[str] = frozenset()
    ledger: Ledger = Field(default_factory=Ledger)
    replies: ReplyExperience = Field(default_factory=ReplyExperience)
    reply_revisions: dict[str, int] = Field(default_factory=dict)
    expiry_pending_at: AwareDatetime | None = None

    def reply_revision(self, name: str) -> int:
        # Original v2 supplied only the global version. Freeze it on the next write.
        return self.reply_revisions.get(name, self.revision)


class _LegacyVersion(BaseModel):
    version: int = Field(ge=1)
    text: str
    created_at: str
    source: Origin
    chat_id: str | None = None
    summary: str | None = None


class _LegacySkill(BaseModel):
    id: str = Field(pattern=ID_PATTERN)
    kind: Literal["profile", "how_to_work", "search", "skill"]
    title: str
    description: str
    enabled: bool
    deleted: bool
    created_at: str | None
    version: int = Field(ge=0)
    versions: list[_LegacyVersion]


class _LegacyEdit(BaseModel):
    id: str
    skill_id: str
    skill_title: str | None = None
    before: int = Field(ge=0)
    after: int = Field(ge=0)
    action: Literal["create", "append", "replace", "delete"]
    chat_id: str
    message_id: str
    undone: bool = False


class _Legacy(BaseModel):
    v: Literal[1]
    enabled: bool
    skills: list[_LegacySkill]
    edits: list[_LegacyEdit]


def _kind(area: Area) -> EntryKind:
    return "fact" if area == "personal" else "instruction"


def _tokens(text: str) -> str:
    return " " + " ".join(re.findall(r"\w+", text.casefold())) + " "


def _carries_fragment(current: str, fragment: str) -> bool:
    """v1 knew only whole revisions. Keep ownership across merged lines and punctuation edits."""
    if not fragment.strip():
        return False
    if fragment in current:
        return True
    terms = fragment.split()
    return any(" " + " ".join(terms[i:i + 3]) + " " in current for i in range(len(terms) - 2))


def _trace_history(rows: list[GraphEntry], edits: list[_LegacyEdit | GraphEdit]) -> list[GraphEntry]:
    """Reconstruct old records once. An append owns its suffix, not the pre-existing manual text."""
    by_version = {edit.after: edit for edit in edits if edit.after != edit.before}
    result: list[GraphEntry] = []
    fragments: list[tuple[str, frozenset[str], frozenset[str]]] = []
    for row in rows:
        edit = by_version.get(row.revision)
        chats = row.source_chats
        messages = row.source_messages
        unknown = row.provenance_unknown
        unconfirmed = row.restored_agent_text
        if edit:
            chats |= {edit.chat_id}
            if not row.source_ref:
                messages |= {edit.message_id}
        if row.origin == "agent" and row.scope:
            chats |= {row.scope}
        previous = result[-1] if result else None
        exact = next((old for old in reversed(result) if old.text == row.text), None)
        if row.origin == "restore" and not exact:
            unknown = True
        if row.origin == "agent" and not chats and not row.source_ref:
            unknown = True
        if row.source_ref and previous and previous.source_ref == row.source_ref:
            chats |= previous.source_chats
            messages |= previous.source_messages
        # A historical restore must inherit the chosen version, not the last writer's chat.
        if exact and not edit:
            chats |= exact.source_chats
            messages |= exact.source_messages
            unknown |= exact.provenance_unknown
            if row.origin == "restore":
                unconfirmed |= exact.origin == "agent" or exact.restored_agent_text
            if row.area != exact.area or row.scope != exact.scope:
                unknown = True
        else:
            added = row.text
            if edit and edit.action == "append" and edit.before:
                if (previous and previous.revision == edit.before
                        and row.text.startswith(previous.text + "\n")):
                    added = row.text[len(previous.text) + 1:]
                    unknown |= previous.provenance_unknown
                else:
                    unknown = True
            current = _tokens(row.text)
            if chats or messages:
                for line in added.splitlines():
                    fragment = _tokens(line)
                    if fragment.strip():
                        fragments.append((fragment, chats, messages))
            for fragment, owners, sources in fragments:
                if _carries_fragment(current, fragment):
                    chats |= owners
                    messages |= sources
            if previous and edit and edit.action == "append":
                chats |= previous.source_chats
                messages |= previous.source_messages
        result.append(row.model_copy(update={
            "source_chats": chats, "source_messages": messages, "provenance_unknown": unknown,
            "restored_agent_text": unconfirmed,
        }))
    return result


def _with_provenance(state: GraphState) -> GraphState:
    """Old published v2 had receipts but no per-version chat dependencies."""
    grouped: dict[str, list[_LegacyEdit | GraphEdit]] = {}
    for receipt in state.edits.values():
        grouped.setdefault(receipt.entry_id, []).append(receipt)
    return state.model_copy(update={"entries": {
        key: _trace_history(rows, grouped.get(key, [])) for key, rows in state.entries.items()
    }})


def _borrows_text(history: list[GraphEntry], text: str) -> bool:
    """An independent replacement can retain an earlier, verifiably manual original."""
    current = _tokens(text)
    if current == _tokens(history[-1].text):
        return True
    independent: set[str] = set()
    for row in history:
        if not (row.source_ref or row.source_chats or row.source_messages or row.provenance_unknown):
            independent.update(_tokens(line) for line in row.text.splitlines())
        else:
            for line in row.text.splitlines():
                fragment = _tokens(line)
                if fragment not in independent and _carries_fragment(current, fragment):
                    return True
    return False


def _import_entry(skill: _LegacySkill, edits: list[_LegacyEdit]) -> list[GraphEntry]:
    revisions = [v.version for v in skill.versions]
    if revisions != sorted(set(revisions)) or skill.version != max(revisions, default=0):
        raise GraphUnavailable()
    area: Area = "personal" if skill.kind == "profile" else "chat"
    # Only Settings could rename a procedure after creation. Keep the evidence,
    # never a second copy of the original name in the graph.
    renamed = skill.kind == "skill" and any(
        edit.action == "create" and edit.skill_title is not None
        and _tokens(edit.skill_title) not in _tokens(skill.title) for edit in edits
    )
    versions = skill.versions or [
        _LegacyVersion.model_construct(version=0, text="", created_at=skill.created_at, source="user")
    ]
    result: list[GraphEntry] = []
    for version in versions:
        kind: EntryKind = "legacy_import"
        if version.source == "user":
            if skill.kind == "skill":
                kind = "procedure"
            elif skill.kind != "search" and "\n" not in version.text.strip():
                kind = _kind(area)
        result.append(GraphEntry(
            id=skill.id, revision=version.version, text=version.text, area=area, kind=kind,
            origin=version.source, enabled=skill.enabled, created_at=version.created_at,
            deleted=skill.deleted and version.version == skill.version,
            source_chats=frozenset({version.chat_id}) if version.chat_id else frozenset(),
            title=skill.title, description=skill.description, renamed_by_user=renamed,
            summary=version.summary, legacy_kind=skill.kind,
        ))
    return _trace_history(result, list(edits))


def _candidate(data: dict[str, Any]) -> GraphState:
    legacy = _Legacy.model_validate(data)
    by_skill: dict[str, list[_LegacyEdit]] = {}
    for edit in legacy.edits:
        by_skill.setdefault(edit.skill_id, []).append(edit)
    entries = {skill.id: _import_entry(skill, by_skill.get(skill.id, [])) for skill in legacy.skills}
    edits = {
        edit.id: GraphEdit(
            entry_id=edit.skill_id, before=edit.before, after=edit.after, action=edit.action,
            chat_id=edit.chat_id, message_id=edit.message_id, undone=edit.undone,
        )
        for edit in legacy.edits
    }
    if len(entries) != len(legacy.skills) or len(edits) != len(legacy.edits):
        raise GraphUnavailable()
    profile = entries.get(PROFILE)
    revision = max((rows[-1].revision for rows in entries.values()), default=0)
    digest = hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    return GraphState(
        phase="preparing", revision=revision, migration_revision=revision, legacy_digest=digest,
        controls=GraphControls(enabled=legacy.enabled, personal=profile is None or profile[-1].enabled),
        entries=entries, edits=edits,
    )


def _validate_v2(raw: dict[str, Any]) -> GraphState:
    """Missing permissions in an existing snapshot must not become new-profile defaults."""
    controls = raw.get("controls")
    if not isinstance(controls, dict) or not {"revision", "entries", "edits"} <= raw.keys():
        raise GraphUnavailable()
    for name in ("enabled", "personal", "study", "chat"):
        if not isinstance(controls.get(name), bool):
            raise GraphUnavailable()
    for name in ("epoch", "study_epoch", "chat_epoch"):
        if not isinstance(controls.get(name), str) or not controls[name]:
            raise GraphUnavailable()
    if "generation" not in raw:
        # Early v2 persisted an epoch but no distinct erase generation.
        raw["generation"] = hashlib.sha256(controls["epoch"].encode()).hexdigest()[:32]
    # Derive the same paused epochs on every opening, without rewriting an old vault on read.
    paused = False
    for source in ("study", "chat"):
        chosen = f"{source}_chosen"
        if chosen in controls and not isinstance(controls[chosen], bool):
            raise GraphUnavailable()
        if controls.get(chosen) is True or (chosen in controls and not controls[source]):
            continue
        controls[f"{source}_previous"] = controls[source]
        controls[source] = False
        field = f"{source}_epoch"
        controls[field] = hashlib.sha256(f"pause:{source}:{controls[field]}".encode()).hexdigest()[:32]
        paused = True
    if paused:
        controls["epoch"] = hashlib.sha256(f"pause:{controls['epoch']}".encode()).hexdigest()[:32]
    state = GraphState.model_validate(raw)
    if not state.generation or not 0 <= state.migration_revision <= state.revision:
        raise GraphUnavailable()
    if state.entries_revision is not None and not 0 <= state.entries_revision <= state.revision:
        raise GraphUnavailable()
    for key, rows in state.entries.items():
        if not rows:
            raise GraphUnavailable()
        previous = -1
        for row in rows:
            if row.id != key or not previous < row.revision <= state.revision:
                raise GraphUnavailable()
            previous = row.revision
    return state


def _reply_versions(state: GraphState, new: ReplyExperience) -> dict[str, int]:
    old = state.replies
    versions = state.reply_revisions.copy()
    if not versions:
        versions = dict.fromkeys(old.counts(), state.revision)
    if old is new:
        return versions
    affected: set[str] = set(old.disabled ^ new.disabled)
    for key in old.retained.keys() | new.retained.keys():
        if old.retained.get(key) != new.retained.get(key):
            affected.add(key)
    for key in old.attempts.keys() | new.attempts.keys():
        before, after = old.attempts.get(key), new.attempts.get(key)
        if before is after:
            continue
        if before and after:
            prior, current = before.outcomes(), after.outcomes()
            for name in prior.keys() | current.keys():
                if (prior.get(name) != current.get(name)
                        or before.reactions.get(name) != after.reactions.get(name)):
                    affected.add(name)
        elif before is not None:
            affected.update(before.outcomes())
        elif after is not None:
            affected.update(after.outcomes())
    for key in versions:
        if (old.disabled ^ new.disabled).intersection(key.split(" + ")):
            affected.add(key)
    return {**versions, **dict.fromkeys(affected, state.revision + 1)}


def _advance(state: GraphState, *, revoke: bool = False, **change: Any) -> GraphState:
    if revoke:
        change["controls"] = change.get("controls", state.controls).model_copy(update={"epoch": uuid4().hex})
    entries_revision = state.entries_revision if state.entries_revision is not None else state.revision
    if "entries" in change:
        entries_revision = state.revision + 1
    if "replies" in change or not state.reply_revisions:
        change["reply_revisions"] = _reply_versions(state, change.get("replies", state.replies))
    return state.model_copy(update={
        "revision": state.revision + 1, "entries_revision": entries_revision, **change,
    })


class MeGraphStore:
    def __init__(self, directory: Path, *, clock: Callable[[], str] = utc_now,
                 admitted: frozenset[Admission] = frozenset(), new_profile: bool = False,
                 unknown_reply_lifetime: timedelta | None = None,
                 database: KnowledgeDatabase | None = None,
                 source_committed: Callable[[str], bool] | None = None) -> None:
        self.directory = directory
        self._database = database
        self._recovery: tuple[str, float, tuple[int, ...]] | None = None
        self._source_committed = source_committed
        self.admitted = admitted
        self.vault = MeVault(directory, name="me-graph.enc", key="me-graph.key")
        self._legacy = MeVault(directory)
        self._revocations = MeVault(directory, name="me-revocations.enc", key="me-revocations.key")
        self._ready = directory / GRAPH_ACTIVE
        self._erasing = directory / "me-graph.erasing"
        self._clock = clock
        if unknown_reply_lifetime is not None and unknown_reply_lifetime <= timedelta():
            raise ValueError("Unknown reply lifetime must be positive.")
        # No destructive policy is enabled by default. The age is measured from trusted storage time.
        self._reply_lifetime = unknown_reply_lifetime
        self._reply_due: tuple[str, int, datetime | None] | None = None
        self._snapshot: tuple[tuple[int, ...], GraphState] | None = None
        self._parts: archive.Parts | None = None

    @contextmanager
    def _locked(self, *, legacy: bool = False) -> Iterator[None]:
        try:
            self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            # Both writers lock the vault directory first. A v1-only installation
            # can erase its last file without unlinking a mutex another writer holds.
            with ExitStack() as held:
                if sys.platform == "win32":
                    # Windows byte-range locks require a file. Keep it in this
                    # installation's data directory, outside the erasable secrets.
                    path = self.directory.with_name(f".{self.directory.name}.me-graph.lock")
                    held.enter_context(_profile_mutex(path))
                else:
                    held.enter_context(_profile_mutex(self.directory, directory=True))
                # Keep interoperation with graph writers using the original lock.
                lock = self.directory / "me-graph.lock"
                if not legacy or lock.exists():
                    held.enter_context(_profile_mutex(lock))
                yield
        except (OSError, MeVaultUnreadable, ValidationError) as error:
            raise GraphUnavailable() from error

    def _sync_dir(self) -> None:
        if sys.platform == "win32":
            return
        descriptor = os.open(self.directory, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)

    def _mark(self, path: Path) -> None:
        if not path.exists():
            descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(descriptor)
            self._sync_dir()

    def _signature(self) -> tuple[int, ...]:
        info = self.vault.path.stat()
        key = self.vault.key_path.stat()
        return (info.st_ino, info.st_ctime_ns, info.st_mtime_ns, info.st_size,
                key.st_ino, key.st_ctime_ns, key.st_mtime_ns, key.st_size, *archive.signature(self.directory))

    def _write(self, next_state: GraphState, *, packed: archive.Parts | None = None) -> GraphState:
        parts: archive.Parts | None
        if packed is not None:
            self._sync_dir()
            parts = packed
        elif self._snapshot is not None and self._snapshot[1].ledger is next_state.ledger and self._parts:
            parts = self._parts
        else:
            parts = archive.Parts.publish(self.vault, next_state.generation, next_state.ledger, self._parts)
            if parts:
                self._sync_dir()
        if parts is None:
            raw = next_state.model_dump(mode="json")
        else:
            raw = next_state.model_dump(mode="json", exclude={
                "ledger": {"patterns", "episodes", "receipts", "history"},
            })
            raw.update(schema_version=3, parts=parts.model_dump(mode="json"))
        self.vault.write(raw)
        self._sync_dir()
        if parts is not None and parts is not self._parts:
            # Never return the private writer's unguarded mappings to a caller.
            ledger = parts.bind(self.vault, next_state.generation, next_state.ledger,
                                barriers=(self._revocations.path, self._erasing))
            next_state = next_state.model_copy(update={"ledger": ledger})
        if archive.prune(self.directory, parts):
            self._sync_dir()
        self._parts = parts
        self._snapshot = self._signature(), next_state
        return next_state

    def _legacy_source(self) -> dict[str, Any] | None:
        raw = self._legacy.read(strict=True)
        if raw is None and self._legacy.unreadable_path.exists():
            raise GraphUnavailable()
        return raw

    def _cutover(self, pending: GraphState | None) -> GraphState:
        legacy = self._legacy_source()
        if legacy is None:
            if pending is not None or self._ready.exists():
                raise GraphUnavailable()
            return self._write(GraphState())
        candidate = _candidate(legacy)
        if pending is None:
            pending = self._write(candidate)
        if (pending.legacy_digest, pending.revision, pending.migration_revision, pending.edits) != (
            candidate.legacy_digest, candidate.revision, candidate.migration_revision, candidate.edits
        ):
            raise GraphUnavailable()
        if (
            (pending.controls.enabled, pending.controls.personal)
            != (candidate.controls.enabled, candidate.controls.personal)
            or pending.controls.study or pending.controls.chat
        ):
            raise GraphUnavailable()
        # Validate the actual encrypted copy before publishing it.
        if self._decode() != pending:
            raise GraphUnavailable()
        if pending.entries != candidate.entries:
            # An unpublished early-v2 import stored the source chat in scope. Prove
            # every old field against v1 before filling the new provenance fields.
            original = _Legacy.model_validate(legacy)
            upgraded: dict[str, list[GraphEntry]] = {}
            for skill in original.skills:
                scopes = {v.version: v.chat_id for v in skill.versions}
                proposed = [item.model_copy(update={"scope": scopes.get(item.revision)})
                            for item in candidate.entries[skill.id]]
                expected = [item.model_copy(update={"legacy_kind": None, "source_chats": frozenset(),
                                                    "source_messages": frozenset(),
                                                    "restored_agent_text": False, "renamed_by_user": False})
                            for item in proposed]
                if pending.entries.get(skill.id) not in (expected, proposed):
                    raise GraphUnavailable()
                upgraded[skill.id] = proposed
            if pending.entries.keys() != upgraded.keys():
                raise GraphUnavailable()
            pending = pending.model_copy(update={"entries": upgraded})
        if pending.phase == "preparing":
            pending = self._write(pending.model_copy(update={"phase": "verified"}))
        if self._legacy_source() != legacy:
            raise GraphUnavailable()
        return self._write(pending.model_copy(update={"phase": "graph"}))

    def _decode(self) -> GraphState:
        self._reply_due = None
        raw = self.vault.read(strict=True)
        if raw is None or raw.get("schema_version") not in (2, 3):
            raise GraphUnavailable()
        parts = None
        if raw["schema_version"] == 3:
            # This manifest is a publication boundary. A missing revocation set
            # must never be mistaken for the empty default of an earlier schema.
            active = raw.get("ledger")
            if (raw.get("phase") != "graph" or not isinstance(active, dict)
                    or set(active) != {"retained_chat", "suppressed", "forgotten"}
                    or not {"generation", "replies", "removed_sources", "removed_scopes"} <= raw.keys()):
                raise GraphUnavailable()
            parts = archive.Parts.model_validate(raw.pop("parts", None))
            raw["schema_version"] = 2
        early = "generation" not in raw
        state = _validate_v2(raw)
        if parts:
            ledger = parts.bind(self.vault, state.generation, state.ledger,
                                barriers=(self._revocations.path, self._erasing))
            state = state.model_copy(update={"ledger": ledger})
        if archive.prune(self.directory, parts):
            self._sync_dir()
        self._parts = parts
        if early and self._ready.exists():
            return _with_provenance(state)
        return state

    def _open_locked(self, *, idle: bool = False) -> GraphState:
        if self._erasing.exists():
            return self._finish_erase()
        if self.vault.path.exists():
            signature = self._signature()
            state = (
                self._snapshot[1] if self._snapshot is not None and self._snapshot[0] == signature
                else self._decode()
            )
            self._snapshot = signature, state
        else:
            if self._ready.exists() or archive.signature(self.directory):
                raise GraphUnavailable()
            state = self._cutover(None)
        if state.phase != "graph" or (state.legacy_digest and not self._ready.exists()):
            state = self._cutover(state)
        if state.legacy_digest and self._legacy.path.exists():
            self._verify_legacy(state)
        self._mark(self._ready)
        # The v1 copy is available for recovery up to the first graph write.
        if state.legacy_digest and state.revision > state.migration_revision:
            self._purge_legacy()
        state = self._apply_revocations(state) if self._revocations.path.exists() else state
        self._recovery = None
        return self._maintain_replies(state, idle=idle)

    @contextmanager
    def protected_snapshot(self) -> Iterator[GraphState]:
        """Lock order for short commits is profile, then SQLite. Never reenter or await."""
        with self._locked():
            yield self._open_locked()

    def open(self) -> GraphState:
        with self._locked():
            return self._open_locked()

    def needs_migration(self) -> bool:
        return not self._ready.exists() and self._legacy.path.exists()

    def retry(self) -> GraphState:
        with self._locked():
            self._snapshot = None
            return self._open_locked()

    def current_epoch(self) -> str:
        return self.open().controls.epoch

    def source_epoch(self, source: Surface) -> str | None:
        return self.open().controls.learning_epoch(source)

    def observe(self, event: TrustedEvent) -> Receipt:
        with self._locked():
            state = self._open_locked()
            if (state.controls.learning_epoch(event.producer) != event.epoch
                    or revoked(event.source_ref, state.removed_sources)
                    or any(revoked(key, state.removed_sources) for key in event.dependencies)
                    or revoked(event.scope, state.removed_scopes)
                    or (event.scope == SHARED_CHAT and revoked(event.session_id, state.removed_scopes))):
                return "ignored"
            result, ledger = reduce_event(state.ledger, event, datetime.fromisoformat(self._clock()),
                                          state.revision + 1)
            if result == "accepted":
                self._commit(state, ledger=ledger)
            return result

    def _reply_time(self) -> datetime:
        instant = datetime.fromisoformat(self._clock())
        if instant.tzinfo is None:
            raise GraphUnavailable()
        return instant.astimezone(UTC)

    def _maintain_replies(self, state: GraphState, *, idle: bool) -> GraphState:
        """Bound idle deletions. Finish any pending expiry before exposing a snapshot to a reader."""
        lifetime = self._reply_lifetime
        if lifetime is None or not state.replies.attempts:
            return state
        now = self._reply_time()
        if state.expiry_pending_at:
            # A restart with the clock set back must not make the rest of a batch eligible.
            now = max(now, state.expiry_pending_at)
        due = self._reply_due
        if due and due[:2] == (state.generation, state.revision) and (due[2] is None or now < due[2]):
            return state
        next_due = None
        expired: set[str] = set()
        migrated: dict[str, Attempt] = {}
        pending = False
        for key, item in state.replies.attempts.items():
            if any(v.outcome != "unknown" for v in item.reactions.values()):
                continue
            if item.recorded_at is None:
                migrated[key] = item.model_copy(update={"recorded_at": now})
            saved = item.recorded_at or now
            if now - saved >= lifetime:
                if idle and len(expired) >= _IDLE_EXPIRY_BATCH:
                    pending = True
                    continue
                expired.add(key)
            else:
                deadline = saved + lifetime
                next_due = deadline if next_due is None else min(next_due, deadline)
        if migrated or expired or state.expiry_pending_at:
            kept = {key: migrated.get(key, item) for key, item in state.replies.attempts.items()
                    if key not in expired}
            state = self._commit(
                state, replies=state.replies.model_copy(update={"attempts": kept}), revoke=bool(expired),
                removed_sources=state.removed_sources.union(map(revocation_key, expired)),
                expiry_pending_at=now if pending else None,
            )
        self._reply_due = None if pending else (state.generation, state.revision, next_due)
        return state

    def maintain_replies(self) -> None:
        """Run bounded maintenance outside turn selection, under the same publication lock."""
        with self._locked():
            state = self._open_locked(idle=True)
            if self._parts and not state.expiry_pending_at:
                packed = self._parts.compact(self.vault)
                if packed:
                    self._write(state, packed=packed)

    def record_reply(self, item: Attempt) -> None:
        with self._locked():
            state = self._open_locked()
            if (item.epoch != state.controls.learning_epoch("chat")
                    or revoked(item.chat, state.removed_scopes)
                    or any(revoked(key, state.removed_sources) for key in (item.answer, item.question))
                    or item.answer in state.replies.attempts):
                return
            item = item.model_copy(update={"recorded_at": self._reply_time()})
            attempts = {**state.replies.attempts, item.answer: item}
            replies = state.replies.model_copy(update={"attempts": attempts})
            self._commit(state, replies=replies)

    def react(self, answer: str, epoch: str, source: str, seq: int, reactions: dict[str, Outcome]) -> None:
        with self._locked():
            state = self._open_locked()
            item = state.replies.attempts.get(answer)
            if (item is None or epoch != item.epoch or epoch != state.controls.learning_epoch("chat")
                    or revoked(source, state.removed_sources)):
                return
            revised = updated(item, reactions, source, seq)
            if revised is not item:
                attempts = {**state.replies.attempts, answer: revised}
                replies = state.replies.model_copy(update={"attempts": attempts})
                self._commit(state, replies=replies)

    def manage_reply(self, name: str, revision: int, *, enabled: bool | None = None,
                     correction: str | None = None) -> GraphState:
        with self._locked():
            state = self._open_locked()
            memory = state.replies
            if name not in memory.counts():
                raise MeNotFound("This observed response no longer exists.")
            self._expect(state.reply_revision(name), revision)
            if enabled is not None or correction is not None:
                disabled = (memory.disabled - {name}
                            if enabled and correction is None else memory.disabled | {name})
                change: dict[str, Any] = {}
                if correction is not None:
                    new = GraphEntry(id=uuid4().hex, revision=state.revision + 1, text=self._text(correction),
                                     area="chat", kind="instruction", created_at=self._clock())
                    self._unique(state, new)
                    change["entries"] = {**state.entries, new.id: [new]}
                return self._commit(state, replies=memory.model_copy(update={"disabled": disabled}),
                                    revoke=True, **change)
            replies, removed = forget_component(memory, name)
            return self._commit(state, replies=replies, revoke=True,
                                removed_sources=state.removed_sources.union(map(revocation_key, removed)))

    def _verify_legacy(self, state: GraphState) -> None:
        raw = self._legacy_source()
        if raw is None or _candidate(raw).legacy_digest != state.legacy_digest:
            raise GraphUnavailable()

    def _purge_legacy(self) -> None:
        if any(path.exists() for path in (self._legacy.path, self._legacy.key_path,
                                         self._legacy.unreadable_path)):
            # A v1 blob without its key looks like a late unverified write on restart.
            # First retire the already verified copy durably, then retire its key.
            self._legacy.path.unlink(missing_ok=True)
            self._sync_dir()
            self._legacy.erase()
            self._sync_dir()

    def _commit(self, state: GraphState, **change: Any) -> GraphState:
        next_state = self._write(_advance(state, **change))
        if state.legacy_digest and self._legacy.path.exists():
            self._verify_legacy(state)
            self._purge_legacy()
        return next_state

    @staticmethod
    def current(state: GraphState, entry_id: str, *, hidden: bool = False) -> GraphEntry:
        rows = state.entries.get(entry_id)
        if not rows or (rows[-1].deleted and not hidden):
            raise MeNotFound("This Me entry no longer exists.")
        return rows[-1]

    @staticmethod
    def _expect(actual: int, expected: int) -> None:
        if actual != expected:
            raise MeConflict("Me changed. Refresh and try again.", "stale_revision")

    @staticmethod
    def _text(text: str) -> str:
        clean = text.strip()
        if not clean or len(clean) > SKILL_CAP or "\x00" in clean:
            raise MeError("Enter a fact or instruction within the supported length.")
        return clean

    @staticmethod
    def contains(state: GraphState, text: str, area: Area, scope: str | None, *,
                 excluding: str | None = None) -> bool:
        identity = " ".join(text.casefold().split()), area, scope
        for rows in state.entries.values():
            other = rows[-1]
            if (other.id != excluding and not other.deleted
                    and (" ".join(other.text.casefold().split()), other.area, other.scope) == identity):
                return True
        return False

    @classmethod
    def _unique(cls, state: GraphState, entry: GraphEntry) -> None:
        if not entry.deleted and entry.text and cls.contains(
                state, entry.text, entry.area, entry.scope, excluding=entry.id):
            raise MeConflict("This instruction or fact is already in Me.", "duplicate_entry")

    def set_controls(self, expected_revision: int, **change: bool) -> GraphState:
        with self._locked():
            state = self._open_locked()
            self._expect(state.revision, expected_revision)
            if not change.keys() <= {"enabled", "personal", "study", "chat"}:
                raise MeError("Unsupported permission.")
            for source in ("study", "chat"):
                if source in change:
                    change[f"{source}_chosen"] = True
            controls = state.controls.model_copy(update=change)
            if controls == state.controls:
                return state
            epochs = {}
            if controls.enabled != state.controls.enabled or controls.study != state.controls.study:
                epochs["study_epoch"] = uuid4().hex
            if controls.enabled != state.controls.enabled or controls.chat != state.controls.chat:
                epochs["chat_epoch"] = uuid4().hex
            controls = controls.model_copy(update=epochs)
            return self._commit(state, revoke=True, controls=controls)

    def create(self, *, text: str, area: Area, expected_revision: int | None = None) -> GraphEntry:
        with self._locked():
            state = self._open_locked()
            if expected_revision is not None:
                self._expect(state.revision, expected_revision)
            entry = GraphEntry(
                id=uuid4().hex, revision=state.revision + 1, text=self._text(text), area=area,
                kind=_kind(area), created_at=self._clock(),
            )
            self._unique(state, entry)
            self._commit(state, entries={**state.entries, entry.id: [entry]})
            return entry

    def remember(self, *, text: str, area: Area, chat_id: str, source_id: str, answer_id: str,
                 epoch: str, scoped: bool = True) -> str:
        """Keep what the user said in a chat message. ``scoped``: only in that chat; otherwise in every
        chat. Either way the entry goes when its message or chat is deleted (``source_ref``)."""
        with self._locked():
            state = self._open_locked()
            if not state.controls.enabled or state.controls.epoch != epoch:
                raise MeConflict("Me access changed during this answer.")
            if revoked(source_id, state.removed_sources) or revoked(chat_id, state.removed_scopes):
                raise MeNotFound("This source is no longer available to Me.")
            for key, receipt in state.edits.items():
                if receipt.chat_id != chat_id or receipt.undone or receipt.entry_id not in state.entries:
                    continue
                saved = state.entries[receipt.entry_id][-1]
                if (saved.source_ref == source_id and saved.revision == receipt.after
                        and saved.text == self._text(text) and saved.area == area
                        and saved.scope == (chat_id if scoped else None)):
                    return key
            if any(item.source_ref == source_id for rows in state.entries.values() for item in rows):
                raise MeConflict("This message already has a Me edit.")
            entry = GraphEntry(
                id=uuid4().hex, revision=state.revision + 1, text=self._text(text), area=area,
                kind=_kind(area), created_at=self._clock(), scope=chat_id if scoped else None,
                source_ref=source_id, source_chats=frozenset({chat_id}),
            )
            self._unique(state, entry)
            edit_id = uuid4().hex
            edit = GraphEdit(entry_id=entry.id, before=0, after=entry.revision, action="create",
                             chat_id=chat_id, message_id=answer_id)
            self._commit(state, entries={**state.entries, entry.id: [entry]},
                         edits={**state.edits, edit_id: edit})
            return edit_id

    def _pending(self) -> PendingRevocations:
        pending = PendingRevocations.model_validate(self._revocations.read(strict=True) or {})
        change = pending.staged
        if change is None:
            return pending
        if self._source_committed is None:
            raise GraphUnavailable()
        if self._source_committed(change.receipt):
            return pending.add(change.sources, change.scope, change.keep_experience)
        return pending.model_copy(update={"staged": None})

    def _save_pending(self, pending: PendingRevocations) -> None:
        self._revocations.write(pending.model_dump(mode="json"))
        self._sync_dir()

    def change_source(self, change: SourceChange, operation: Callable[[str], _T]) -> _T:
        """Fence the SQLite mutation under the vault lock; recovery checks its actual commit."""
        with self._locked():
            pending = self._pending()
            if self._source_committed is None:
                raise GraphUnavailable()
            self._save_pending(pending.model_copy(update={"staged": change}))
            return operation(change.receipt)

    def revoke_sources(self, source_ids: set[str], *, scope: str | None = None,
                       keep_experience: bool = False) -> bool:
        """Fence a removal that the authoritative source has already accepted."""
        if not source_ids and scope is None:
            return False
        with self._locked():
            self._save_pending(self._pending().add(frozenset(source_ids), scope, keep_experience))
            return True

    def _apply_revocations(self, state: GraphState) -> GraphState:
        pending = self._pending()
        removed_edits = {key for key, edit in state.edits.items()
                         if edit.chat_id in pending.scopes or edit.message_id in pending.sources}
        # v1 deletion of a custom procedure changed only its visibility. It did
        # not author the text at that revision or any later user replacement.
        affected = {(edit.entry_id, edit.after) for key, edit in state.edits.items()
                    if key in removed_edits and edit.before != edit.after}
        for key, rows in state.entries.items():
            for row in rows:
                if (row.source_ref in pending.sources or row.scope in pending.scopes
                        or row.source_chats & pending.scopes or row.source_messages & pending.sources):
                    affected.add((key, row.revision))
        affected_ids = {key for key, _ in affected}
        # The public snapshot already refuses reads while the withdrawal is pending.
        # Only the lock holder can load its original contributions for subtraction.
        prior = (self._parts.bind(self.vault, state.generation, state.ledger, barriers=())
                 if self._parts else state.ledger)
        ledger = retract(prior, pending.sources, pending.scopes, state.revision + 1,
                         preserve=pending.preserve, discard_sources=pending.discard_sources)
        if ledger is prior:
            ledger = state.ledger
        sources = frozenset(map(revocation_key, pending.sources))
        scopes = frozenset(map(revocation_key, pending.scopes))
        replies = withdraw(state.replies, pending.sources, pending.scopes,
                          pending.preserve, pending.discard_sources)
        changed = bool(affected or removed_edits) or ledger is not state.ledger or replies != state.replies
        if changed or not sources <= state.removed_sources or not scopes <= state.removed_scopes:
            changes: dict[str, Any] = {}
            if affected or removed_edits:
                entries = state.entries.copy()
                remapped: dict[str, str] = {}
                edited = {state.edits[key].entry_id for key in removed_edits
                          if state.edits[key].action != "delete"}
                created = {state.edits[key].entry_id for key in removed_edits
                           if state.edits[key].action == "create"}
                for key in affected_ids:
                    rows = entries.pop(key, [])
                    kept = [row for row in rows if (key, row.revision) not in affected]
                    if not kept:
                        continue
                    if kept[-1] != rows[-1]:
                        # Keep older history, without silently making it current again.
                        kept.append(GraphEntry(id=key, revision=state.revision + 1, text="",
                                               area=rows[-1].area, kind=rows[-1].kind,
                                               deleted=True, enabled=False))
                    # A v1 skill shares its latest description across all versions. Any write
                    # by the removed author could have supplied it. Only creation also sets
                    # a title and derives the skill's public ID from the words of that title.
                    if key in edited and any(v.legacy_kind == "skill" for v in rows):
                        if key in created:
                            remapped[key] = uuid4().hex
                            kept = [v.model_copy(update={
                                "id": remapped[key], "title": v.title if v.renamed_by_user else None,
                                "summary": None, "description": None,
                            }) for v in kept]
                        else:
                            kept = [v.model_copy(update={"description": None}) for v in kept]
                    entries[remapped.get(key, key)] = kept
                changes["entries"] = entries
                changes["edits"] = {
                    k: (v.model_copy(update={"entry_id": remapped[v.entry_id]})
                        if v.entry_id in remapped else v)
                    for k, v in state.edits.items()
                    if k not in removed_edits and (v.entry_id, v.before) not in affected
                    and (v.entry_id, v.after) not in affected
                    and remapped.get(v.entry_id, v.entry_id) in entries
                }
            state = self._commit(
                state, removed_sources=state.removed_sources | sources,
                removed_scopes=state.removed_scopes | scopes,
                ledger=ledger, replies=replies, revoke=changed, **changes,
            )
        self._revocations.path.unlink()
        self._sync_dir()
        return state

    def update(self, entry_id: str, expected_revision: int, *, text: str | None = None,
               area: Area | None = None, enabled: bool | None = None,
               independent: bool = False) -> GraphEntry:
        with self._locked():
            state = self._open_locked()
            item = self.current(state, entry_id)
            self._expect(item.revision, expected_revision)
            change: dict[str, Any] = {}
            if item.scope and area and (area == "practice") != (item.area == "practice"):
                raise MeError("A chat and a practice deck have different scopes. Create a new entry instead.")
            if independent:
                if not text or _borrows_text(state.entries[item.id], text):
                    raise MeError("An independent replacement must replace the original text.")
                manual_title = item.renamed_by_user or (
                    item.legacy_kind == "skill" and not any(
                        edit.entry_id == item.id and edit.action == "create" for edit in state.edits.values()
                    )
                )
                preserve_kind = manual_title or item.legacy_kind == "search"
                change.update(source_ref=None, source_chats=frozenset(), source_messages=frozenset(),
                              summary=None, description=None, title=item.title if manual_title else None,
                              legacy_kind=item.legacy_kind if preserve_kind else None,
                              provenance_unknown=False)
            if text is not None:
                target_area = area or item.area
                kind = _kind(target_area)
                if item.legacy_kind == "search":
                    kind = "legacy_import"
                elif (item.kind == "procedure" or item.legacy_kind == "skill") and target_area != "personal":
                    kind = "procedure"
                change.update(text=self._text(text), area=target_area, origin="user", kind=kind,
                              restored_agent_text=False)
            elif area is not None and area != item.area:
                raise MeError("Review the entry text before changing where it applies.")
            if enabled is not None:
                change["enabled"] = enabled
            if item == item.model_copy(update=change):
                return item
            return self._revise(state, item, **change)

    def _revise(self, state: GraphState, item: GraphEntry, *, edits: dict[str, GraphEdit] | None = None,
                **change: Any) -> GraphEntry:
        new = item.model_copy(update={"revision": state.revision + 1, "created_at": self._clock(), **change})
        self._unique(state, new)
        entries = {**state.entries, item.id: [*state.entries[item.id], new]}
        self._commit(state, entries=entries, edits=state.edits if edits is None else edits, revoke=True)
        return new

    @staticmethod
    def can_restore(current: GraphEntry, old: GraphEntry) -> bool:
        return (not old.deleted and not old.provenance_unknown
                and old.id == current.id and old.revision < current.revision
                and old.area == current.area and old.scope == current.scope
                and old.kind == current.kind and old.legacy_kind == current.legacy_kind)

    def restore(self, entry_id: str, expected_revision: int, revision: int) -> GraphEntry:
        with self._locked():
            state = self._open_locked()
            item = self.current(state, entry_id)
            self._expect(item.revision, expected_revision)
            old = next((v for v in state.entries[entry_id] if v.revision == revision and not v.deleted), None)
            if old is None:
                raise MeNotFound("This Me revision no longer exists.")
            if not self.can_restore(item, old):
                raise MeConflict("These versions have different access rules.", "restore_scope_conflict")
            return self._revise(state, old, enabled=item.enabled and old.enabled)

    def forget(self, entry_id: str, expected_revision: int) -> GraphState:
        with self._locked():
            state = self._open_locked()
            item = self.current(state, entry_id)
            self._expect(item.revision, expected_revision)
            sources = {v.source_ref for v in state.entries[entry_id] if v.source_ref is not None}
            return self._commit(
                state, entries={k: v for k, v in state.entries.items() if k != entry_id},
                edits={k: v for k, v in state.edits.items() if v.entry_id != entry_id},
                removed_sources=state.removed_sources.union(map(revocation_key, sources)), revoke=True,
            )

    @staticmethod
    def pattern(state: GraphState, pattern_id: str) -> Hypothesis:
        item = state.ledger.patterns.get(pattern_id)
        if item is None:
            raise MeNotFound("This Me pattern no longer exists.")
        return item

    @staticmethod
    def _revise_pattern(
        state: GraphState, item: Hypothesis, suppressed: frozenset[str],
    ) -> tuple[Ledger, Hypothesis]:
        new = item.model_copy(update={"revision": state.revision + 1})
        history = (*state.ledger.history.get(item.id, ()), new)[-MAX_VERSIONS:]
        ledger = state.ledger.model_copy(update={
            "patterns": {**state.ledger.patterns, item.id: new},
            "history": {**state.ledger.history, item.id: history},
            "suppressed": suppressed,
        })
        return ledger, new

    def set_pattern_enabled(self, pattern_id: str, expected_revision: int, enabled: bool) -> Hypothesis:
        with self._locked():
            state = self._open_locked()
            item = self.pattern(state, pattern_id)
            self._expect(item.revision, expected_revision)
            suppressed = state.ledger.suppressed
            suppressed = suppressed - {item.id} if enabled else suppressed | {item.id}
            ledger, new = self._revise_pattern(state, item, suppressed)
            self._commit(state, ledger=ledger, revoke=True)
            return new

    def correct_pattern(self, pattern_id: str, expected_revision: int, *,
                        text: str, area: Area) -> GraphEntry:
        with self._locked():
            state = self._open_locked()
            item = self.pattern(state, pattern_id)
            self._expect(item.revision, expected_revision)
            expected_area = "practice" if item.family == "study_revision" else "chat"
            if area != expected_area:
                raise MeError("A correction applies in the same area as the pattern.")
            ledger, _ = self._revise_pattern(state, item, state.ledger.suppressed | {item.id})
            entry = GraphEntry(
                id=uuid4().hex, revision=state.revision + 1, text=self._text(text), area=area,
                kind=_kind(area), created_at=self._clock(),
                scope=None if item.scope == SHARED_CHAT else item.scope,
            )
            self._unique(state, entry)
            self._commit(state, entries={**state.entries, entry.id: [entry]}, ledger=ledger, revoke=True)
            return entry

    def forget_pattern(self, pattern_id: str, expected_revision: int) -> GraphState:
        with self._locked():
            state = self._open_locked()
            item = self.pattern(state, pattern_id)
            self._expect(item.revision, expected_revision)
            ledger = forget(state.ledger, item, state.revision + 1)
            return self._commit(state, ledger=ledger, revoke=True)

    def undo(self, edit_id: str) -> GraphEntry:
        with self._locked():
            state = self._open_locked()
            edit = state.edits.get(edit_id)
            if edit is None:
                raise MeNotFound("This change can no longer be undone.")
            if edit.undone:
                raise MeConflict("This change was already undone.", "already_undone")
            item = self.current(state, edit.entry_id, hidden=True)
            self._expect(item.revision, edit.after)
            edits = {**state.edits, edit_id: edit.model_copy(update={"undone": True})}
            if edit.action == "create" and edit.before == 0:
                return self._revise(state, item, edits=edits, deleted=True, enabled=False,
                                    text="", summary=None, title=None, description=None)
            if (edit.action == "delete" and edit.before == edit.after and item.deleted
                    and item.legacy_kind == "skill" and not item.provenance_unknown):
                return self._revise(state, item, edits=edits, deleted=False)
            old = next((v for v in state.entries[item.id] if v.revision == edit.before), None)
            if old is None and edit.before != 0:
                raise MeNotFound("This change can no longer be undone.")
            if old is None:
                return self._revise(state, item, edits=edits, text="", origin="restore", kind="legacy_import")
            # Imported agent edits may wrap the original user instruction as legacy_import.
            legacy_undo = (not old.provenance_unknown and item.legacy_kind is not None
                           and item.legacy_kind == old.legacy_kind
                           and item.kind == "legacy_import" and item.area == old.area
                           and item.scope == old.scope and not old.deleted)
            if not self.can_restore(item, old) and not legacy_undo:
                raise MeConflict("This change cannot be undone here.", "restore_scope_conflict")
            return self._revise(state, old, edits=edits, deleted=False, enabled=item.enabled and old.enabled)

    def _finish_erase(self) -> GraphState:
        self._snapshot = None
        try:
            raw = self._erasing.read_bytes()
            if not raw:  # legacy crash marker, no surviving preferences
                return self._start_erase(GraphControls(enabled=False, personal=False),
                                         int(uuid4().hex[:12], 16), uuid4().hex)
            plan = Erasure.model_validate_json(raw)
            self._legacy.erase()
            self._revocations.erase()
            self.vault.erase()
            archive.prune(self.directory)
            self._parts = None
            for path in self.directory.glob(".me-*.tmp"):
                path.unlink(missing_ok=True)
            controls = GraphControls(enabled=plan.enabled, personal=plan.personal)
            state = self._write(GraphState(
                controls=controls, revision=plan.revision, generation=plan.generation,
                last_erase=plan.operation,
            ))
            self._mark(self._ready)
            if GraphState.model_validate(self.vault.read(strict=True)) != state:
                raise ErasePending()
            plan.clear(self._database)
            self._erasing.unlink()
            self._sync_dir()
            self._recovery = None
            return state
        except (sqlite3.Error, OSError, MeVaultUnreadable, ValidationError) as error:
            raise ErasePending() from error

    def _start_erase(self, controls: GraphControls, revision: int, operation: str) -> GraphState:
        plan = Erasure(operation=operation, revision=revision, enabled=controls.enabled,
                       personal=controls.personal)
        try:
            if self._database is not None:
                # Serialize other SQLite writers until the boundary and fence are durable.
                with self._database.transaction() as conn:
                    plan = plan.model_copy(update={"boundary": exchange_ids(conn)})
                    plan.publish(self._erasing)
                    self._sync_dir()
            else:
                plan.publish(self._erasing)
                self._sync_dir()
        except (sqlite3.Error, OSError) as error:
            if self._erasing.exists():
                raise ErasePending() from error
            raise GraphUnavailable() from error
        return self._finish_erase()

    def erase(self, expected_revision: int, operation: str | None = None) -> GraphState:
        with self._locked():
            state = self._open_locked()
            if operation and operation == state.last_erase:
                return state
            self._expect(state.revision, expected_revision)
            return self._start_erase(state.controls, state.revision + 1, operation or uuid4().hex)

    def _failure_signature(self) -> tuple[int, ...]:
        result: list[int] = []
        paths = [self._ready]
        for vault in (self.vault, self._legacy, self._revocations):
            paths.extend((vault.path, vault.key_path, vault.unreadable_path))
        for path in paths:
            try:
                info = path.stat()
            except FileNotFoundError:
                result.append(-1)
            else:
                result.extend((info.st_ino, info.st_ctime_ns, info.st_size))
        return (*result, *archive.signature(self.directory))

    def recovery_token(self) -> str | None:
        with self._locked():
            if self._erasing.exists():
                return None
            signature = self._failure_signature()
            try:
                self._open_locked()
            except (GraphUnavailable, MeVaultUnreadable, ValidationError, FileNotFoundError):
                if signature == self._failure_signature():
                    token = uuid4().hex
                    self._recovery = token, time.monotonic() + 300, signature
                    return token
            return None

    def reset_recovery(self, token: str) -> GraphState:
        with self._locked():
            receipt, self._recovery = self._recovery, None
            if (receipt and receipt[0] == token and time.monotonic() < receipt[1]
                    and not self._erasing.exists() and receipt[2] == self._failure_signature()):
                try:
                    self._open_locked()
                except (GraphUnavailable, MeVaultUnreadable, ValidationError, FileNotFoundError):
                    if receipt[2] == self._failure_signature():
                        return self._start_erase(GraphControls(enabled=False, personal=False),
                                                 int(uuid4().hex[:12], 16), uuid4().hex)
            raise MeConflict("The recovery confirmation is no longer valid.", "stale_revision")
