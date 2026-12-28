"""Recognise pages missing text without reimporting a document or changing old segment ids."""

from __future__ import annotations

import io
from collections import Counter
from dataclasses import dataclass
from hashlib import sha256
from typing import TYPE_CHECKING

from PIL import Image

from ...native_io import disk_call
from ..errors import NotFound
from ..library.fsio import dump_json, write_atomic
from ..library.layout import SERVICE_DIR
from ..wiki.jobs import JobContext, WikiBusy
from . import local_ocr
from .card_window import is_stored_card, open_card
from .document_card import _failure, card_pages, render_card_section
from .fragments import Paragraph, to_fragments
from .guard import Cleaned, clean_invisible
from .intake import flag_instructions
from .material_info import INTAKE_FILE
from .reader import ReaderInvalid
from .regions import KbTextRegions, recognize

if TYPE_CHECKING:
    from ..ingest.jobs import JobRecord
    from ..store.records import MaterialRecord
    from ..wiki.service import WikiService
    from .service import SourceService


def _missing(sources: SourceService, record: MaterialRecord) -> list[int]:
    if record.status not in ("failed", "ready"):
        raise WikiBusy("Wait until this document has finished importing.")
    covered = {part.page for part in sources.kb.material_repo.fragments(record.id)}
    issues = (record.origin or {}).get("ocr_issues", {})
    with open_card(sources.kb, record) as card:
        pages = []
        for number in range(1, card.pages + 1):
            retry = str(number) in issues and issues[str(number)] != "blank"
            if not retry and number in covered:
                continue
            # Check metadata before reading image bytes. Blocked pages never enter OCR.
            part = card.part(f"p{number}")
            if (
                part
                and b"<figure " in part
                and b'data-blocked="1"' not in part
                and (retry or b'data-text="1"' not in part)
            ):
                pages.append(number)
    if not pages:
        raise ReaderInvalid("There are no scanned pages without text in this document.")
    return pages


def _lines(scan: KbTextRegions) -> str:
    """Prefer engine line IDs so a rotated scan keeps its reading order."""
    if all(region.line is not None for region in scan.regions):
        rows: dict[int, list[str]] = {}
        for region in scan.regions:
            rows.setdefault(region.line or 0, []).append(region.text)
        return "\n".join(" ".join(row) for row in rows.values())
    lines: list[str] = []
    previous = None
    for region in scan.regions:
        rect = region.rect
        if (
            previous is not None
            and scan.engine == "tesseract"
            and abs(previous.y + previous.h / 2 - rect.y - rect.h / 2) < max(previous.h, rect.h) / 2
            and rect.x >= previous.x
        ):
            lines[-1] += " " + region.text
        else:
            lines.append(region.text)
        previous = rect
    return "\n".join(lines)


@dataclass(frozen=True)
class PageReading:
    text: Cleaned
    scan: KbTextRegions


def _read_page(sources: SourceService, record: MaterialRecord, number: int) -> PageReading:
    with open_card(sources.kb, record) as card:
        section = card_pages(card.html(number, visual=True))[0]
        raw = render_card_section(section, number)
    with Image.open(io.BytesIO(raw)) as image:
        scan = recognize(image, number)
        return PageReading(clean_invisible(_lines(scan), page=number), scan)


def _save(sources: SourceService, record: MaterialRecord, readings: dict[int, PageReading]) -> int:
    kb = sources.kb
    with kb.writing(), sources._lock:
        current = kb.material_repo.get(record.id)
        if not current:
            raise NotFound("Material not found.")
        if not is_stored_card(current) or current.origin != record.origin:
            raise ReaderInvalid("The source changed while SKAZ read the pages. Open it again.")
        with open_card(kb, current):
            files = sources._material_files(record.id)
            intake = sources._intake(files.directory)
            if not intake:
                raise ReaderInvalid("The document’s import record could not be read.")
            if not files.manifest.origin:
                raise ReaderInvalid("The original document is unavailable.")
            meta = files.manifest.origin.model_extra or {}
            issues = dict(meta.get("ocr_issues", {}))
            engines = dict(meta.get("ocr_engines", {}))
            refreshed = dict(meta.get("ocr_refresh", {}))
            boxes = dict((intake.model_extra or {}).get("ocr_boxes", {}))
            covered = {part.page for part in files.fragments}
            previous_lines = Counter(
                (part.page, " ".join(line.split()))
                for part in files.fragments
                for line in part.text.splitlines()
                if line.strip()
            )
            pages: dict[int, Cleaned] = {}
            lines = []
            failures = {}
            for n, reading in readings.items():
                scan = reading.scan
                if scan.issue:
                    failures[str(n)] = scan.issue
                    continue
                if (n in covered and str(n) not in issues) or not reading.text.text.strip():
                    continue
                # Append new lines only. Existing segment IDs stay valid even on mixed scans.
                for line in reading.text.text.splitlines():
                    key = (n, " ".join(line.split()))
                    if previous_lines[key]:
                        previous_lines[key] -= 1
                    elif line.strip():
                        lines.append(Paragraph(line.strip(), page=n))
                pages[n] = reading.text
                issues.pop(str(n), None)
                engines[str(n)] = scan.engine
                safe = scan.model_copy(
                    update={
                        "regions": [
                            region
                            for region in scan.regions
                            if clean_invisible(region.text, page=n).text == region.text
                        ]
                    }
                )
                payload = safe.model_dump_json()
                boxes[str(n)] = payload
                refreshed[str(n)] = sha256(payload.encode()).hexdigest()
            if not pages:
                raise ReaderInvalid(
                    _failure(failures) if failures else "No readable text was found on these pages."
                )
            origin = files.manifest.origin.model_copy(
                update={
                    "ocr_issues": issues,
                    "ocr_engines": engines,
                    "ocr_refresh": refreshed,
                }
            )
            added = kb.append_fragments(record.id, to_fragments(lines), origin=origin)
            guard = sources.rescan(record.id, segs={part.seg for part in added})
            intake.hidden.extend(
                flag_instructions([item for text in pages.values() for item in text.findings])
            )
            intake.failure = None
            data = intake.model_dump(mode="json")
            data["ocr_boxes"] = boxes
            previous = data.get("recognized_pages", [])
            data["recognized_pages"] = sorted(set(previous) | pages.keys())
            write_atomic(files.directory / SERVICE_DIR / INTAKE_FILE, dump_json(data))
            if current.status == "failed":
                kb.set_material_status(record.id, "ready")
            sources.record_publication(record.id, guard.excluded, catalogues=False)
            return len(pages)


async def read_scans(
    wiki: WikiService,
    sources: SourceService,
    record: MaterialRecord,
    *,
    page: int | None = None,
) -> JobRecord:
    """Use the existing correction job lifecycle, without a model or network request."""
    pages = await disk_call(_missing, sources, record)
    if page is not None:
        if page not in pages:
            raise ReaderInvalid("Choose a scanned page that needs text recognition.")
        pages = [page]
    if wiki.jobs.running("corrections", record.id):
        raise WikiBusy("SKAZ is already reading this document.")
    jobs = await disk_call(wiki.ingest.list_jobs, material_id=record.id)
    if any(job.state in ("running", "queued") for job in jobs):
        raise WikiBusy("Wait for the current job on this material to finish.")

    async def work(job: JobContext) -> None:
        readings = {}
        token = local_ocr.current_budget.set(local_ocr.Budget())
        wiki.jobs.reading_scans.add(job.job_id)
        try:
            await job.count(parts_total=len(pages))
            for index, number in enumerate(pages, 1):
                readings[number] = await disk_call(_read_page, sources, record, number)
                await job.count(parts_done=index)
        finally:
            wiki.jobs.reading_scans.discard(job.job_id)
            local_ocr.current_budget.reset(token)
        count = await disk_call(_save, sources, record, readings)
        await job.log(f"Read text on {count} of {len(pages)} scanned pages.")

    return await wiki.jobs.start("corrections", record.id, "checking_recognition", work)
