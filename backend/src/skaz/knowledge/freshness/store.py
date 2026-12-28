"""SQLite persistence for ``material_publications`` and ``freshness_link_*`` tables (0.4.0 B5)."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal, cast
from uuid import uuid4

from ..api.schemas_explore_common import (
    KbCheckpoint,
    KbPublicationDate,
)
from ..api.schemas_freshness import KbLibraryDateQuery, KbLinkObservation
from ..ids import utc_now
from ..store.database import KnowledgeDatabase

KbPublicationPrecision = Literal["day", "month", "year", "unknown"]
KbPublicationOrigin = Literal["openalex", "arxiv", "crossref", "page", "unknown", "file", "text", "user"]
RECHECK_AFTER = timedelta(days=30)
KbLinkOutcome = Literal["ok", "suspected_gone", "confirmed_gone", "could_not_check"]


def _chunks(items: Sequence[str], size: int = 400) -> Iterable[Sequence[str]]:
    for start in range(0, len(items), size):
        yield items[start : start + size]


def _parse_iso_datetime(value: str | None) -> datetime | None:
    if not value:
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _format_iso_datetime(value: datetime | None) -> str | None:
    if value is None:
        return None
    utc_dt = value.astimezone(UTC) if value.tzinfo is not None else value.replace(tzinfo=UTC)
    return utc_dt.isoformat().replace("+00:00", "Z")


@dataclass(frozen=True, slots=True)
class PublicationRow:
    id: str
    title: str
    kind: str
    created_at: str
    publication: KbPublicationDate


@dataclass(frozen=True, slots=True)
class LinkTarget:
    material_id: str
    url: str


@dataclass(frozen=True, slots=True)
class LinkCheckScope:
    check_id: str
    folder_id: str | None
    material_ids: tuple[str, ...]
    targets: tuple[LinkTarget, ...]
    checkpoint: KbCheckpoint | None = None


class FreshnessStore:
    """Repository over ``material_publications`` and ``freshness_link_*`` tables."""

    def __init__(self, db: KnowledgeDatabase) -> None:
        self._db = db

    def get_publication(self, material_id: str) -> KbPublicationDate | None:
        return self.get_publications((material_id,)).get(material_id)

    def get_publications(self, material_ids: Sequence[str]) -> dict[str, KbPublicationDate]:
        ids = list(dict.fromkeys(material_ids))
        if not ids:
            return {}
        result: dict[str, KbPublicationDate] = {}
        with self._db.read() as conn:
            for chunk in _chunks(ids):
                marks = ",".join("?" * len(chunk))
                rows = conn.execute(
                    f"SELECT material_id, year, publication_date, month, precision, origin, evidence_url, "
                    f"checked_at, guess, year_end "
                    f"FROM material_publications WHERE material_id IN ({marks})",
                    tuple(chunk),
                ).fetchall()
                for row in rows:
                    result[str(row["material_id"])] = self._row_to_publication(row)
        return result

    def pending_publications(self, after_id: str | None, limit: int) -> list[tuple[str, str]]:
        return self.publication_batch(after_id, limit, datetime.now(UTC))[0]

    def publication_token(self, material_id: str) -> str | None:
        with self._db.read() as conn:
            row = conn.execute("SELECT token FROM publication_pending WHERE id=?", (material_id,)).fetchone()
        return str(row[0]) if row else None

    def publication_batch(
        self, after_id: str | None, limit: int, now: datetime,
    ) -> tuple[list[tuple[str, str]], int]:
        with self._db.read() as conn:
            rows = conn.execute(
                "SELECT q.id,q.token,count(*) OVER () FROM publication_pending q "
                "LEFT JOIN material_publications p ON p.material_id=q.id "
                "WHERE q.id>? AND (p.material_id IS NULL OR (p.origin <> 'user' "
                "AND (p.precision='unknown' OR p.guess=1) "
                "AND (p.checked_at IS NULL OR julianday(p.checked_at)<=julianday(?)))) "
                "ORDER BY q.id LIMIT ?",
                (after_id or "", _format_iso_datetime(now - RECHECK_AFTER), limit),
            ).fetchall()
        return [(r[0], r[1]) for r in rows], rows[0][2] - len(rows) if rows else 0

    def save_publication(
        self, material_id: str, publication: KbPublicationDate, *, token: str | None = None,
        keep_user: bool = False,
    ) -> bool:
        pub_date = publication.date.isoformat() if publication.date is not None else None
        now = utc_now()
        checked = _format_iso_datetime(publication.checked_at)
        with self._db.write() as conn:
            if not conn.execute("SELECT 1 FROM materials WHERE id=?", (material_id,)).fetchone():
                return False
            # An edited, deleted or replaced source gets a new token during a lookup.
            if token is not None and not conn.execute(
                "SELECT 1 FROM publication_pending WHERE id=? AND token=?", (material_id, token)
            ).fetchone():
                return False
            changed = conn.execute(
                "INSERT INTO material_publications ("
                "material_id,year,publication_date,month,precision,origin,evidence_url,updated_at,"
                "checked_at,guess,year_end) VALUES (?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(material_id) DO UPDATE SET "
                "year = excluded.year, "
                "publication_date = excluded.publication_date, "
                "month = excluded.month, "
                "precision = excluded.precision, "
                "origin = excluded.origin, "
                "evidence_url = excluded.evidence_url, "
                "updated_at = excluded.updated_at, checked_at = excluded.checked_at, "
                "guess = excluded.guess, year_end = excluded.year_end "
                "WHERE (material_publications.origin <> 'user' OR (excluded.origin='user' AND NOT ?)) "
                "AND (excluded.origin='user' OR material_publications.year IS NULL "
                "OR (excluded.year IS NOT NULL AND (NOT excluded.guess OR material_publications.guess)))",
                (
                    material_id,
                    publication.year,
                    pub_date,
                    publication.month,
                    publication.precision,
                    publication.origin,
                    publication.evidence_url,
                    now,
                    checked,
                    publication.guess,
                    publication.year_end,
                    keep_user,
                ),
            )
            if not changed.rowcount:
                return False
            if publication.origin == "user":
                conn.execute(
                    "INSERT OR REPLACE INTO publication_overrides "
                    "SELECT library_id,?,?,?,?,?,? FROM library_state WHERE id=1",
                    (material_id, publication.year, publication.month, pub_date,
                     publication.precision, checked or now),
                )
            if publication.origin != "user" and (publication.precision == "unknown" or publication.guess):
                conn.execute("INSERT OR REPLACE INTO publication_pending VALUES(?,hex(randomblob(16)))",
                             (material_id,))
            else:
                conn.execute("DELETE FROM publication_pending WHERE id=?", (material_id,))
            return True

    def publication_page(
        self, query: KbLibraryDateQuery, offset: int,
    ) -> tuple[list[PublicationRow], list[PublicationRow], int, bool]:
        """Page both shelves with one cursor. Only the visible rows need material data."""
        scope = "FROM materials m LEFT JOIN material_publications p ON p.material_id=m.id WHERE "
        values: tuple[str, ...] = ()
        if query.folder_id is not None:
            scope += "m.folder_id=? AND "
            values = (query.folder_id,)
        select = "SELECT m.id,m.title,m.kind,m.created_at,p.* " + scope
        known = select + "p.year IS NOT NULL "
        params = values
        # Match publication_in_window: explicit periods overlap, a partial
        # single date must be precise enough to fit inside the query window.
        start = "coalesce(p.publication_date,printf('%04d-%02d-01',p.year,coalesce(p.month,1)))"
        end = ("coalesce(p.publication_date,CASE WHEN p.month<12 THEN "
               "date(printf('%04d-%02d-01',p.year,p.month+1),'-1 day') "
               "ELSE printf('%04d-12-31',coalesce(p.year_end,p.year)) END)")
        if query.dates.from_date:
            known += f"AND CASE WHEN p.year_end>p.year THEN {end} ELSE {start} END>=? "
            params += (query.dates.from_date.isoformat(),)
        if query.dates.to_date:
            known += f"AND CASE WHEN p.year_end>p.year THEN {start} ELSE {end} END<=? "
            params += (query.dates.to_date.isoformat(),)
        known += ("ORDER BY p.year DESC,p.month DESC,p.publication_date DESC,m.created_at DESC,m.id DESC "
                  "LIMIT ? OFFSET ?")

        def entry(row: sqlite3.Row) -> PublicationRow:
            pub = self._row_to_publication(row) if row["material_id"] is not None else KbPublicationDate(
                year=None, date=None, precision="unknown", origin="unknown", evidence_url=None,
            )
            return PublicationRow(row["id"], row["title"], row["kind"], row["created_at"], pub)

        with self._db.read() as conn:
            rows = conn.execute(known, (*params, query.limit + 1, offset)).fetchall()
            count = conn.execute("SELECT count(*) " + scope + "p.year IS NULL", values).fetchone()[0]
            unknown = []
            more = len(rows) > query.limit
            if query.dates.unknown == "separate" and offset < count:
                unknown = [entry(row) for row in conn.execute(
                    select + "p.year IS NULL ORDER BY m.created_at DESC,m.id DESC LIMIT ? OFFSET ?",
                    (*values, query.limit, offset),
                )]
                more |= count > offset + query.limit
        return [entry(row) for row in rows[:query.limit]], unknown, count, more

    def wiki_page_counts(self, material_ids: Sequence[str]) -> dict[str, int]:
        ids = list(dict.fromkeys(material_ids))
        if not ids:
            return {}
        counts: dict[str, int] = dict.fromkeys(ids, 0)
        with self._db.read() as conn:
            for chunk in _chunks(ids):
                marks = ",".join("?" * len(chunk))
                rows = conn.execute(
                    f"SELECT material_id, COUNT(DISTINCT page_id) AS cnt "
                    f"FROM page_sources WHERE material_id IN ({marks}) GROUP BY material_id",
                    tuple(chunk),
                ).fetchall()
                for row in rows:
                    counts[str(row["material_id"])] = int(row["cnt"])
        return counts

    def first_fragments(
        self, material_id: str, *, excluded: frozenset[int] = frozenset(), limit: int = 5,
    ) -> list[str]:
        with self._db.read() as conn:
            rows = conn.execute(
                "SELECT text FROM fragments WHERE material_id = ? AND seg NOT IN (SELECT value FROM "
                "json_each(?)) ORDER BY ordinal ASC, seg ASC LIMIT ?",
                (material_id, json.dumps(list(excluded)), limit),
            ).fetchall()
        return [str(row["text"]) for row in rows if row["text"]]

    def save_link_check(self, scope: LinkCheckScope) -> None:
        payload: dict[str, Any] = {
            "folder_id": scope.folder_id,
            "material_ids": list(scope.material_ids),
            "targets": [{"material_id": t.material_id, "url": t.url} for t in scope.targets],
            "checkpoint": (
                scope.checkpoint.model_dump(mode="json") if scope.checkpoint is not None else None
            ),
        }
        scope_json = json.dumps(payload, separators=(",", ":"))
        sql = (
            "INSERT INTO freshness_link_checks (id, scope_json) VALUES (?, ?) "
            "ON CONFLICT(id) DO UPDATE SET scope_json = excluded.scope_json"
        )
        self._execute(sql, (scope.check_id, scope_json))

    def get_link_check(self, check_id: str) -> LinkCheckScope | None:
        with self._db.read() as conn:
            row = conn.execute(
                "SELECT id, scope_json FROM freshness_link_checks WHERE id = ?",
                (check_id,),
            ).fetchone()
        if row is None:
            return None
        data = json.loads(str(row["scope_json"]))
        targets = tuple(
            LinkTarget(material_id=str(item["material_id"]), url=str(item["url"]))
            for item in data.get("targets", [])
        )
        cp_raw = data.get("checkpoint")
        checkpoint = KbCheckpoint.model_validate(cp_raw) if isinstance(cp_raw, dict) else None
        return LinkCheckScope(
            check_id=str(row["id"]),
            folder_id=data.get("folder_id"),
            material_ids=tuple(str(mid) for mid in data.get("material_ids", [])),
            targets=targets,
            checkpoint=checkpoint,
        )

    def add_observation(self, check_id: str, observation: KbLinkObservation) -> None:
        obs_id = f"obs-{uuid4().hex[:12]}"
        sql = (
            "INSERT INTO freshness_link_observations ("
            "id, check_id, material_id, url, outcome, reason, status_code, "
            "checked_at, first_gone_at, confirm_after"
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        params = (
            obs_id,
            check_id,
            observation.material_id,
            observation.url,
            observation.outcome,
            observation.reason,
            observation.status_code,
            _format_iso_datetime(observation.checked_at) or utc_now(),
            _format_iso_datetime(observation.first_gone_at),
            _format_iso_datetime(observation.confirm_after),
        )
        self._execute(sql, params)

    def list_observations(self, check_id: str) -> list[KbLinkObservation]:
        with self._db.read() as conn:
            rows = conn.execute(
                "SELECT material_id, url, outcome, reason, status_code, "
                "checked_at, first_gone_at, confirm_after "
                "FROM freshness_link_observations WHERE check_id = ? ORDER BY rowid ASC",
                (check_id,),
            ).fetchall()
        return [self._row_to_observation(row) for row in rows]

    def latest_observation(self, material_id: str) -> KbLinkObservation | None:
        """The newest "Check links" answer for one material (B6's ``last_link_check``); served by
        ``freshness_links_material(material_id, checked_at)``."""
        with self._db.read() as conn:
            row = conn.execute(
                "SELECT material_id, url, outcome, reason, status_code, "
                "checked_at, first_gone_at, confirm_after "
                "FROM freshness_link_observations WHERE material_id = ? "
                "ORDER BY checked_at DESC, rowid DESC LIMIT 1",
                (material_id,),
            ).fetchone()
        return None if row is None else self._row_to_observation(row)

    def active_first_gone_at(self, material_id: str) -> datetime | None:
        """Return the ``first_gone_at`` timestamp of an unbroken gone streak for ``material_id``, if any."""
        with self._db.read() as conn:
            rows = conn.execute(
                "SELECT outcome, first_gone_at FROM freshness_link_observations "
                "WHERE material_id = ? ORDER BY checked_at DESC, rowid DESC",
                (material_id,),
            ).fetchall()
        for row in rows:
            outcome = str(row["outcome"])
            if outcome == "ok":
                return None
            if outcome in ("suspected_gone", "confirmed_gone") and row["first_gone_at"]:
                return _parse_iso_datetime(str(row["first_gone_at"]))
        return None

    def _execute(self, sql: str, params: Sequence[Any]) -> None:
        """One write. A missing parent job fails with ``sqlite3.IntegrityError``: a link check is only
        stored for a durable ``explore_jobs`` row (no foreign-key bypass, 0.4.0 review R2-09)."""
        with self._db.write() as conn:
            conn.execute(sql, tuple(params))

    @staticmethod
    def _row_to_publication(row: sqlite3.Row) -> KbPublicationDate:
        precision = cast(KbPublicationPrecision, str(row["precision"]))
        origin = cast(KbPublicationOrigin, str(row["origin"]))
        year = int(row["year"]) if row["year"] is not None else None
        month = int(row["month"]) if row["month"] is not None else None
        pub_date = (
            date.fromisoformat(str(row["publication_date"]))
            if row["publication_date"] is not None
            else None
        )
        evidence_url = str(row["evidence_url"]) if row["evidence_url"] is not None else None
        return KbPublicationDate(
            year=year,
            date=pub_date,
            month=month,
            precision=precision,
            origin=origin,
            evidence_url=evidence_url,
            checked_at=_parse_iso_datetime(row["checked_at"]),
            guess=bool(row["guess"]),
            year_end=row["year_end"],
        )

    @staticmethod
    def _row_to_observation(row: sqlite3.Row) -> KbLinkObservation:
        checked_at = _parse_iso_datetime(str(row["checked_at"])) or datetime.now(UTC)
        return KbLinkObservation(
            material_id=str(row["material_id"]),
            url=str(row["url"]),
            outcome=cast(KbLinkOutcome, str(row["outcome"])),
            reason=row["reason"],
            status_code=int(row["status_code"]) if row["status_code"] is not None else None,
            checked_at=checked_at,
            first_gone_at=_parse_iso_datetime(row["first_gone_at"]),
            confirm_after=_parse_iso_datetime(row["confirm_after"]),
        )
