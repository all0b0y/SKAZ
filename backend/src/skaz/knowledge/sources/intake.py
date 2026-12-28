"""Extract → clean (layer 2) → fragments: the part of adding a material that touches no library.

Each ``prepare_*`` returns a ``Prepared`` the service publishes. Nothing here
writes files or calls the network.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from hashlib import sha256
from pathlib import Path

from ..errors import KnowledgeError
from ..markdown.source import FragmentInput, MaterialKind, Origin
from .document_card import CARD_NAME, build_card
from .fragments import (
    first_words_title,
    paragraph_of_offset,
    sanitize_title,
    text_paragraphs,
    to_fragments,
)
from .guard import Finding, clean_invisible, detect_instruction
from .html import ArticleExtraction, extract_article
from .markdown_blocks import block_of_offset, markdown_blocks
from .slide_notes import ChartSource
from .visual import (
    MAX_IMAGE_BYTES,
    PreparedVisual,
    VisualSourceLocator,
    inspect_image_bytes,
)

TEXT_EXTENSIONS = frozenset({".txt", ".md", ".markdown"})
PDF_EXTENSIONS = frozenset({".pdf"})
DOCX_EXTENSIONS = frozenset({".docx"})
PRESENTATION_EXTENSIONS = frozenset({".pptx", ".key"})
IMAGE_EXTENSIONS = frozenset({".jpg", ".jpeg", ".png", ".webp", ".heic"})
#: A PDF with at least this many pages is filed as a book.
BOOK_PAGES = 100
_TEXT_FINDING_KINDS = frozenset({"unicode_tags", "hidden_html", "html_comment", "hidden_pdf_text"})


class SourceRejected(KnowledgeError):
    status_code = 422


@dataclass(frozen=True)
class Original:
    """The file stored with a material. It may be a normalized representation."""

    name: str
    data: bytes | None = None
    path: Path | None = None
    expected_size: int | None = None
    expected_sha256: str | None = None


@dataclass(frozen=True)
class Prepared:
    kind: MaterialKind
    #: The document's own title (already made a valid name), if it has one.
    title: str | None
    #: Used when there is no title: file name, domain, "Pasted text".
    fallback_title: str
    fragments: list[FragmentInput]
    findings: list[Finding]
    origin: Origin
    extractor: str
    original: Original | None = None
    #: Set when no text could be extracted; the material is created as ``failed`` with this reason.
    failure: str | None = None
    extra: dict[str, object] = field(default_factory=dict)


def flag_instructions(findings: Sequence[Finding]) -> list[Finding]:
    """Layer 3 over removed hidden text too: hidden instructions are marked (strong signal of an attack)."""
    flagged = []
    for finding in findings:
        if finding.kind in _TEXT_FINDING_KINDS and detect_instruction(finding.original) is not None:
            finding = finding.model_copy(update={"instruction": True})
        flagged.append(finding)
    return flagged


def prepare_text(
    text: str,
    *,
    origin: Origin,
    original_name: str = "original.txt",
    title: str | None = None,
    fallback: str = "Pasted text",
    markdown: bool = False,
) -> Prepared:
    cleaned = clean_invisible(text)
    if markdown:  # headings, lists, quotes, code and tables keep their roles (QA B3)
        blocks = markdown_blocks(cleaned.text)
        paragraphs = [block.paragraph for block in blocks]
        findings = [item.at(index=block_of_offset(blocks, item.offset or 0)) for item in cleaned.findings]
    else:
        paragraphs = text_paragraphs(cleaned.text)
        findings = [
            item.at(index=paragraph_of_offset(cleaned.text, item.offset or 0)) for item in cleaned.findings
        ]
    derived = title
    if derived is None and markdown:
        heading = next((line for line in cleaned.text.splitlines() if line.startswith("# ")), None)
        derived = sanitize_title(heading[2:]) if heading else None
    if derived is None and not markdown and origin.type == "paste":
        derived = first_words_title(cleaned.text)
    return Prepared(
        kind="text",
        title=derived,
        fallback_title=fallback,
        fragments=to_fragments(paragraphs),
        findings=flag_instructions(findings),
        origin=origin,
        extractor="markdown" if markdown else "text",
        original=Original(original_name, data=text.encode("utf-8")),
        failure=None if paragraphs else "This text is empty after removing invisible characters.",
    )


def decode_text_file(data: bytes) -> str:
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16")
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        pass
    try:
        east = data.decode("cp1251")
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace")
    # The same bytes can be accented Latin letters or Cyrillic. A Latin word
    # interrupted by isolated Cyrillic letters is usually a Western encoding.
    try:
        west = data.decode("cp1252")
    except UnicodeDecodeError:
        return east
    if re.search(r"\b[а-яёіїєґ]{2,}\b", east, re.I):
        return east
    if re.search(r"[a-z]", east, re.I):
        return west
    return east if re.search(r"[а-яёіїєґ]", east, re.I) else west


NOT_TEXT = "This isn't a text file. SKAZ reads .txt and .md files that hold text."
_CONTROL = frozenset(range(0x20)) - {0x09, 0x0A, 0x0C, 0x0D, 0x1B}


def looks_binary(data: bytes) -> bool:
    """Random or binary bytes (QA B17): a NUL, or more than 5 % control bytes, in the first 8 KB.

    UTF-16 text (with its BOM) holds NULs by design and is text.
    """
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return False
    head = data[:8192]
    if not head:
        return False
    if b"\x00" in head:
        return True
    return sum(byte in _CONTROL for byte in head) > len(head) * 0.05


def prepare_text_file(data: bytes, file_name: str, *, origin: Origin) -> Prepared:
    if looks_binary(data):
        raise SourceRejected(NOT_TEXT)
    stem = Path(file_name).stem
    markdown = Path(file_name).suffix.lower() in (".md", ".markdown")
    prepared = prepare_text(
        decode_text_file(data),
        origin=origin,
        original_name=f"original{Path(file_name).suffix}",
        fallback=sanitize_title(stem) or "Text",
        markdown=markdown,
    )
    title = prepared.title if markdown else sanitize_title(stem)
    return Prepared(
        prepared.kind,
        title,
        prepared.fallback_title,
        prepared.fragments,
        prepared.findings,
        origin,
        prepared.extractor,
        Original(f"original{Path(file_name).suffix.lower()}", data=data),
        prepared.failure,
    )


def prepare_pdf(
    data: bytes, *, origin: Origin, fallback: str, original: Original,
    chart_sources: dict[int, list[ChartSource]] | None = None,
) -> Prepared:
    converted = Path(origin.file_name or "").suffix.lower() in PRESENTATION_EXTENSIONS
    extraction, card = (
        build_card(data, fallback, chart_sources=chart_sources, presentation=converted)
        if converted or chart_sources else build_card(data, fallback)
    )
    # A freshly rendered presentation PDF describes the conversion time, not the source.
    kind: MaterialKind = "book" if not converted and extraction.page_count >= BOOK_PAGES else "pdf"
    return Prepared(
        kind=kind,
        title=extraction.title,
        fallback_title=fallback,
        fragments=to_fragments(extraction.paragraphs),
        findings=flag_instructions(extraction.findings),
        origin=origin.model_copy(update={
            **({} if converted else extraction.file_dates),
            "source_format": "slides" if converted else "pdf",
            "size_bytes": (origin.model_extra or {}).get("size_bytes") or (None if converted else len(data)),
            "sha256": (origin.model_extra or {}).get("sha256") or sha256(data).hexdigest(),
            "stored_sha256": sha256(card).hexdigest(),
            "display_format": "document",
            "page_count": extraction.page_count,
            "extraction_version": 2,
            "ocr_issues": extraction.ocr_issues,
            "ocr_engines": extraction.ocr_engines,
        }),
        extractor="pdf",
        original=Original(CARD_NAME, data=card),
        failure=extraction.failure,
        extra={"pages": extraction.page_count},
    )


def article_metadata(extraction: ArticleExtraction) -> dict[str, str]:
    """Keep the publisher's declarations separate from when SKAZ saved the page."""
    return {
        field: value for field, value in (
            ("published_at", extraction.published_at),
            ("modified_at", extraction.modified_at),
            ("author", extraction.author),
        ) if value
    }


def prepare_html(html: str, *, origin: Origin, fallback: str, original: Original) -> Prepared:
    extraction = extract_article(html)
    failure = None if extraction.paragraphs else "SKAZ couldn't find any article text on this page."
    return Prepared(
        kind="web",
        title=extraction.title,
        fallback_title=fallback,
        fragments=to_fragments(extraction.paragraphs),
        findings=flag_instructions(extraction.findings),
        origin=origin.model_copy(update=article_metadata(extraction)),
        extractor="html",
        original=original,
        failure=failure,
        extra={"site_name": extraction.site_name} if extraction.site_name else {},
    )


def prepare_image_bytes(
    data: bytes,
    file_name: str,
    *,
    material_id: str | None = None,
    max_bytes: int = MAX_IMAGE_BYTES,
) -> PreparedVisual:
    """Validate and wrap raw image bytes with a versioned locator (touches no library or network)."""
    import hashlib

    header = inspect_image_bytes(data, max_bytes=max_bytes)
    digest = hashlib.sha256(data).hexdigest()
    locator = VisualSourceLocator(
        version=1,
        kind="image",
        material_id=material_id,
        source_sha256=digest,
        file_name=Path(file_name).name,
    )
    return PreparedVisual(
        locator=locator,
        data=data,
        media_type=header.media_type,
        width=header.width,
        height=header.height,
        sha256=digest,
        retention_permitted=False,
    )
