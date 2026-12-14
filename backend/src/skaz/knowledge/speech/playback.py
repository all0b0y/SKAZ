"""Resolve a material to an existing local import or a supported site's own player."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from ...import_store import ImportSource, digest_file
from ...media_source import InvalidMediaSource, video_source
from ..errors import KnowledgeError, NotFound
from ..sources.paths import given_path, resolved_file
from .media import UnsupportedMedia, file_kind
from .service import SpeechService


class PlaybackInvalid(KnowledgeError):
    status_code = 422


@dataclass(frozen=True)
class KbChapter:
    start_ms: int
    title: str


@dataclass(frozen=True)
class KbPlayback:
    kind: Literal["embed", "file", "none"]
    url: str | None
    file_state: Literal["found", "moved"] | None
    path: str | None
    stills: Literal["allowed", "not_allowed"]
    duration_ms: int | None
    chapters: list[KbChapter]


def _player_url(url: str) -> str:
    source = video_source(url)
    if source.platform == "youtube":
        return f"https://www.youtube-nocookie.com/embed/{source.video_id}?enablejsapi=1&playsinline=1"
    if source.platform == "vimeo":
        secret = source.url.removeprefix("https://vimeo.com/").partition("/")[2]
        suffix = f"?h={secret}" if secret else ""
        return f"https://player.vimeo.com/video/{source.video_id}{suffix}"
    if source.platform == "vk":
        owner, number = source.video_id.split("_")
        return f"https://vk.com/video_ext.php?oid={owner}&id={number}&js_api=1"
    return f"https://rutube.ru/play/embed/{source.video_id}/"


def _chapters(raw: object, duration: int | None) -> list[KbChapter]:
    result: dict[int, KbChapter] = {}
    for entry in raw[:1000] if isinstance(raw, list) else []:
        if not isinstance(entry, dict):
            continue
        start, title = entry.get("start_ms"), entry.get("title")
        if (isinstance(start, int) and start >= 0 and (not duration or start < duration)
                and isinstance(title, str) and title.strip()):
            result[start] = KbChapter(start, title.strip()[:200])
    return [result[start] for start in sorted(result)]


def _locate(speech: SpeechService, source: ImportSource, kind: str, replacement: str | None) -> ImportSource:
    path, info = resolved_file(
        given_path(replacement if replacement is not None else source.path, PlaybackInvalid),
        speech.kb.data_dir, PlaybackInvalid,
    )
    try:
        if file_kind(path) != kind:
            raise PlaybackInvalid("Choose the original media file.")
    except UnsupportedMedia as exc:
        raise PlaybackInvalid(str(exc)) from exc
    if info.st_size != source.size_bytes:
        raise PlaybackInvalid("This is a different file.")
    # Recheck identity on relocation. Ordinary byte-range requests only need the original stat.
    if replacement is None:
        if path != Path(source.path) or info.st_mtime_ns != source.mtime_ns:
            raise PlaybackInvalid("The original file changed.")
        return source
    if digest_file(path) != source.sha256:
        raise PlaybackInvalid("This is a different file.")
    return ImportSource(str(path), path.name, info.st_size, info.st_mtime_ns, source.sha256,
                        prepare_media=source.prepare_media)


def playback(speech: SpeechService, material_id: str, replacement: str | None = None) -> KbPlayback:
    """A manifest is editable. Only the import database can authorize a path on this machine."""
    material = speech.kb.material_repo.get(material_id)
    if not material:
        raise NotFound("Material not found.")
    carrier = speech.carriers.get(material_id)
    record = speech.legacy.import_record(carrier.session_id) if carrier and carrier.is_import else None
    duration = (record.audio_duration_ms or record.declared_duration_ms) if record else None
    origin = material.origin or {}
    chapters = _chapters(origin.get("chapters"), duration)
    if (material.kind in ("audio", "video") and record and record.source.kind == "local"
            and record.source.sha256 == origin.get("sha256")):
        try:
            file = _locate(speech, record.source, material.kind, replacement)
        except PlaybackInvalid:
            if replacement is not None:
                raise
            return KbPlayback("file", None, "moved", record.source.path, "not_allowed", duration, chapters)
        if replacement is not None:
            speech.legacy.relocate_import(record, file)
        url = f"skaz-media://library/{material_id}?size={file.size_bytes}&mtime={file.mtime_ns}"
        return KbPlayback("file", url, "found", file.path, "not_allowed", duration, chapters)
    if replacement is not None:
        raise PlaybackInvalid("This material has no local media file.")
    link = origin.get("url")
    if material.kind == "video_link" and isinstance(link, str):
        try:
            visual = speech.guard.visual
            policy = visual._policy_for(video_source(link))
            allowed = policy.retrieval_permitted and policy.retention_permitted and visual.frame_retriever
            return KbPlayback("embed", _player_url(link), None, None, "allowed" if allowed else "not_allowed",
                              duration, chapters)
        except InvalidMediaSource:
            pass
    return KbPlayback("none", None, None, None, "not_allowed", duration, chapters)
