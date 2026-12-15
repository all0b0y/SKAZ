"""Read display details for a batch of already authorized material ids."""
from __future__ import annotations

import json
import sqlite3
from typing import TypedDict

from ..agents.web import site_of


class Details(TypedDict, total=False):
    deleted_at: str
    created_at: str
    year: int | None
    by: str | None
    site: str | None


def citation_details(connection: sqlite3.Connection, library_id: str, ids: set[str]) -> dict[str, Details]:
    if not ids:
        return {}
    rows = connection.execute(
        "SELECT r.value AS material_id, m.origin, m.created_at, pub.year, d.deleted_at "
        "FROM json_each(?) r LEFT JOIN materials m ON m.id=r.value "
        "LEFT JOIN material_publications pub ON pub.material_id=m.id "
        "LEFT JOIN citation_removals d ON d.library_id=? AND d.material_id=r.value AND m.id IS NULL",
        (json.dumps(list(ids)), library_id),
    )
    result: dict[str, Details] = {}
    for row in rows:
        if row["deleted_at"]:
            result[row["material_id"]] = {"deleted_at": row["deleted_at"]}
            continue
        if not row["created_at"]:
            continue
        try:
            raw = json.loads(row["origin"] or "{}")
        except ValueError:
            raw = {}
        origin = raw if isinstance(raw, dict) else {}
        by = origin.get("author") or origin.get("authors")
        if isinstance(by, list):
            by = ", ".join(name for name in by if isinstance(name, str))
        url = origin.get("url")
        try:
            site = site_of(url) if isinstance(url, str) else None
        except ValueError:
            site = None
        result[row["material_id"]] = {
            "created_at": row["created_at"], "year": row["year"],
            "by": by[:240] if isinstance(by, str) and by else None, "site": site or None,
        }
    return result
