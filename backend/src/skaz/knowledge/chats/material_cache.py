"""Bounded raw material cache for preview and send. Never cache access decisions."""
from __future__ import annotations

import threading
from collections import OrderedDict
from dataclasses import dataclass

from ..library.library import MaterialFiles, material_stamp
from ..markdown.source import Fragment
from ..service import KnowledgeService
from ..store.records import MaterialRecord

_MAX_BYTES = 32 * 1024 * 1024
_MAX_ITEMS = 32


@dataclass(frozen=True)
class _Entry:
    version: str
    files: MaterialFiles
    size: int


class MaterialCache:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._items: OrderedDict[str, _Entry] = OrderedDict()

    def read(self, kb: KnowledgeService, record: MaterialRecord) -> MaterialFiles:
        library = kb.require()
        with kb.db.read() as conn:
            with self._lock:
                # Also discard removed or edited entries that will never be requested again.
                versions = dict(conn.execute(
                    "SELECT id,version FROM chat_materials_versions WHERE id IN ("
                    + ",".join("?" for _ in range(len(self._items) + 1)) + ")",
                    (*self._items, record.id)))
                for key, entry in list(self._items.items()):
                    if versions.get(key) != entry.version:
                        del self._items[key]
                cached = self._items.pop(record.id, None)
            version = versions.get(record.id)
            stamp = conn.execute("SELECT stamp FROM material_access WHERE id=?", (record.id,)).fetchone()
        directory = library.root / record.rel_dir
        path = library.root / record.source_file
        if not version or not stamp or not stamp[0] or material_stamp(directory, path) != stamp[0]:
            return library.read_material(record.id, hint=record.rel_dir)
        if cached and cached.files.directory == directory and cached.files.stamp == stamp[0]:
            entry = cached
        else:
            # The index already contains the parsed text. A direct SQL edit must be visible here too.
            manifest = library.material_manifest(record.id, hint=record.rel_dir)
            fragments = [Fragment(f.seg, f.text, f.start_ms, f.end_ms, f.speaker, f.page, f.index,
                                  f.role, f.level) for f in kb.material_repo.fragments(record.id)]
            files = MaterialFiles(manifest, record.title, record.folder_id, directory, path, fragments,
                                  stamp[0])
            size = path.stat().st_size + sum(len(f.text.encode()) + 256 for f in fragments)
            entry = _Entry(version, files, size)
        if entry.size <= _MAX_BYTES:
            with self._lock:
                self._items[record.id] = entry
                while len(self._items) > _MAX_ITEMS or sum(e.size for e in self._items.values()) > _MAX_BYTES:
                    self._items.popitem(last=False)
        return entry.files
