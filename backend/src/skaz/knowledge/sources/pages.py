"""Read a verified page at a time. Never open an arbitrary path from a document."""

from __future__ import annotations

import base64
import io
from pathlib import Path
from typing import Literal

from PIL import Image
from pydantic import BaseModel

from ..errors import NotFound
from ..store.records import MaterialRecord
from .card_window import CardWindow, is_stored_card, open_card
from .document_card import card_pages, recognize_image, render_card_section
from .material_info import read_intake
from .pdf import PdfRejected
from .pdf_layout import poorly_read
from .service import SourceService


class KbPageImage(BaseModel):
    page: int
    width: int
    height: int
    image: str


class KbPageReading(BaseModel):
    page: int
    text: str
    poorly_read: bool


class KbSlide(BaseModel):
    n: int
    title: str | None
    text: str
    notes: str | None
    image: str


class KbSlides(BaseModel):
    slides: list[KbSlide]
    source: Literal["pptx", "key"]


def document(sources: SourceService, material_id: str) -> MaterialRecord:
    record = sources.kb.material_repo.get(material_id)
    if record is None or not is_stored_card(record):
        raise NotFound("No illustrated document is available for this material.")
    return record


def _verified_image(card: CardWindow, number: int) -> bytes:
    section = card_pages(card.html(number, visual=True))[0]
    return render_card_section(section, number)


def _page(card: CardWindow, number: int, width: int) -> KbPageImage:
    raw = _verified_image(card, number)
    with Image.open(io.BytesIO(raw)) as image:
        image.thumbnail((width, 3200), Image.Resampling.LANCZOS)
        output = io.BytesIO()
        image.save(output, "WEBP", quality=92, method=3)
        return KbPageImage(
            page=number, width=image.width, height=image.height,
            image="data:image/webp;base64," + base64.b64encode(output.getvalue()).decode("ascii"),
        )


def page_image(sources: SourceService, material_id: str, page: int, width: int = 1200) -> KbPageImage:
    with open_card(sources.kb, document(sources, material_id)) as card:
        return _page(card, page, width)


def read_page(sources: SourceService, material_id: str, page: int) -> KbPageReading:
    """Re-read only verified visible pixels locally. Keep the source and citation IDs intact."""
    with open_card(sources.kb, document(sources, material_id)) as card:
        raw = _verified_image(card, page)
    text = recognize_image(raw)
    if not text or not text.strip():
        raise PdfRejected("SKAZ could not read this page with local text recognition.")
    return KbPageReading(page=page, text=text, poorly_read=poorly_read([text]))


def slides(sources: SourceService, material_id: str) -> KbSlides:
    record = document(sources, material_id)
    extension = Path(str((record.origin or {}).get("file_name") or "")).suffix.casefold()
    if extension not in (".pptx", ".key"):
        raise NotFound("This material is not a presentation.")
    directory = sources.kb.require().locate_material(material_id, hint=record.rel_dir)
    notes = read_intake(directory).get("speaker_notes")
    by_page: dict[int, list[str]] = {}
    for fragment in sources.kb.material_repo.fragments(material_id):
        if fragment.page:
            by_page.setdefault(fragment.page, []).append(fragment.text)
    deck: list[KbSlide] = []
    size = 0
    with open_card(sources.kb, record) as card:
        for number in range(1, card.pages + 1):
            image = _page(card, number, 960)
            size += len(image.image)
            if size > 64 * 1024 * 1024:
                raise PdfRejected("This presentation is too large to preview. Open it as pages.")
            words = by_page.get(number, [])
            note = notes[number - 1] if isinstance(notes, list) and number <= len(notes) else None
            deck.append(KbSlide(
                n=number, title=words[0].splitlines()[0] if words and words[0] else None,
                text="\n".join(words), notes=note if isinstance(note, str) and note else None,
                image=image.image,
            ))
    return KbSlides(slides=deck, source="pptx" if extension == ".pptx" else "key")
