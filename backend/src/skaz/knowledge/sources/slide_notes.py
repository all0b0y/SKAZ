"""Read presentation-order speaker notes and corroborating chart values from internal OOXML parts."""

from __future__ import annotations

import io
import posixpath
from zipfile import ZipFile

from lxml import etree  # type: ignore[import-untyped]

from .pdf import PdfRejected


def _part(archive: ZipFile, name: str) -> etree._Element:
    if archive.getinfo(name).file_size > 8 * 1024 * 1024:
        raise PdfRejected("A presentation metadata file is too large.")
    parser = etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True)
    return etree.fromstring(archive.read(name), parser=parser)


def _links(archive: ZipFile, name: str, kind: str) -> dict[str, str]:
    parent, filename = posixpath.split(name)
    path = f"{parent}/_rels/{filename}.rels"
    if path not in archive.NameToInfo:
        return {}
    items = {}
    for node in _part(archive, path):
        if node.get("TargetMode") == "External" or not node.get("Type", "").endswith("/" + kind):
            continue
        target = posixpath.normpath(posixpath.join(parent, node.get("Target", ""))).lstrip("/")
        if target.startswith("ppt/") and target in archive.NameToInfo:
            items[str(node.get("Id"))] = target
    return items


def pptx_notes(data: bytes) -> list[str | None]:
    with ZipFile(io.BytesIO(data)) as archive:
        try:
            root = "ppt/presentation.xml"
            slides = _links(archive, root, "slide")
            result: list[str | None] = []
            for slide in _part(archive, root).iterfind(".//{*}sldId"):
                key = next((str(v) for k, v in slide.attrib.items() if str(k).endswith("}id")), "")
                target = slides.get(key)
                note = next(iter(_links(archive, target, "notesSlide").values()), None) if target else None
                lines: list[str] = []
                if note:
                    for shape in _part(archive, note).iterfind(".//{*}sp"):
                        placeholder = shape.find(".//{*}ph")
                        if placeholder is not None and placeholder.get("type") != "body":
                            continue
                        for paragraph in shape.iterfind(".//{*}p"):
                            lines.append("".join(t.text or "" for t in paragraph.iterfind(".//{*}t")))
                result.append("\n".join(lines).strip() or None)
            return result
        except (KeyError, etree.XMLSyntaxError) as error:
            raise PdfRejected("The slide notes could not be read.") from error


ChartSource = tuple[tuple[str, float], ...]


def _values(element: etree._Element, series: str) -> list[str]:
    points: dict[int, str] = {}
    for pt in element.iterfind(f"{{*}}{series}//{{*}}pt"):
        index = int(pt.get("idx", "-1"))
        value = pt.findtext("{*}v")
        if not value or not 0 <= index < 200 or index in points:
            return []
        points[index] = value.strip()
    if set(points) != set(range(len(points))):
        return []
    return [points[i] for i in range(len(points))]


def pptx_charts(data: bytes) -> dict[int, list[ChartSource]]:
    """Read cached category/value pairs. Never open workbooks, links, or macros."""
    import math

    by_slide: dict[int, list[ChartSource]] = {}
    with ZipFile(io.BytesIO(data)) as archive:
        root = "ppt/presentation.xml"
        try:
            slides = _links(archive, root, "slide")
            remaining = 32 * 1024 * 1024
            for page, slide in enumerate(_part(archive, root).iterfind(".//{*}sldId"), 1):
                key = next((str(v) for k, v in slide.attrib.items() if str(k).endswith("}id")), "")
                if not (target := slides.get(key)):
                    continue
                linked = _links(archive, target, "chart")
                if not linked:
                    continue
                remaining -= archive.getinfo(target).file_size
                if remaining < 0:
                    break
                for frame in _part(archive, target).iterfind(".//{*}chart"):
                    ref = next((str(v) for k, v in frame.attrib.items() if str(k).endswith("}id")), "")
                    if not (part := linked.get(ref)):
                        continue
                    remaining -= archive.getinfo(part).file_size
                    if remaining < 0:
                        return by_slide
                    series = _part(archive, part).findall(".//{*}barChart/{*}ser")
                    if len(series) != 1:
                        continue
                    cats = _values(series[0], "cat")
                    values = [float(v) for v in _values(series[0], "val")]
                    if len(cats) != len(values) or len(cats) < 2 or not all(map(math.isfinite, values)):
                        continue
                    by_slide.setdefault(page, []).append(tuple(zip(cats, values, strict=True)))
        except (KeyError, ValueError, etree.XMLSyntaxError):
            # Incomplete optional caches cannot replace visible page evidence.
            pass
    return by_slide
