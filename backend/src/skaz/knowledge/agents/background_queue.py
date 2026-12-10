"""Fenced state for one BB thread per durable background AgentTurn."""

from __future__ import annotations

import hashlib
import sqlite3
import time
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Literal, cast
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field

from ..store.database import KnowledgeDatabase

Provider = Literal["codex", "acp-hermes-agent", "acp-opencode"]
Phase = Literal["queued", "reserving", "bound", "dispatching"]
StopReason = Literal["cancelled", "timeout", "unsafe"]
ResultKind = Literal[
    "auth", "cancelled", "context_limit", "incompatible", "indeterminate", "limit",
    "network", "other", "timeout", "workspace",
]
MAX_TEXT_CHARS = 2_000_000
CHUNK_PAGE = 100


class BackgroundRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    provider: Provider
    library_id: str = Field(default="", max_length=160)
    run_id: str = Field(min_length=1, max_length=256)
    prompt: str = Field(min_length=1, max_length=MAX_TEXT_CHARS)
    model: str | None = Field(default=None, max_length=256)
    effort: str | None = Field(default=None, max_length=64)


class BackgroundUsage(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    input_tokens: int | None = Field(default=None, ge=0)
    output_tokens: int | None = Field(default=None, ge=0)
    cached_input_tokens: int | None = Field(default=None, ge=0)
    cache_write_tokens: int | None = Field(default=None, ge=0)
    reasoning_tokens: int | None = Field(default=None, ge=0)


class BackgroundResult(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    status: Literal["completed", "failed"]
    output: str | None = Field(default=None, max_length=MAX_TEXT_CHARS)
    usage: BackgroundUsage | None = None
    kind: ResultKind | None = None
    unsent: bool = False
    retry_blocked: bool = False


class LeaseLost(RuntimeError):
    """The claim was superseded or no longer permits the requested operation."""


@dataclass(frozen=True)
class BackgroundClaim:
    id: str
    lease: str
    deadline_ms: int
    phase: Phase
    request: BackgroundRequest | None
    project_id: str | None
    thread_id: str | None
    message_id: str | None
    cursor: int
    stop_reason: StopReason | None


@dataclass(frozen=True)
class BackgroundPage:
    chunks: tuple[tuple[int, str], ...]
    result: BackgroundResult | None


def _wall_ms() -> int:
    return time.time_ns() // 1_000_000


class BackgroundQueue:
    def __init__(
        self, db: KnowledgeDatabase, *, now_ms: Callable[[], int] = _wall_ms, lease_ms: int = 30_000,
    ) -> None:
        self._db = db
        self._now_ms = now_ms
        self._lease_ms = lease_ms

    @contextmanager
    def _write(self) -> Iterator[tuple[sqlite3.Connection, int]]:
        with self._db.write() as db:
            db.execute("BEGIN IMMEDIATE")
            yield db, self._now_ms()

    def enqueue(self, request: BackgroundRequest, *, timeout_ms: int) -> str:
        encoded = request.model_dump_json()
        fingerprint = hashlib.sha256(encoded.encode()).hexdigest()
        with self._write() as (db, now):
            db.execute(
                "INSERT INTO bb_background_jobs(id, fingerprint, request, library_id, phase, deadline_ms) "
                "VALUES (?, ?, ?, ?, 'queued', ?) ON CONFLICT(fingerprint) DO NOTHING",
                (uuid4().hex, fingerprint, encoded, request.library_id, now + timeout_ms),
            )
            return str(db.execute(
                "SELECT id FROM bb_background_jobs WHERE fingerprint = ?", (fingerprint,),
            ).fetchone()["id"])

    def claim(self, library_id: str = "") -> BackgroundClaim | None:
        with self._write() as (db, now):
            self._expire(db, now)
            row = db.execute(
                "UPDATE bb_background_jobs SET lease = ?, lease_expires_ms = ? WHERE id = ("
                " SELECT id FROM bb_background_jobs WHERE library_id=? AND lease_expires_ms <= ?"
                " AND (result IS NULL OR (stop_reason IS NOT NULL AND cleanup_done = 0))"
                " ORDER BY stop_reason IS NULL, deadline_ms, rowid LIMIT 1"
                ") RETURNING *", (uuid4().hex, now + self._lease_ms, library_id, now),
            ).fetchone()
            return self._claim(row) if row is not None else None

    def heartbeat(self, job: str, lease: str) -> BackgroundClaim:
        with self._write() as (db, now):
            self._leased(db, now, job, lease)
            row = db.execute(
                "UPDATE bb_background_jobs SET lease_expires_ms = ? WHERE id = ? RETURNING *",
                (now + self._lease_ms, job),
            ).fetchone()
            return self._claim(row)

    def begin_reservation(self, job: str, lease: str, project: str | None = None) -> None:
        with self._write() as (db, now):
            row = self._leased(db, now, job, lease)
            if row["phase"] != "queued" or row["result"] is not None:
                raise LeaseLost("Job is no longer queued")
            db.execute(
                "UPDATE bb_background_jobs SET phase='reserving', project_id=? WHERE id=?", (project, job),
            )

    def bind(self, job: str, lease: str, project: str, thread: str, message: str) -> None:
        with self._write() as (db, now):
            row = self._leased(db, now, job, lease)
            if row["phase"] == "bound" and (row["project_id"], row["thread_id"], row["message_id"]) == (
                project, thread, message,
            ):
                return
            if (row["phase"] != "reserving" or row["result"] is not None
                    or row["project_id"] not in (None, project)):
                raise LeaseLost("Cannot bind this job")
            db.execute(
                "UPDATE bb_background_jobs SET phase='bound', project_id=?, thread_id=?, message_id=? "
                "WHERE id=?",
                (project, thread, message, job),
            )

    def begin_dispatch(self, job: str, lease: str) -> None:
        self._transition(job, lease, "bound", "dispatching")

    def _transition(self, job: str, lease: str, expected: Phase, new: Phase) -> None:
        with self._write() as (db, now):
            row = self._leased(db, now, job, lease)
            if row["phase"] != expected or row["result"] is not None:
                raise LeaseLost("Job phase changed")
            db.execute("UPDATE bb_background_jobs SET phase = ? WHERE id = ?", (new, job))

    def progress(self, job: str, lease: str, *, cursor: int, chunks: Sequence[tuple[int, str]]) -> None:
        with self._write() as (db, now):
            row = self._leased(db, now, job, lease)
            if row["phase"] != "dispatching" or row["result"] is not None:
                raise LeaseLost("Job is no longer accepting output")
            if cursor < row["cursor"]:
                return
            previous = 0
            count = row["output_chars"]
            for seq, text in chunks:
                if not previous < seq <= cursor:
                    raise ValueError("Unexpected event sequence")
                previous = seq
                if seq <= row["cursor"]:
                    continue
                count += len(text)
                if count > MAX_TEXT_CHARS:
                    raise ValueError("Background output exceeded limit")
                db.execute("INSERT INTO bb_background_chunks(job_id, seq, text) VALUES (?, ?, ?)",
                           (job, seq, text))
            db.execute(
                "UPDATE bb_background_jobs SET cursor=?, output_chars=? WHERE id=?", (cursor, count, job),
            )

    def finish(self, job: str, lease: str, result: BackgroundResult) -> None:
        with self._write() as (db, now):
            row = self._leased(db, now, job, lease)
            if row["result"] is not None:
                return  # A cancellation or deadline won the race.
            if result.status == "completed":
                if row["phase"] != "dispatching":
                    raise LeaseLost("Job was not dispatched")
                partial = "".join(chunk["text"] for chunk in db.execute(
                    "SELECT text FROM bb_background_chunks WHERE job_id=? ORDER BY seq", (job,),
                ))
                if result.output is None or not result.output.startswith(partial):
                    result = BackgroundResult(status="failed", kind="indeterminate", retry_blocked=True)
                elif tail := result.output[len(partial):]:
                    db.execute("INSERT INTO bb_background_chunks(job_id, seq, text) VALUES (?, ?, ?)",
                               (job, row["cursor"] + 1, tail))
            db.execute(
                "UPDATE bb_background_jobs SET result=?, request=NULL, lease=NULL, lease_expires_ms=0 "
                "WHERE id=?",
                (result.model_dump_json(exclude={"output"}), job),
            )

    def release(self, job: str, lease: str) -> None:
        with self._write() as (db, now):
            self._leased(db, now, job, lease)
            db.execute("UPDATE bb_background_jobs SET lease=NULL, lease_expires_ms=0 WHERE id=?", (job,))

    def cancel(self, job: str) -> None:
        with self._write() as (db, now):
            self._expire(db, now)
            self._stop(db, "cancelled", job=job)

    def stop_unsafe(self, job: str, lease: str) -> None:
        """Persist fail-closed cleanup when a hidden thread asks to perform an unsafe action."""
        with self._write() as (db, now):
            self._leased(db, now, job, lease)
            self._stop(db, "unsafe", job=job)

    def cleanup(self, job: str, lease: str) -> None:
        with self._write() as (db, now):
            row = self._leased(db, now, job, lease)
            if row["stop_reason"] is None:
                raise LeaseLost("Job does not require cleanup")
            db.execute(
                "UPDATE bb_background_jobs SET cleanup_done=1, lease=NULL, lease_expires_ms=0 WHERE id=?",
                (job,),
            )

    def read(self, job: str, after: int) -> BackgroundPage:
        with self._db.read() as db:
            reference = db.execute(
                "SELECT deadline_ms, result FROM bb_background_jobs WHERE id=?", (job,),
            ).fetchone()
        if (reference is not None and reference["result"] is None
                and reference["deadline_ms"] <= self._now_ms()):
            with self._write() as (db, now):
                self._expire(db, now)
        with self._db.read() as db:
            row = db.execute("SELECT result FROM bb_background_jobs WHERE id=?", (job,)).fetchone()
            if row is None:
                raise LeaseLost("Unknown job")
            chunks = db.execute(
                "SELECT seq,text FROM bb_background_chunks WHERE job_id=? AND seq>? ORDER BY seq LIMIT ?",
                (job, after, CHUNK_PAGE + 1),
            ).fetchall()
            result = (
                BackgroundResult.model_validate_json(row["result"])
                if row["result"] is not None and len(chunks) <= CHUNK_PAGE else None
            )
            page = tuple((chunk["seq"], chunk["text"]) for chunk in chunks[:CHUNK_PAGE])
            return BackgroundPage(page, result)

    def _leased(self, db: sqlite3.Connection, now: int, job: str, lease: str) -> sqlite3.Row:
        self._expire(db, now)
        row: sqlite3.Row | None = db.execute(
            "SELECT * FROM bb_background_jobs WHERE id=? AND lease=? AND lease_expires_ms>?",
            (job, lease, now),
        ).fetchone()
        if row is None:
            raise LeaseLost("Background work lease expired")
        return row

    def _expire(self, db: sqlite3.Connection, now: int) -> None:
        self._stop(db, "timeout", deadline=now)

    @staticmethod
    def _stop(db: sqlite3.Connection, reason: StopReason, *, job: str = "", deadline: int = 0) -> None:
        result = BackgroundResult(
            status="failed", kind="incompatible" if reason == "unsafe" else reason, retry_blocked=True,
        )
        selector, value = ("id=?", job) if job else ("deadline_ms<=?", deadline)
        db.execute(
            f"UPDATE bb_background_jobs SET result=?, request=NULL, stop_reason=?, "
            f"cleanup_done=(phase='queued') WHERE result IS NULL AND {selector}",
            (result.model_dump_json(), reason, value),
        )

    @staticmethod
    def _claim(row: sqlite3.Row) -> BackgroundClaim:
        return BackgroundClaim(
            id=row["id"], lease=row["lease"], deadline_ms=row["deadline_ms"], phase=cast(Phase, row["phase"]),
            request=(BackgroundRequest.model_validate_json(row["request"])
                     if row["request"] is not None else None),
            project_id=row["project_id"], thread_id=row["thread_id"], message_id=row["message_id"],
            cursor=row["cursor"], stop_reason=row["stop_reason"],
        )
