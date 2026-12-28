"""Immutable encrypted parts referenced by the graph vault, under its single-writer lock.

Publishing the vault is the only commit point. A chat needs the current pattern index but
never the episode bodies. Maintenance packs one page without changing the logical history.
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
import zlib
from collections.abc import Callable, Iterator, Mapping
from functools import cached_property
from pathlib import Path
from typing import Any, Literal, TypeVar
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .observations import Hypothesis, Ledger
from .vault import MeVault, MeVaultUnreadable

_PART = re.compile(r"me-graph-[0-9a-f]{32}\.part")
_LARGE = 1024
_BUCKETS = 16
_PAGE_BYTES = 256 * 1024
_Field = Literal["episodes", "history", "receipts"]
_FIELDS: tuple[_Field, ...] = ("episodes", "history", "receipts")
_T = TypeVar("_T")


def _stat(path: Path) -> tuple[int, ...]:
    stat = path.lstat()
    return stat.st_ino, stat.st_ctime_ns, stat.st_mtime_ns, stat.st_size


def _files(directory: Path) -> Iterator[Path]:
    return (p for p in directory.iterdir() if _PART.fullmatch(p.name))


def signature(directory: Path) -> tuple[int, ...]:
    return tuple(number for path in sorted(_files(directory)) for number in _stat(path))


def prune(directory: Path, live: Parts | None = None) -> bool:
    """Reclaim interrupted writes only after validating the current generation, or during erase."""
    keep = {part.name for part in live.files()} if live else set()
    changed = False
    for path in _files(directory):
        if path.name not in keep:
            path.unlink()
            changed = True
    return changed


class _Part(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str = Field(pattern=r"^me-graph-[0-9a-f]{32}\.part$")
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")
    stamp: tuple[int, ...]

    @classmethod
    def create(cls, vault: MeVault, payload: dict[str, Any]) -> _Part:
        name = f"me-graph-{uuid4().hex}.part"
        part = MeVault(vault.dir, name=name, key=vault.key_path.name)
        part.write(payload)
        if part.read(strict=True) != payload:
            raise MeVaultUnreadable("Graph part verification failed.")
        return cls(name=name, digest=hashlib.sha256(part.path.read_bytes()).hexdigest(),
                   stamp=_stat(part.path))

    def check(self, vault: MeVault) -> None:
        # Normal opens need only metadata. Changed metadata (including a restored copy)
        # requires checking the encrypted bytes against the authenticated manifest.
        path = vault.dir / self.name
        if path.is_symlink() or (_stat(path) != self.stamp
                                 and hashlib.sha256(path.read_bytes()).hexdigest() != self.digest):
            raise MeVaultUnreadable("Graph history changed outside the vault.")

    def read(self, vault: MeVault) -> dict[str, Any]:
        self.check(vault)
        raw = MeVault(vault.dir, name=self.name, key=vault.key_path.name).read(strict=True)
        if raw is None:
            raise MeVaultUnreadable("Graph history is missing.")
        return raw


def _json(data: dict[str, Any]) -> bytes:
    # ASCII lets page boundaries split even a long UTF-8 field without decoding a partial character.
    return json.dumps(data, ensure_ascii=True, separators=(",", ":")).encode("ascii")


class _Page(_Part):
    field: _Field
    tag: str = Field(pattern=r"^[0-9a-f]{64}$")
    packed: bool

    @classmethod
    def store(cls, vault: MeVault, field: _Field, data: bytes, *, packed: bool) -> _Page:
        content = base64.b64encode(zlib.compress(data)) if packed else data
        part = _Part.create(vault, {"content": content.decode("ascii")})
        page = cls(**part.model_dump(), field=field, tag=hashlib.sha256(data).hexdigest(), packed=packed)
        if packed and page.load(vault) != data:
            raise MeVaultUnreadable("Graph page verification failed.")
        return page

    def load(self, vault: MeVault) -> bytes:
        raw = self.read(vault)
        content = raw.get("content")
        if not isinstance(content, str) or not content.isascii() or len(content) > 2 * _PAGE_BYTES:
            raise MeVaultUnreadable("Invalid graph page.")
        data = content.encode("ascii")
        if self.packed:
            try:
                decoder = zlib.decompressobj()
                data = decoder.decompress(base64.b64decode(data, validate=True), _PAGE_BYTES + 1)
            except (ValueError, zlib.error) as error:
                raise MeVaultUnreadable("Cannot unpack graph page.") from error
            if not decoder.eof or decoder.unused_data:
                raise MeVaultUnreadable("Incomplete graph page.")
        if len(data) > _PAGE_BYTES or hashlib.sha256(data).hexdigest() != self.tag:
            raise MeVaultUnreadable("Incorrect graph page.")
        return data


def _sequence(pages: tuple[_Page, ...]) -> str:
    # Content identity is stable across packing, but changes on removal, reordering or withdrawal.
    return hashlib.sha256("".join(p.field + p.tag for p in pages).encode()).hexdigest()


class _Pages(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    pages: tuple[_Page, ...] = Field(min_length=3)
    sequence: str

    @classmethod
    def publish(cls, vault: MeVault, payload: dict[str, Any], previous: _Pages | None) -> _Pages:
        by_field = {field: [p for p in previous.pages if p.field == field] if previous else []
                    for field in _FIELDS}
        pages = []
        for field in _FIELDS:
            data = _json(payload[field])
            old = by_field[field]
            for index, start in enumerate(range(0, len(data), _PAGE_BYTES)):
                chunk = data[start:start + _PAGE_BYTES]
                if index < len(old) and old[index].tag == hashlib.sha256(chunk).hexdigest():
                    pages.append(old[index])
                else:
                    pages.append(_Page.store(vault, field, chunk, packed=False))
        saved = tuple(pages)
        return cls(pages=saved, sequence=_sequence(saved))

    def check(self) -> None:
        if (self.sequence != _sequence(self.pages)
                or tuple(dict.fromkeys(p.field for p in self.pages)) != _FIELDS):
            raise MeVaultUnreadable("Invalid graph page sequence.")

    def read(self, vault: MeVault) -> dict[str, Any]:
        self.check()
        result: dict[str, Any] = {}
        for field in _FIELDS:
            data = b"".join(page.load(vault) for page in self.pages if page.field == field)
            try:
                result[field] = json.loads(data)
            except ValueError as error:
                raise MeVaultUnreadable("Invalid graph history.") from error
        return result

    def compact(self, vault: MeVault) -> _Pages | None:
        for i, old in enumerate(self.pages):
            if not old.packed:
                page = _Page.store(vault, old.field, old.load(vault), packed=True)
                pages = (*self.pages[:i], page, *self.pages[i + 1:])
                return self.model_copy(update={"pages": pages})
        return None


def _index_sequence(index: tuple[_Part, ...], tags: tuple[str, ...]) -> str:
    ordered = [(part.name, part.digest, tag) for part, tag in zip(index, tags, strict=True)]
    return hashlib.sha256(_json({"buckets": ordered})).hexdigest()


class Parts(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    generation: str
    index: tuple[_Part, ...] = Field(min_length=_BUCKETS, max_length=_BUCKETS)
    past: _Part | _Pages
    index_tags: tuple[str, ...] = ()
    index_sequence: str | None = None

    def files(self) -> tuple[_Part, ...]:
        past = self.past.pages if isinstance(self.past, _Pages) else (self.past,)
        return (*self.index, *past)

    @classmethod
    def publish(cls, vault: MeVault, generation: str, ledger: Ledger,
                previous: Parts | None = None) -> Parts | None:
        if max(len(ledger.patterns), len(ledger.episodes), len(ledger.receipts)) < _LARGE:
            return None
        if previous and previous.generation != generation:
            previous = None
        # The per-pattern JSON is validated on publication and decoded by ID on lookup.
        buckets: list[dict[str, Any]] = [{} for _ in range(_BUCKETS)]
        for ordinal, (key, item) in enumerate(ledger.patterns.items()):
            row = item.model_dump_json()
            if item.id != key or Hypothesis.model_validate_json(row) != item:
                raise MeVaultUnreadable("Invalid pattern index.")
            buckets[_bucket(key)][key] = [ordinal, row]
        tags = tuple(hashlib.sha256(_json(rows)).hexdigest() for rows in buckets)
        index = tuple(
            previous.index[i] if previous and previous.index_tags and previous.index_tags[i] == tags[i]
            else _Part.create(vault, rows) for i, rows in enumerate(buckets)
        )
        old = previous.past if previous and isinstance(previous.past, _Pages) else None
        fields: set[str] = set(_FIELDS)
        past = _Pages.publish(vault, ledger.model_dump(mode="json", include=fields), old)
        return cls(generation=generation, index=index, past=past, index_tags=tags,
                   index_sequence=_index_sequence(index, tags))

    def compact(self, vault: MeVault) -> Parts | None:
        # Legacy single-part archives migrate on a history edit. An idle call may never
        # load a whole unbounded archive just to turn it into bounded pages.
        if isinstance(self.past, _Pages):
            packed = self.past.compact(vault)
            if packed:
                return self.model_copy(update={"past": packed})
        return None

    def bind(self, vault: MeVault, generation: str, ledger: Ledger, *,
             barriers: tuple[Path, ...] | None = None) -> Ledger:
        if barriers is None:
            barriers = (vault.dir / "me-revocations.enc", vault.dir / "me-graph.erasing")
        parts = self.files()
        if (self.generation != generation or len({p.name for p in parts}) != len(parts)
                or len(self.index_tags) not in (0, _BUCKETS)):
            raise MeVaultUnreadable("Invalid graph generation.")
        if isinstance(self.past, _Pages):
            self.past.check()
            if len(self.index_tags) != _BUCKETS:
                raise MeVaultUnreadable("Incomplete graph index.")
        for part in parts:
            part.check(vault)
        if self.index_tags and self.index_sequence is not None:
            if self.index_sequence != _index_sequence(self.index, self.index_tags):
                raise MeVaultUnreadable("Invalid graph index sequence.")
        else:
            # The first v3 manifests had no ordered digest. Verify the physical routing
            # before allowing a subsequent edit to reuse or replace these parts.
            for position, part in enumerate(self.index):
                rows = part.read(vault)
                if (any(_bucket(key) != position for key in rows)
                        or (self.index_tags and hashlib.sha256(_json(rows)).hexdigest()
                            != self.index_tags[position])):
                    raise MeVaultUnreadable("Misplaced graph index.")
        archive = _Archive(self, vault, barriers)
        return ledger.model_copy(update={
            "patterns": _Index(self.index, vault, archive.check),
            "episodes": _Deferred(lambda: archive.data.episodes),
            "receipts": _Deferred(lambda: archive.data.receipts),
            "history": _Deferred(lambda: archive.data.history),
        })


def _bucket(key: str) -> int:
    return hashlib.sha256(key.encode()).digest()[0] % _BUCKETS


class _Index(Mapping[str, Hypothesis]):
    """Point lookups open only one bucket. Iteration preserves the source order."""

    def __init__(self, parts: tuple[_Part, ...], vault: MeVault, check: Callable[[], None]) -> None:
        self._vault = vault
        self._check = check
        self._parts = parts
        self._cache: dict[int, dict[str, Any]] = {}

    def _rows(self, bucket: int) -> dict[str, Any]:
        from .graph import GraphUnavailable

        self._check()
        if bucket not in self._cache:
            try:
                rows = self._parts[bucket].read(self._vault)
                self._check()
                self._cache[bucket] = rows
            except (OSError, MeVaultUnreadable) as error:
                raise GraphUnavailable() from error
        return self._cache[bucket]

    def __getitem__(self, key: str) -> Hypothesis:
        return Hypothesis.model_validate_json(self._rows(_bucket(key))[key][1])

    def __iter__(self) -> Iterator[str]:
        order = [(row[0], key) for b in range(_BUCKETS) for key, row in self._rows(b).items()]
        return (key for _, key in sorted(order))

    def __len__(self) -> int:
        return sum(len(self._rows(b)) for b in range(_BUCKETS))


class _Archive:
    def __init__(self, parts: Parts, vault: MeVault, barriers: tuple[Path, ...]) -> None:
        self._part, self._vault = parts.past, vault
        self._generation = parts.generation
        self._index = parts.index
        self._barriers = barriers
        self._stamp = _stat(vault.path)

    def check(self) -> None:
        """A cached body is still a read. Only an identical logical archive may survive repacking."""
        from .graph import GraphUnavailable

        if not self._barriers:
            return  # Private view used only to compute a withdrawal under the writer lock.
        try:
            if any(path.exists() for path in self._barriers):
                raise GraphUnavailable()
            stamp = _stat(self._vault.path)
            if stamp == self._stamp:
                return
            raw = self._vault.read(strict=True)
            if not raw or raw.get("schema_version") != 3 or raw.get("generation") != self._generation:
                raise GraphUnavailable()
            current = Parts.model_validate(raw.get("parts"))
            if current.generation != self._generation or current.index != self._index:
                raise GraphUnavailable()
            if isinstance(self._part, _Pages) and isinstance(current.past, _Pages):
                current.past.check()
                if current.past.sequence != self._part.sequence:
                    raise GraphUnavailable()
            elif current.past != self._part:
                raise GraphUnavailable()
            self._stamp = stamp
        except (OSError, MeVaultUnreadable, ValidationError) as error:
            raise GraphUnavailable() from error

    def _read(self) -> dict[str, Any]:
        try:
            return self._part.read(self._vault)
        except (FileNotFoundError, MeVaultUnreadable):
            if not isinstance(self._part, _Pages) or any(path.exists() for path in self._barriers):
                raise
            # A pinned snapshot may have outlived a physical repack. Retry only
            # the identical logical byte stream in the same profile generation.
            raw = self._vault.read(strict=True)
            if not raw or raw.get("schema_version") != 3 or raw.get("generation") != self._generation:
                raise
            current = Parts.model_validate(raw.get("parts"))
            if (current.generation != self._generation or not isinstance(current.past, _Pages)
                    or current.past.sequence != self._part.sequence):
                raise
            return current.past.read(self._vault)

    @property
    def data(self) -> Ledger:
        self.check()
        return self._decoded

    @cached_property
    def _decoded(self) -> Ledger:
        # A history view may outlive the lock. Another writer can have revoked this
        # generation in the meantime. Never substitute the newer writer's history.
        from .graph import GraphUnavailable

        try:
            raw = self._read()
            if set(raw) != set(_FIELDS):
                raise MeVaultUnreadable("Incomplete graph history.")
            ledger = Ledger.model_validate(raw)
            self.check()
            return ledger
        except (OSError, MeVaultUnreadable, ValidationError) as error:
            raise GraphUnavailable() from error


class _Deferred(Mapping[str, _T]):
    def __init__(self, load: Callable[[], Mapping[str, _T]]) -> None:
        self._load = load

    def __getitem__(self, key: str) -> _T:
        return self._load()[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._load())

    def __len__(self) -> int:
        return len(self._load())
