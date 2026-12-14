"""Recognise pages missing text without reimporting a document or changing old segment ids."""

from __future__ import annotations

import io
from typing import TYPE_CHECKING

from PIL import Image

from ...native_io import disk_call
from ..errors import NotFound
from ..library.fsio import dump_json, write_atomic
from ..library.layout import SERVICE_DIR
from ..wiki.jobs import JobContext, WikiBusy
from .card_window import is_stored_card, open_card
from .document_card import card_pages, render_card_section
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
    with open_card(sources.kb, record) as card:
        pages = []
        for number in range(1, card.pages + 1):
            if number in covered:
                continue
            # Check metadata before reading image bytes. Blocked pages never enter OCR.
            part = card.part(f"p{number}")
            if (
                part
                and b"<figure " in part
                and b'data-blocked="1"' not in part
                and b'data-text="1"' not in part
            ):
                pages.append(number)
    if not pages:
        raise ReaderInvalid("There are no scanned pages without text in this document.")
    return pages


def _lines(scan: KbTextRegions) -> str:
    """Vision returns lines. Tesseract returns individual words in reading order."""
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


def _read_page(sources: SourceService, record: MaterialRecord, number: int) -> Cleaned:
    with open_card(sources.kb, record) as card:
        section = card_pages(card.html(number, visual=True))[0]
        raw = render_card_section(section, number)
    with Image.open(io.BytesIO(raw)) as image:
        return clean_invisible(_lines(recognize(image, number)), page=number)


def _save(sources: SourceService, record: MaterialRecord, readings: dict[int, Cleaned]) -> int:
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
            covered = {part.page for part in files.fragments}
            pages = {n: text for n, text in readings.items() if n not in covered and text.text.strip()}
            fragments = to_fragments(
                Paragraph(line.strip(), page=n)
                for n, text in pages.items()
                for line in text.text.splitlines()
                if line.strip()
            )
            if not fragments:
                raise ReaderInvalid("No readable text was found on these pages.")
            added = kb.append_fragments(record.id, fragments)
            sources.rescan(record.id, segs={part.seg for part in added})
            intake.hidden.extend(
                flag_instructions([item for text in pages.values() for item in text.findings])
            )
            intake.failure = None
            data = intake.model_dump(mode="json")
            previous = data.get("recognized_pages", [])
            data["recognized_pages"] = sorted(set(previous) | pages.keys())
            write_atomic(files.directory / SERVICE_DIR / INTAKE_FILE, dump_json(data))
            if current.status == "failed":
                kb.set_material_status(record.id, "ready")
            return len(pages)


async def read_scans(wiki: WikiService, sources: SourceService, record: MaterialRecord) -> JobRecord:
    """Use the existing correction job lifecycle, without a model or network request."""
    pages = await disk_call(_missing, sources, record)
    if wiki.jobs.running("corrections", record.id):
        raise WikiBusy("SKAZ is already reading this document.")
    jobs = await disk_call(wiki.ingest.list_jobs, material_id=record.id)
    if any(job.state in ("running", "queued") for job in jobs):
        raise WikiBusy("Wait for the current job on this material to finish.")

    async def work(job: JobContext) -> None:
        readings = {}
        await job.count(parts_total=len(pages))
        for index, number in enumerate(pages, 1):
            readings[number] = await disk_call(_read_page, sources, record, number)
            await job.count(parts_done=index)
        count = await disk_call(_save, sources, record, readings)
        await job.log(f"Read text on {count} of {len(pages)} scanned pages.")

    return await wiki.jobs.start("corrections", record.id, "checking_recognition", work)
