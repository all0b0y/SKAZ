"""Read only speaker text, in presentation order, from internal OOXML relationships."""

from __future__ import annotations

import io
import posixpath
from zipfile import ZipFile

from lxml import etree

from .pdf import PdfRejected


def pptx_notes(data: bytes) -> list[str | None]:
    with ZipFile(io.BytesIO(data)) as archive:
        def part(name: str) -> etree._Element:
            if archive.getinfo(name).file_size > 8 * 1024 * 1024:
                raise PdfRejected("A presentation metadata file is too large.")
            parser = etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True)
            return etree.fromstring(archive.read(name), parser=parser)

        def links(name: str, kind: str) -> dict[str, str]:
            parent, filename = posixpath.split(name)
            path = f"{parent}/_rels/{filename}.rels"
            if path not in archive.NameToInfo:
                return {}
            items = {}
            for node in part(path):
                if node.get("TargetMode") == "External" or not node.get("Type", "").endswith("/" + kind):
                    continue
                target = posixpath.normpath(posixpath.join(parent, node.get("Target", ""))).lstrip("/")
                if target.startswith("ppt/") and target in archive.NameToInfo:
                    items[str(node.get("Id"))] = target
            return items

        try:
            root = "ppt/presentation.xml"
            slides = links(root, "slide")
            result: list[str | None] = []
            for slide in part(root).iterfind(".//{*}sldId"):
                key = next((str(v) for k, v in slide.attrib.items() if str(k).endswith("}id")), "")
                target = slides.get(key)
                note = next(iter(links(target, "notesSlide").values()), None) if target else None
                lines: list[str] = []
                if note:
                    for shape in part(note).iterfind(".//{*}sp"):
                        placeholder = shape.find(".//{*}ph")
                        if placeholder is not None and placeholder.get("type") != "body":
                            continue
                        for paragraph in shape.iterfind(".//{*}p"):
                            lines.append("".join(t.text or "" for t in paragraph.iterfind(".//{*}t")))
                result.append("\n".join(lines).strip() or None)
            return result
        except (KeyError, etree.XMLSyntaxError) as error:
            raise PdfRejected("The slide notes could not be read.") from error
