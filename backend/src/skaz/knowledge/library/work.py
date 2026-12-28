"""What SKAZ is doing in the open library, in plain words.

Another library is not opened while there is any.
"""
from __future__ import annotations

from typing import TYPE_CHECKING

from ..api.reader import redrawing
from ..ingest.jobs import MATERIAL_JOB_KINDS

if TYPE_CHECKING:
    from ...runtime import Runtime

_JOBS = {
    "recheck": "Checking a page",
    "connections": "Finding connections",
    "folder_overview": "Writing a folder overview",
    "export": "Exporting the library",
    "topics": "Sorting materials",
    "deck": "Writing a deck",
}
_SEARCHES = {
    "links": "Checking links",
    "weekly": "The weekly check",
    "repeats": "Looking for repeats",
}


def wire_library_work(runtime: Runtime) -> None:
    """Every service that works on its own names its work, and drops what it remembers on a switch."""
    kb = runtime.kb
    kb.work += [runtime.kb_speech.work, lambda: _wiki(runtime), lambda: _searches(runtime),
                lambda: ["Answering in a chat"] if runtime.kb_chats.answering else [],
                lambda: ["Checking your answers"] if runtime.kb_study.checking else [],
                lambda: ["Redrawing a figure"] if redrawing(kb) else []]
    kb.switched += [runtime.kb_speech.library_switched, runtime.kb_ingest.library_switched]


def _wiki(runtime: Runtime) -> list[str]:
    with runtime.kb.db.read() as connection:
        rows = connection.execute(
            "SELECT j.kind, m.title FROM jobs j LEFT JOIN materials m ON m.id = j.target_id"
            " WHERE j.state = 'running' ORDER BY j.created_at, j.rowid").fetchall()
    materials = [row["title"] for row in rows if row["kind"] in MATERIAL_JOB_KINDS]
    lines = [f"Processing {len(materials)} materials"] if len(materials) > 1 else [
        f"Processing “{title}”" if title else "Processing a material" for title in materials]
    lines += dict.fromkeys(_JOBS.get(row["kind"], "Updating the wiki")
                           for row in rows if row["kind"] not in MATERIAL_JOB_KINDS)
    if not lines and (runtime.kb_ingest.busy or runtime.kb_wiki.busy):
        lines = ["Updating the wiki"]  # between a material and the overview and connections after it
    return lines


def _searches(runtime: Runtime) -> list[str]:
    with runtime.kb.db.read() as connection:
        rows = connection.execute("SELECT owner, title FROM explore_jobs WHERE state IN ('running', 'queued')"
                                  " ORDER BY created_at, rowid").fetchall()
    return list(dict.fromkeys(
        _SEARCHES.get(row["owner"]) or (f"Searching for papers: “{row['title']}”" if row["title"]
                                        else "Searching for papers") for row in rows))
