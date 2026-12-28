"""Typed repositories over ``knowledge.sqlite3``.

Index tables are written only by ``knowledge.index.indexer`` (they are
rebuilt from files); the repositories here read them and own the service
tables (library state, notifications, settings).
"""
from __future__ import annotations

import json
import sqlite3
import threading
from collections import defaultdict
from collections.abc import Callable, Iterator, Sequence
from typing import Any

from ..ids import new_id, utc_now
from ..notifications.rules import alerts
from .database import KnowledgeDatabase
from .records import (
    BlockRecord,
    CitationRecord,
    FolderRecord,
    FragmentRecord,
    LibraryStateRecord,
    MaterialRecord,
    NotificationRecord,
    PageRecord,
)


class LibraryStateRepository:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    def get(self) -> LibraryStateRecord | None:
        with self.db.read() as connection:
            row = connection.execute("SELECT root, library_id, connected_at FROM library_state").fetchone()
        return LibraryStateRecord(row["root"], row["library_id"], row["connected_at"]) if row else None

    def set(self, root: str, library_id: str) -> None:
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO library_state(id, root, library_id, connected_at) VALUES (1, ?, ?, ?) "
                "ON CONFLICT(id) DO UPDATE SET root = excluded.root, library_id = excluded.library_id, "
                "connected_at = excluded.connected_at",
                (root, library_id, utc_now()),
            )


class SettingsRepository:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    def get(self, key: str, default: Any = None) -> Any:
        with self.db.read() as connection:
            row = connection.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return json.loads(row["value"]) if row else default

    def set(self, key: str, value: Any) -> None:
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO settings(key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, json.dumps(value, ensure_ascii=False)),
            )


def _folder(row: sqlite3.Row) -> FolderRecord:
    return FolderRecord(row["id"], row["name"], row["rel_path"], bool(row["system"]), row["created_at"],
                        row["material_count"])


class FolderRepository:
    _RANK = "CASE WHEN f.id='fld-inbox' THEN 0 WHEN f.id='fld-explore' THEN 1 WHEN f.system THEN 2 ELSE 3 END"
    _SELECT = (
        "SELECT f.*, a.n AS material_count FROM folders f JOIN folder_access a ON a.id=f.id"
    )

    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    def list_all(self) -> list[FolderRecord]:
        with self.db.read() as connection:
            rows = connection.execute(
                f"{self._SELECT} ORDER BY f.system DESC, skaz_fold(f.name),f.id").fetchall()
        return [_folder(row) for row in rows]

    def catalog(
        self, limit: int, *, after: tuple[int, str, str] | None, query: str, user_only: bool
    ) -> list[FolderRecord]:
        where: list[str] = []
        params: list[int | str] = []
        if user_only:
            where.append('NOT f.system')
        if query:
            where.append('instr(skaz_fold(f.name),skaz_fold(?)) > 0')
            params.append(query)
        if after:
            where.append(f'({self._RANK},skaz_fold(f.name),f.id) > (?,skaz_fold(?),?)')
            params.extend(after)
        clause = ' WHERE ' + ' AND '.join(where) if where else ''
        with self.db.read() as conn:
            return [
                _folder(row)
                for row in conn.execute(
                    f"{self._SELECT}{clause} ORDER BY {self._RANK},skaz_fold(f.name),f.id LIMIT ?",
                    (*params, limit),
                )
            ]

    def totals(self) -> dict[str, int]:
        with self.db.read() as conn:
            folders, materials = conn.execute(
                "SELECT count(*),coalesce(sum(n),0) FROM folder_access"
            ).fetchone()
        return {'folders': folders, 'materials': materials}

    def get(self, folder_id: str) -> FolderRecord | None:
        with self.db.read() as connection:
            row = connection.execute(f"{self._SELECT} WHERE f.id = ?", (folder_id,)).fetchone()
        return _folder(row) if row else None

    def names(self, ids: set[str]) -> dict[str, str]:
        names: dict[str, str] = {}
        keys = sorted(ids)
        with self.db.read() as conn:
            for start in range(0, len(keys), 400):
                batch = keys[start:start + 400]
                names.update(
                    conn.execute(
                        f"SELECT id,name FROM folders WHERE id IN ({','.join('?' * len(batch))})", batch
                    )
                )
        return names


def _material(row: sqlite3.Row) -> MaterialRecord:
    return MaterialRecord(
        id=row["id"], folder_id=row["folder_id"], kind=row["kind"], status=row["status"], title=row["title"],
        rel_dir=row["rel_dir"], source_file=row["source_file"],
        origin=json.loads(row["origin"]) if row["origin"] else None,
        languages=tuple(json.loads(row["languages"])), created_at=row["created_at"],
        fragment_count=row["fragment_count"],
    )


def _fragment(row: sqlite3.Row) -> FragmentRecord:
    return FragmentRecord(row["material_id"], row["seg"], row["ordinal"], row["text"], row["start_ms"],
                          row["end_ms"], row["speaker"], row["page"], row["idx"], row["role"], row["level"])


class MaterialRepository:
    _SELECT = (
        "SELECT m.*, a.n AS fragment_count FROM materials m JOIN material_access a ON a.id=m.id"
    )

    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    def list_all(self, *, folder_id: str | None = None, kind: str | None = None,
                 status: str | None = None) -> list[MaterialRecord]:
        clauses, params = [], []
        if folder_id is not None:
            clauses.append("m.folder_id = ?")
            params.append(folder_id)
        if kind is not None:
            clauses.append("m.kind = ?")
            params.append(kind)
        if status is not None:
            clauses.append("m.status = ?")
            params.append(status)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.db.read() as connection:
            rows = connection.execute(
                f"{self._SELECT}{where} ORDER BY m.created_at DESC, m.title COLLATE NOCASE", params,
            ).fetchall()
        return [_material(row) for row in rows]

    @staticmethod
    def _scope(folder_id: str | None, kinds: Sequence[str]) -> tuple[list[str], list[str | int]]:
        clauses: list[str] = []
        values: list[str | int] = []
        if folder_id is not None:
            clauses.append('m.folder_id=?')
            values.append(folder_id)
        if kinds:
            clauses.append(f"m.kind IN ({','.join('?' * len(kinds))})")
            values.extend(kinds)
        return clauses, values

    def date_counts(
        self, start: int, end: int, folder_id: str | None, kinds: Sequence[str]
    ) -> dict[str, int]:
        clauses, values = self._scope(folder_id, kinds)
        where = ' WHERE ' + ' AND '.join(clauses) if clauses else ''
        with self.db.read() as conn:
            known, unknown = conn.execute(
                "SELECT count(*) FILTER(WHERE coalesce(p.year_end,p.year) >= ? AND p.year <= ?), "
                "count(*) FILTER(WHERE p.year IS NULL) FROM materials m "
                "LEFT JOIN material_publications p ON p.material_id=m.id" + where,
                (start, end, *values),
            ).fetchone()
        return {'known': known, 'unknown': unknown}

    def catalog(self, limit: int, *, folder_id: str | None, kinds: Sequence[str], order: str,
                after_key: str | None, after_id: str | None, date_section: str | None = None,
                year_from: int | None = None, year_to: int | None = None) -> list[MaterialRecord]:
        col = 'skaz_fold(m.title)' if order == 'name' else 'm.created_at'
        desc = order == 'newest'
        direction, op = ('DESC', '<') if desc else ('ASC', '>')
        where, params = self._scope(folder_id, kinds)
        select = self._SELECT
        if date_section is not None:
            select += ' LEFT JOIN material_publications p ON p.material_id=m.id'
            if date_section == 'unknown':
                where.append('p.year IS NULL')
            else:
                assert year_from is not None and year_to is not None
                where.append('coalesce(p.year_end,p.year) >= ? AND p.year <= ?')
                params.extend((year_from, year_to))
        if after_key is not None and after_id is not None:
            cursor_key = 'skaz_fold(?)' if order == 'name' else '?'
            where.append(f'({col},m.id) {op} ({cursor_key},?)')
            params.extend((after_key, after_id))
        predicate = ' WHERE ' + ' AND '.join(where) if where else ''
        sql = f'{select}{predicate} ORDER BY {col} {direction},m.id {direction} LIMIT ?'
        with self.db.read() as conn:
            return [_material(row) for row in conn.execute(sql, (*params, limit))]

    def get(self, material_id: str) -> MaterialRecord | None:
        with self.db.read() as connection:
            row = connection.execute(f"{self._SELECT} WHERE m.id = ?", (material_id,)).fetchone()
        return _material(row) if row else None

    def titles(self, ids: list[str]) -> dict[str, str]:
        with self.db.read() as connection:
            return {row["id"]: row["title"] for marks, batch in _id_batches(connection, ids)
                    for row in connection.execute(f"SELECT id, title FROM materials WHERE id IN ({marks})",
                                                  batch)}

    def recent_speech(self, material_id: str, minutes: int,
                      excluded: frozenset[int]) -> tuple[int | None, list[FragmentRecord]]:
        """Seek the last visible timestamp, then read only rows overlapping the requested window."""
        visible = ("material_id=? AND start_ms IS NOT NULL "
                   "AND seg NOT IN (SELECT value FROM json_each(?))")
        params = (material_id, json.dumps(list(excluded)))
        with self.db.read() as conn:
            last = conn.execute(f"SELECT coalesce(end_ms,start_ms) FROM fragments WHERE {visible} "
                                "ORDER BY coalesce(end_ms,start_ms) DESC LIMIT 1", params).fetchone()
            if last is None:
                return None, []
            since = max(0, last[0] - minutes * 60_000)
            rows = conn.execute(
                f"SELECT * FROM fragments WHERE {visible} AND coalesce(end_ms,start_ms)>=? "
                "AND (end_ms IS NULL OR end_ms>? OR end_ms=0) ORDER BY start_ms,seg",
                (*params, since, since),
            )
            return last[0], [_fragment(row) for row in rows]

    def fragments(self, material_id: str) -> list[FragmentRecord]:
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT * FROM fragments WHERE material_id = ? ORDER BY ordinal", (material_id,),
            ).fetchall()
        return [_fragment(row) for row in rows]

    def page_fragments(self, material_id: str, page: int) -> list[FragmentRecord]:
        """Seek the cited page through fragment_pages without opening other pages of the book."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT * FROM fragments WHERE material_id=? AND page=? ORDER BY seg", (material_id, page),
            )
            return [_fragment(row) for row in rows]

    def fragments_after(self, material_id: str, after_seg: int, up_to_seg: int) -> list[FragmentRecord]:
        """Fragments with ``after_seg < seg <= up_to_seg`` (``seg`` only grows): a live tail."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT * FROM fragments WHERE material_id = ? AND seg > ? AND seg <= ? ORDER BY ordinal",
                (material_id, after_seg, up_to_seg),
            ).fetchall()
        return [_fragment(row) for row in rows]

    def window(self, material_id: str, low: int, high: int, *, limit: int,
               clock: tuple[int, int] | None = None, page: int | None = None,
               resume_at: tuple[int, int] | None = None) -> list[FragmentRecord]:
        """Seek by stable segment key. Timed windows include turns crossing the left edge."""
        with self.db.read() as conn:
            if page is not None:
                rows = conn.execute('SELECT * FROM fragments WHERE material_id=? AND page=? '
                                    'AND seg BETWEEN ? AND ? ORDER BY seg LIMIT ?',
                                    (material_id, page, low, high, limit))
            elif clock is None:
                rows = conn.execute('SELECT * FROM fragments WHERE material_id=? AND seg BETWEEN ? AND ? '
                                    'ORDER BY seg LIMIT ?', (material_id, low, high, limit))
            else:
                start, end = clock
                span = conn.execute(
                    "SELECT span_ms FROM material_access WHERE id=?", (material_id,)
                ).fetchone()
                rows = conn.execute(
                    "SELECT * FROM fragments WHERE material_id=? AND start_ms BETWEEN ? AND ? "
                    "AND coalesce(end_ms,start_ms)>=? AND seg BETWEEN ? AND ? "
                    "AND (start_ms,seg)>=(?,?) ORDER BY start_ms,seg LIMIT ?",
                    (material_id, max(0, start - (span[0] if span else 0)), end, start, low, high,
                     *(resume_at or (0, 0)), limit),
                )
            return [_fragment(row) for row in rows]

    def adjacent(
        self, material_id: str, ordinal: int, excluded: frozenset[int], *, previous: bool
    ) -> int | None:
        direction, op = ('DESC', '<') if previous else ('ASC', '>')
        with self.db.read() as conn:
            rows = conn.execute(f'SELECT seg FROM fragments WHERE material_id=? AND ordinal{op}? '
                                f'ORDER BY ordinal {direction}', (material_id, ordinal))
            for row in rows:
                if row[0] not in excluded:
                    return int(row[0])
        return None

    def fragment_map(self, keys: set[tuple[str, int]]) -> dict[tuple[str, int], tuple[FragmentRecord, str]]:
        """``(material_id, seg)`` → (fragment, material title) for the keys that exist."""
        found: dict[tuple[str, int], tuple[FragmentRecord, str]] = {}
        with self.db.read() as connection:
            for material_id, seg in keys:
                row = connection.execute(
                    "SELECT x.*, m.title AS material_title FROM fragments x JOIN materials m "
                    "ON m.id = x.material_id WHERE x.material_id = ? AND x.seg = ?", (material_id, seg),
                ).fetchone()
                if row is not None:
                    found[(material_id, seg)] = (_fragment(row), row["material_title"])
        return found


def _id_batches(connection: sqlite3.Connection, ids: list[str]) -> Iterator[tuple[str, list[str]]]:
    """Bound each IN clause by the actual SQLite build and connection limit."""
    size = min(900, connection.getlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER))
    for start in range(0, len(ids), size):
        batch = ids[start:start + size]
        yield ",".join("?" * len(batch)), batch


class PageRepository:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    def section_counts(self) -> dict[str, int]:
        with self.db.read() as connection:
            return dict(
                connection.execute(
                    "SELECT kind,count(*) FROM pages WHERE kind NOT IN ('deck','test') GROUP BY kind"
                )
            )

    def catalog(self, kind: str | None, ids: list[str], after_key: str | None, after_id: str | None,
                limit: int) -> list[dict[str, str]]:
        """List controls need a reference, never blocks, aliases or the page's thousands of sources."""
        select = 'SELECT id, kind, title FROM pages'
        with self.db.read() as connection:
            if kind is None:
                if not ids:
                    return []
                marks = ','.join('?' * len(ids))
                rows = {row['id']: dict(row) for row in connection.execute(
                    f"{select} WHERE id IN ({marks}) AND kind NOT IN ('deck','test')", ids)}
                return [rows[key] for key in ids if key in rows]
            seek = '' if after_id is None else ' AND (title COLLATE NOCASE,id) > (?,?)'
            args = (kind, limit) if after_id is None else (kind, after_key, after_id, limit)
            return [dict(row) for row in connection.execute(
                f'{select} WHERE kind=?{seek} ORDER BY title COLLATE NOCASE,id LIMIT ?', args)]

    def _with_lists(self, connection: sqlite3.Connection, rows: list[sqlite3.Row]) -> list[PageRecord]:
        lists: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
        ids = [row["id"] for row in rows]
        if not ids:
            return []
        # A library can exceed SQLite's per-statement parameter limit. Keep each
        # page in one batch so its folder, source and alias order stays intact.
        for marks, batch in _id_batches(connection, ids):
            for table, column in (("page_folders", "folder_id"), ("page_sources", "material_id"),
                                  ("aliases", "alias")):
                for row in connection.execute(
                    f"SELECT page_id, {column} AS value FROM {table} "
                    f"WHERE page_id IN ({marks}) ORDER BY rowid",
                    batch,
                ):
                    lists[row["page_id"]][table].append(row["value"])
        return [
            PageRecord(
                id=row["id"], kind=row["kind"], title=row["title"], rel_path=row["rel_path"],
                original=row["original"], language=row["language"], file_sha256=row["file_sha256"],
                indexed_at=row["indexed_at"], folders=tuple(lists[row["id"]]["page_folders"]),
                sources=tuple(lists[row["id"]]["page_sources"]), aliases=tuple(lists[row["id"]]["aliases"]),
            )
            for row in rows
        ]

    def list_all(self, *, kind: str | None = None, folder_id: str | None = None) -> list[PageRecord]:
        clauses, params = [], []
        if kind is not None:
            clauses.append("p.kind = ?")
            params.append(kind)
        if folder_id is not None:
            clauses.append("EXISTS (SELECT 1 FROM page_folders f WHERE f.page_id = p.id AND f.folder_id = ?)")
            params.append(folder_id)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.db.read() as connection:
            rows = connection.execute(f"SELECT p.* FROM pages p{where} ORDER BY p.title COLLATE NOCASE",
                                      params).fetchall()
            return self._with_lists(connection, rows)

    def get(self, page_id: str) -> PageRecord | None:
        with self.db.read() as connection:
            rows = connection.execute("SELECT * FROM pages WHERE id = ?", (page_id,)).fetchall()
            records = self._with_lists(connection, rows)
        return records[0] if records else None

    def get_many(self, ids: list[str]) -> list[PageRecord]:
        """Keep request order, including repeated IDs. Skip pages that disappeared."""
        with self.db.read() as connection:
            rows = [row for marks, batch in _id_batches(connection, list(dict.fromkeys(ids)))
                    for row in connection.execute(f"SELECT * FROM pages WHERE id IN ({marks})", batch)]
            records = {record.id: record for record in self._with_lists(connection, rows)}
        return [records[key] for key in ids if key in records]

    def index_entries(self, kind: str) -> list[tuple[str, str, str]]:
        """Title, path and first source statement for one section of Wiki/index.md."""
        with self.db.read() as connection:
            return [(row[0], row[1], row[2] or "") for row in connection.execute(
                "SELECT p.title, p.rel_path, (SELECT b.text FROM blocks b "
                "WHERE b.page_id = p.id AND b.kind = 'from_source' ORDER BY b.ordinal LIMIT 1) "
                "FROM pages p WHERE p.kind = ? ORDER BY p.title COLLATE NOCASE", (kind,)
            )]

    def summaries(self, ids: Sequence[str], chars: int) -> dict[str, str]:
        with self.db.read() as connection:
            return dict(connection.execute(
                "SELECT j.value, coalesce((SELECT substr(b.text,1,?) FROM blocks b "
                "WHERE b.page_id=j.value ORDER BY ordinal LIMIT 1),'') FROM json_each(?) j",
                (chars + 1, json.dumps(ids)),
            ))

    def blocks(self, page_id: str) -> list[BlockRecord]:
        with self.db.read() as connection:
            cites: dict[str, list[CitationRecord]] = defaultdict(list)
            for row in connection.execute(
                "SELECT block_id, material_id, seg, quote FROM citations WHERE page_id = ? "
                "ORDER BY block_id, ordinal",
                (page_id,),
            ):
                cites[row["block_id"]].append(CitationRecord(row["material_id"], row["seg"], row["quote"]))
            rows = connection.execute("SELECT * FROM blocks WHERE page_id = ? ORDER BY ordinal",
                                      (page_id,)).fetchall()
        return [
            BlockRecord(row["page_id"], row["block_id"], row["ordinal"], row["section"], row["kind"],
                        row["owner"], row["hash"], row["text"], bool(row["marked"]),
                        tuple(cites[row["block_id"]]), retired=bool(row["retired"]))
            for row in rows
        ]


def _notification(row: sqlite3.Row) -> NotificationRecord:
    return NotificationRecord(row["id"], row["kind"], row["title"], row["body"], json.loads(row["payload"]),
                              bool(row["requires_action"]), row["created_at"], row["dismissed_at"],
                              seq=row["seq"], subject=json.loads(row["subject"]) if row["subject"] else None,
                              resolved_at=row["resolved_at"], resolution=row["resolution"],
                              read_at=row["read_at"])


def _subject_of(payload: dict[str, Any] | None) -> dict[str, Any] | None:
    """Kinds raised without a subject open their material (``payload.material_id``), if any."""
    material_id = (payload or {}).get("material_id")
    return {"type": "material", "id": material_id} if isinstance(material_id, str) and material_id else None


_NEXT_SEQ = "(SELECT COALESCE(MAX(seq), 0) + 1 FROM notifications)"


class NotificationRepository:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db
        self._listeners: set[Callable[[], None]] = set()
        self._listeners_guard = threading.Lock()

    def subscribe(self, listener: Callable[[], None]) -> Callable[[], None]:
        """Call ``listener`` after any change of the feed, on the writer thread."""
        with self._listeners_guard:
            self._listeners.add(listener)

        def unsubscribe() -> None:
            with self._listeners_guard:
                self._listeners.discard(listener)

        return unsubscribe

    def notify_changed(self) -> None:
        with self._listeners_guard:
            listeners = tuple(self._listeners)
        for listener in listeners:
            listener()

    def add(self, kind: str, title: str, *, body: str = "", payload: dict[str, Any] | None = None,
            requires_action: bool = False, subject: dict[str, Any] | None = None) -> NotificationRecord:
        notification_id = new_id("ntf")
        read_at = None if alerts(SettingsRepository(self.db), kind, requires_action) else utc_now()
        subject = subject if subject is not None else _subject_of(payload)
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO notifications(id, kind, title, body, payload, requires_action, created_at, seq, "
                f"subject, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, {_NEXT_SEQ}, ?, ?)",
                (notification_id, kind, title, body, json.dumps(payload or {}, ensure_ascii=False),
                 int(requires_action), utc_now(),
                 json.dumps(subject, ensure_ascii=False) if subject is not None else None, read_at),
            )
        self.notify_changed()
        record = self.get(notification_id)
        assert record is not None
        return record

    def cursor(self) -> int:
        """The highest ``seq``: every change since a cursor has a larger one."""
        with self.db.read() as connection:
            return int(connection.execute("SELECT COALESCE(MAX(seq), 0) FROM notifications").fetchone()[0])

    def changed_after(self, after: int) -> list[NotificationRecord]:
        """Notifications created or changed after ``after`` (dismissed ones included), newest first."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT * FROM notifications WHERE seq > ? ORDER BY created_at DESC, rowid DESC", (after,),
            ).fetchall()
        return [_notification(row) for row in rows]

    def counters(self) -> tuple[int, int]:
        """(unread, open decisions) among notifications that are not dismissed."""
        with self.db.read() as connection:
            row = connection.execute(
                "SELECT COALESCE(SUM(read_at IS NULL), 0) AS unread, "
                "COALESCE(SUM(requires_action = 1 AND resolved_at IS NULL), 0) AS open "
                "FROM notifications WHERE dismissed_at IS NULL",
            ).fetchone()
        return int(row["unread"]), int(row["open"])

    def resolve(self, notification_id: str, resolution: str) -> NotificationRecord | None:
        """Record the chosen action once; ``None`` when it does not exist. Never overwrites a resolution."""
        with self.db.write() as connection:
            connection.execute(
                f"UPDATE notifications SET resolved_at = ?, resolution = ?, seq = {_NEXT_SEQ} "
                "WHERE id = ? AND resolved_at IS NULL",
                (utc_now(), resolution, notification_id),
            )
        self.notify_changed()
        return self.get(notification_id)

    def mark_read(self, up_to_seq: int) -> int:
        """Everything up to ``up_to_seq`` is read; returns how many became read."""
        with self.db.write() as connection:
            cursor = connection.execute(
                "UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND seq <= ?",
                (utc_now(), up_to_seq),
            )
            return cursor.rowcount

    def mark_one_read(self, notification_id: str) -> bool:
        """EX2: one notification is read (a finished Research task the user opened), nothing else."""
        with self.db.write() as connection:
            cursor = connection.execute(
                "UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL",
                (utc_now(), notification_id),
            )
            return cursor.rowcount > 0

    def get(self, notification_id: str) -> NotificationRecord | None:
        with self.db.read() as connection:
            row = connection.execute("SELECT * FROM notifications WHERE id = ?",
                                     (notification_id,)).fetchone()
        return _notification(row) if row else None

    def list_all(self, *, include_dismissed: bool = False) -> list[NotificationRecord]:
        where = "" if include_dismissed else " WHERE dismissed_at IS NULL"
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT * FROM notifications{where} ORDER BY created_at DESC, rowid DESC").fetchall()
        return [_notification(row) for row in rows]

    def dismiss_missing_sides(self, page_id: str) -> None:
        """A disagreement cannot be acted on once a rewrite removed either statement."""
        with self.db.read() as connection:
            ids = [row[0] for row in connection.execute(
                "SELECT n.id FROM wiki_discrepancies d JOIN notifications n ON n.id=d.notification_id "
                "WHERE d.page_id=? AND n.resolved_at IS NULL AND n.dismissed_at IS NULL "
                "AND (NOT EXISTS (SELECT 1 FROM blocks WHERE page_id=d.page_id AND block_id=d.block_a) "
                "OR NOT EXISTS (SELECT 1 FROM blocks WHERE page_id=d.page_id AND block_id=d.block_b))",
                (page_id,))]
        for notification_id in ids:
            self.dismiss(notification_id)

    def dismiss(self, notification_id: str) -> NotificationRecord | None:
        with self.db.write() as connection:
            connection.execute(
                f"UPDATE notifications SET dismissed_at = ?, seq = {_NEXT_SEQ} "
                "WHERE id = ? AND dismissed_at IS NULL",
                (utc_now(), notification_id),
            )
        self.notify_changed()
        return self.get(notification_id)
