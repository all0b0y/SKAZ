"""Identify and read only previously retained linked-video frames."""
from __future__ import annotations

import re
from collections import Counter

from ...media_source import video_source
from ..errors import KnowledgeError, NotFound
from .service import SourceService
from .visual import PreparedVisual, RetainedFrameRecord

_SHA256 = re.compile(r"[0-9a-f]{64}")


def saved_frames_for_material(
    sources: SourceService, material_id: str,
) -> tuple[tuple[RetainedFrameRecord, ...], str]:
    """Check the active library, current source identity and each stored record before exposing it."""
    material = sources.kb.material_repo.get(material_id)
    if material is None:
        raise NotFound("Material not found.")
    origin = (material.origin or {}).get("url")
    if material.kind != "video_link" or not isinstance(origin, str):
        return (), material.title
    try:
        source_url = video_source(origin).url
        frames = sources.visual.saved_video_frames(material_id, source_url)
    except (KnowledgeError, OSError, ValueError, RuntimeError):
        return (), material.title
    ids = Counter(frame.frame_id for frame in frames)
    eligible = tuple(frame for frame in frames if (
        ids[frame.frame_id] == 1 and frame.locator.kind == "video_frame"
        and frame.locator.material_id == material_id and frame.locator.source_url == source_url
        and frame.locator.timestamp_ms is not None and frame.retained_because
        and _SHA256.fullmatch(frame.sha256)
        and frame.frame_id == f"frm-{frame.locator.timestamp_ms}-{frame.sha256[:8]}"
    ))
    return eligible, material.title


def read_saved_frame(
    sources: SourceService, material_id: str, record: RetainedFrameRecord, *, max_bytes: int,
) -> PreparedVisual:
    """Recheck that the bounded bytes and record match the caller's already-verified locator."""
    source_url = record.locator.source_url
    if source_url is None:
        raise NotFound("Saved frame not found.")
    try:
        image = sources.visual.read_retained_frame(material_id, record.frame_id, max_bytes=max_bytes,
                                                  expected_source_url=source_url)
    except (KnowledgeError, OSError, ValueError, RuntimeError) as error:
        raise NotFound("Saved frame not found.") from error
    if image.sha256 != record.sha256 or image.locator != record.locator:
        raise NotFound("Saved frame not found.")
    return image
