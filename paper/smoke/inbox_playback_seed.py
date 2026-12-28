"""A local video, local silence and timed corrections for the disposable Inbox playback smoke only."""

import sys
import tempfile
import wave
from pathlib import Path

from paper.perf.reader_seed import seed_media, write_video

from skaz.knowledge.corrections.model import CorrectionEntry, CorrectionsFile
from skaz.knowledge.corrections.store import CorrectionStore
from skaz.knowledge.ids import new_id, utc_now
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.service import KnowledgeService


def doubt(kb: KnowledgeService, mid: str, title: str) -> None:
    fragments = {item.start_ms: item for item in kb.material(mid).fragments}
    edits = [
        CorrectionEntry(
            id=new_id("cor"),
            seg=fragments[ms].seg,
            before="passage",
            after="sentence",
            start=fragments[ms].text.index("passage"),
            state="doubtful",
            created_at=utc_now(),
        )
        for ms in (0, 66_000)
    ]
    CorrectionStore(kb).write(mid, CorrectionsFile(material_id=mid, corrections=edits))
    kb.notify(
        "doubtful_corrections",
        title,
        body="Two words in the local recording",
        requires_action=True,
        subject={"type": "material", "id": mid},
        payload={"material_id": mid, "correction_ids": [edit.id for edit in edits]},
    )


def seed(base: Path) -> None:
    if base.parent != Path(tempfile.gettempdir()).resolve() or not base.name.startswith("skaz-paper-"):
        raise ValueError("Expected a disposable Paper profile.")
    docs = base / "Documents"
    data = base / "data"
    root = docs / "SKAZ"
    if any(path.resolve(strict=True) != path for path in (docs, data, root)):
        raise ValueError("Unexpected temporary profile path.")
    if any(path.is_symlink() for path in root.rglob("*")):
        raise ValueError("Expected a standalone temporary library.")

    kb = KnowledgeService(data, documents_dir=docs, documents_sandbox=docs)
    try:
        kb.start()
        if kb.require().root.resolve() != root or kb.materials():
            raise ValueError("Expected an empty, connected smoke library.")
        duration = 84
        sound = docs / "timed-words.wav"
        with sound.open("xb") as file, wave.open(file, "wb") as stream:
            stream.setparams((1, 2, 8000, 0, "NONE", ""))
            stream.writeframes(bytes(8000 * 2 * duration))
        video = docs / "timed-words.webm"
        write_video(video, duration)
        mid, _ = seed_media(kb, INBOX_ID, sound, "Offline voice memo", "audio", duration * 1000)
        doubt(kb, mid, "Check words in the memo")
        mid, _ = seed_media(kb, INBOX_ID, video, "Offline timestamp check", "video", duration * 1000)
        doubt(kb, mid, "Check timed words")
    finally:
        kb.close()


if __name__ == "__main__":
    seed(Path(sys.argv[1]).resolve(strict=True))
