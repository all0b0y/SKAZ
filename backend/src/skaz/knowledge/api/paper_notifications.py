"""Bounded reads and reversible local decisions for the Paper notifications screen."""
from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from ..ids import utc_now
from ..service import KnowledgeService
from ..store.database import MAX_DB_INT
from ..store.repositories import _NEXT_SEQ, _notification
from .deps import KbDep, kb_call
from .notifications import notification_view
from .schemas_wiki2 import KbNotificationFeed, KbNotificationsRead

router = APIRouter(prefix="/kb/paper/notifications", include_in_schema=False, tags=["paper"])
Section = Literal["all", "decisions", "updates"]
_DECISION = "(requires_action = 1 AND resolved_at IS NULL)"


class Page(KbNotificationFeed):
    updates: int
    unread_updates: int
    next_id: str | None


def _page(kb: KnowledgeService, section: Section, limit: int, after_id: str | None,
          focus_id: str | None) -> Page:
    where = "dismissed_at IS NULL"
    if section == "decisions":
        where += " AND " + _DECISION
    elif section == "updates":
        where += " AND NOT " + _DECISION
    params: list[str] = []
    with kb.db.read() as conn:
        counts = conn.execute(
            "SELECT count(*) AS total, count(*) FILTER (WHERE read_at IS NULL) AS unread,"
            f" count(*) FILTER (WHERE {_DECISION}) AS decisions,"
            f" count(*) FILTER (WHERE NOT {_DECISION} AND read_at IS NULL) AS unread_updates,"
            " (SELECT coalesce(max(seq), 0) FROM notifications) AS seq"
            " FROM notifications WHERE dismissed_at IS NULL"
        ).fetchone()
        # Include a deep link even if it is far down the log. Exclude it from subsequent pages.
        focused = []
        if focus_id:
            if not after_id:
                focused = conn.execute(
                    f"SELECT * FROM notifications WHERE {where} AND id = ?", (focus_id,)
                ).fetchall()
            where += " AND id != ?"
            params.append(focus_id)
        if after_id:
            where += (
                " AND (coalesce(resolved_at, created_at), rowid) <"
                " (SELECT coalesce(resolved_at, created_at), rowid FROM notifications WHERE id = ?)"
            )
            params.append(after_id)
        rows = conn.execute(
            f"SELECT * FROM notifications WHERE {where}"
            " ORDER BY coalesce(resolved_at, created_at) DESC, rowid DESC LIMIT ?",
            (*params, limit + 1),
        ).fetchall()
        items = [notification_view(_notification(row), kb.notification_actions)
                 for row in focused + rows[:limit]]
        # Jump to a corrected word without loading every transcript fragment in the reader.
        words = {n.id: n for n in items if n.kind == "doubtful_corrections" and not n.resolved_at}
        if words:
            marks = ",".join("?" for _ in words)
            query = (
                "SELECT n.id, c.id, f.start_ms FROM notifications AS n"
                " JOIN json_each(n.payload, '$.correction_ids') AS j"
                " JOIN corrections AS c ON c.id=j.value"
                " AND c.material_id=json_extract(n.payload,'$.material_id')"
                " JOIN fragments AS f ON f.material_id=c.material_id AND f.seg=c.seg"
                f" WHERE n.id IN ({marks}) AND c.state='doubtful' AND f.start_ms IS NOT NULL"
            )
            for notice in words.values():
                notice.payload["word_times"] = {}
            for notice_id, word_id, at in conn.execute(query, tuple(words)):
                words[notice_id].payload["word_times"][word_id] = at
    return Page(
        items=items,
        cursor=counts["seq"], unread=counts["unread"], requires_action=counts["decisions"],
        updates=counts["total"] - counts["decisions"], unread_updates=counts["unread_updates"],
        next_id=rows[limit - 1]["id"] if len(rows) > limit else None,
    )


@router.get("")
async def notifications(kb: KbDep, section: Section = "all",
                        limit: Annotated[int, Query(ge=1, le=101)] = 36,
                        after_id: str | None = None, focus_id: str | None = None) -> Page:
    return await kb_call(_page, kb, section, limit, after_id, focus_id)


@router.post("/read-updates", status_code=204)
async def read_updates(kb: KbDep, body: KbNotificationsRead) -> Response:
    """Do not clear unaddressed decisions or events arriving while the user was reading."""
    def mark() -> None:
        with kb.db.write() as conn:
            conn.execute(
                "UPDATE notifications SET read_at = ? WHERE dismissed_at IS NULL"
                f" AND read_at IS NULL AND seq <= ? AND NOT {_DECISION}",
                (utc_now(), body.up_to_seq),
            )

    await kb_call(mark)
    return Response(status_code=204)


class Decision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    seq: int = Field(ge=1, le=MAX_DB_INT)


@router.post("/{notification_id}/keep")
async def keep_link(kb: KbDep, notification_id: str, body: Decision) -> Decision:
    """Keep the original address. The failed material itself remains untouched."""
    def keep() -> int | None:
        now = utc_now()
        with kb.db.write() as conn:
            row = conn.execute(
                "UPDATE notifications SET resolved_at = ?, resolution = 'keep_link',"
                f" read_at = coalesce(read_at, ?), seq = {_NEXT_SEQ}"
                " WHERE id = ? AND seq = ? AND kind = 'link_failed' AND requires_action = 1"
                " AND resolved_at IS NULL AND dismissed_at IS NULL RETURNING seq",
                (now, now, notification_id, body.seq),
            ).fetchone()
            return int(row[0]) if row else None

    seq = await kb_call(keep)
    if seq is not None:
        kb.notification_repo.notify_changed()
    if seq is None:
        raise HTTPException(409, "This notification has changed.")
    return Decision(seq=seq)


class Undo(Decision):
    unread: bool


@router.post("/{notification_id}/undo", status_code=204)
async def undo(kb: KbDep, notification_id: str, body: Undo) -> Response:
    """Undo a matching local choice only. Never undo edits, corrections, or import jobs."""
    def reopen() -> bool:
        with kb.db.write() as conn:
            cursor = conn.execute(
                "UPDATE notifications SET dismissed_at = NULL, resolved_at = NULL, resolution = NULL,"
                f" read_at = CASE WHEN ? THEN NULL ELSE read_at END, seq = {_NEXT_SEQ}"
                " WHERE id = ? AND seq = ? AND requires_action = 1 AND ("
                " (kind = 'link_failed' AND resolution = 'keep_link' AND dismissed_at IS NULL)"
                " OR (kind = 'discrepancy' AND resolution = 'keep_both' AND dismissed_at IS NULL))",
                (body.unread, notification_id, body.seq),
            )
            return cursor.rowcount == 1

    if not await kb_call(reopen):
        raise HTTPException(409, "This notification has changed.")
    kb.notification_repo.notify_changed()
    return Response(status_code=204)
