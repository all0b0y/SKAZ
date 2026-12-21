"""Upgrade a verified legacy card only when its exact source is selected again."""

from __future__ import annotations

import hashlib
from collections import Counter
from typing import TYPE_CHECKING

from ..ids import utc_now
from ..library.fsio import dump_json, write_atomic
from ..library.layout import SERVICE_DIR
from .card_window import is_stored_card, revision_name
from .document_card import CARD_NAME, card_pages
from .intake import Prepared, SourceRejected
from .material_info import INTAKE_FILE

if TYPE_CHECKING:
    from ..store.records import MaterialRecord
    from .service import SourceService


def eligible(record: MaterialRecord | None, digest: str) -> bool:
    if record is None or record.status != "ready" or not is_stored_card(record):
        return False
    origin = record.origin or {}
    return (
        origin.get("type") == "file"
        and origin.get("sha256") == digest
        and origin.get("extraction_version") in (None, 1)
    )


def upgrade(sources: SourceService, material_id: str, digest: str, fresh: Prepared) -> bool:
    """Keep the old HTML and every anchor. Only append missing independently recovered rows."""
    if fresh.failure or not fresh.original or not fresh.original.data:
        return False
    kb = sources.kb
    with kb.writing(), sources._lock:
        if not eligible(kb.material_repo.get(material_id), digest):
            return False
        files = sources._material_files(material_id)
        original = files.manifest.origin
        old = (original.model_extra if original else None) or {}
        intake = sources._intake(files.directory)
        if not original or old.get("sha256") != digest or not intake or intake.original != CARD_NAME:
            return False
        new = fresh.origin.model_extra or {}
        payload = fresh.original.data
        if new.get("sha256") != digest or new.get("stored_sha256") != hashlib.sha256(payload).hexdigest():
            raise SourceRejected("The document changed during refresh.")
        sections = card_pages(payload)
        if old.get("page_count", len(sections)) != len(sections):
            return False
        # Do not create alternate versions of manually restored or excluded passages.
        guard = sources._read_exclusions(files.directory)
        if guard.excluded or guard.restored:
            return False
        parsed_pages = {
            n
            for n, section in enumerate(sections, 1)
            if section.get("data-blocked") != "1"
            and (
                section.get("data-structures")
                or (section.get("data-words") and str(n) not in new.get("ocr_issues", {}))
            )
        }
        text = Counter((f.page, " ".join(f.text.split())) for f in files.fragments)
        additions = []
        for fragment in fresh.fragments:
            if fragment.page not in parsed_pages:
                continue
            key = fragment.page, " ".join(fragment.text.split())
            if text[key]:
                text[key] -= 1
            else:
                additions.append(fragment)
        # A crash before the manifest switch leaves the original card usable.
        origin = original.model_copy(
            update={
                **new,
                "card_revision": 2,
                "previous_card_sha256": old.get("stored_sha256"),
                "refreshed_at": utc_now(),
                "ocr_refresh": {},
            }
        )
        service_dir = files.directory / SERVICE_DIR
        if service_dir.is_symlink() or not service_dir.resolve().is_relative_to(kb.require().root.resolve()):
            raise SourceRejected("The document is outside the library.")
        path = service_dir / revision_name(origin.model_extra or {})
        if path.is_symlink() or path.name == CARD_NAME:
            raise SourceRejected("The updated document cannot be saved safely.")
        write_atomic(path, payload)
        added = kb.append_fragments(material_id, additions, origin=origin)
        report = sources.rescan(material_id, segs={f.seg for f in added})
        # Keep previous findings and speaker notes. Retain no stale OCR boxes.
        data = intake.model_dump(mode="json")
        data.pop("ocr_boxes", None)
        data["hidden"].extend(
            item.model_dump(mode="json") for item in fresh.findings if item not in intake.hidden
        )
        write_atomic(service_dir / INTAKE_FILE, dump_json(data))
        sources.record_publication(material_id, report.excluded, catalogues=False)
        return True
