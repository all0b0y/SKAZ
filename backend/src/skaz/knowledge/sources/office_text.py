"""Plain text of slides and spreadsheets, read from their own XML. No office program is started."""

from __future__ import annotations

import io
import posixpath
import re
from collections.abc import Iterator
from zipfile import BadZipFile, ZipFile

from lxml import etree  # type: ignore[import-untyped]

from .intake import SourceRejected
from .slide_notes import _links, pptx_notes

MAX_PART_BYTES = 48 * 1024 * 1024
MAX_TOTAL_BYTES = 128 * 1024 * 1024
MAX_ENTRIES = 20_000
MAX_CELLS = 400_000
_PARSER = etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True, huge_tree=False)
_DAMAGED = "This file is damaged and can't be read."


def _open(data: bytes, required: str) -> ZipFile:
    try:
        archive = ZipFile(io.BytesIO(data))
    except BadZipFile as error:
        raise SourceRejected(_DAMAGED) from error
    entries = archive.infolist()
    if required not in archive.NameToInfo:
        raise SourceRejected(_DAMAGED)
    if any(item.flag_bits & 0x1 for item in entries):
        raise SourceRejected("This file is password-protected. Remove the password and add it again.")
    if len(entries) > MAX_ENTRIES or sum(item.file_size for item in entries
                                         if item.filename.endswith((".xml", ".rels"))) > MAX_TOTAL_BYTES:
        raise SourceRejected("This file is too large to open safely.")
    return archive


def _xml(archive: ZipFile, name: str) -> etree._Element:
    if archive.getinfo(name).file_size > MAX_PART_BYTES:
        raise SourceRejected("This file is too large to open safely.")
    return etree.fromstring(archive.read(name), parser=_PARSER)


def _relation(node: etree._Element) -> str:
    return next((str(value) for key, value in node.attrib.items() if str(key).endswith("}id")), "")


def pptx_slides(data: bytes, *, hidden: set[int] | None = None) -> list[str]:
    """The text of every slide in presentation order, its speaker notes last."""
    with _open(data, "ppt/presentation.xml") as archive:
        try:
            targets = _links(archive, "ppt/presentation.xml", "slide")
            slides: list[str] = []
            for item in _xml(archive, "ppt/presentation.xml").iterfind(".//{*}sldId"):
                target = targets.get(_relation(item))
                slide = _xml(archive, target) if target is not None else None
                if hidden is not None and slide is not None and slide.get("show") in ("0", "false", "off"):
                    hidden.add(len(slides) + 1)
                lines = [] if slide is None else [
                    "".join(run.text or "" for run in paragraph.iterfind(".//{*}t")).strip()
                    for paragraph in slide.iterfind(".//{*}p")
                ]
                slides.append("\n".join(line for line in lines if line))
        except (KeyError, etree.XMLSyntaxError, BadZipFile) as error:
            raise SourceRejected(_DAMAGED) from error
    for index, note in enumerate(pptx_notes(data)[:len(slides)]):
        if note:
            slides[index] = (slides[index] + "\nSpeaker notes: " + note).strip()
    return slides


def _column(reference: str) -> int:
    number = 0
    for letter in re.match(r"[A-Z]*", reference).group():  # type: ignore[union-attr]
        number = number * 26 + ord(letter) - 64
    return number - 1


def _rows(sheet: etree._Element, shared: list[str]) -> Iterator[tuple[int, list[str]]]:
    seen = 0
    for position, row in enumerate(sheet.iterfind(".//{*}sheetData/{*}row"), 1):
        cells: list[str] = []
        for cell in row.iterfind("{*}c"):
            seen += 1
            if seen > MAX_CELLS:
                raise SourceRejected("This spreadsheet has too many cells to read at once.")
            kind = cell.get("t")
            if cell.find("{*}f") is not None and not cell.findtext("{*}v"):
                value = "[formula not calculated]"
            elif kind == "inlineStr":
                value = "".join(node.text or "" for node in cell.iterfind(".//{*}t"))
            else:
                raw = cell.findtext("{*}v") or ""
                if kind == "s":
                    value = shared[int(raw)] if raw.isdigit() and int(raw) < len(shared) else ""
                elif kind == "b":
                    value = "TRUE" if raw == "1" else "FALSE"
                else:
                    value = raw
            column = _column(cell.get("r") or "")
            if 0 <= column < 16_384 and column >= len(cells):
                cells.extend([""] * (column - len(cells)))
            cells.append(re.sub(r"\s+", " ", value).strip())
        while cells and not cells[-1]:
            cells.pop()
        if cells:
            number = row.get("r") or ""
            yield int(number) if number.isdigit() else position, cells


def xlsx_sheets(data: bytes, *, hidden: set[int] | None = None) -> list[tuple[str, str]]:
    """Every sheet as tab-separated lines that start with the row number. Values, never formulas.

    Dates stay the serial numbers the file stores: a guess at a cell's format could change the value.
    """
    with _open(data, "xl/workbook.xml") as archive:
        try:
            shared: list[str] = []
            if "xl/sharedStrings.xml" in archive.NameToInfo:
                shared = ["".join(run.text or "" for run in item.iterfind(".//{*}t"))
                          for item in _xml(archive, "xl/sharedStrings.xml").iterfind("{*}si")]
            targets: dict[str, str] = {}
            for link in _xml(archive, "xl/_rels/workbook.xml.rels"):
                if link.get("TargetMode") != "External" and str(link.get("Type", "")).endswith("/worksheet"):
                    path = posixpath.normpath(posixpath.join("/xl", link.get("Target", ""))).lstrip("/")
                    targets[str(link.get("Id"))] = path
            sheets: list[tuple[str, str]] = []
            for item in _xml(archive, "xl/workbook.xml").iterfind(".//{*}sheets/{*}sheet"):
                path = targets.get(_relation(item), "")
                if path not in archive.NameToInfo:
                    continue
                if hidden is not None and item.get("state") in ("hidden", "veryHidden"):
                    hidden.add(len(sheets) + 1)
                lines = [f"{number}\t" + "\t".join(cells)
                         for number, cells in _rows(_xml(archive, path), shared)]
                sheets.append((str(item.get("name") or f"Sheet {len(sheets) + 1}"), "\n".join(lines)))
            return sheets
        except (KeyError, ValueError, etree.XMLSyntaxError, BadZipFile) as error:
            if isinstance(error, SourceRejected):
                raise
            raise SourceRejected(_DAMAGED) from error
