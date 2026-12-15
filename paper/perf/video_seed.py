"""C10. Encode an offline H.264 test pattern with an AAC stereo track in a disposable profile."""
from __future__ import annotations

import subprocess
import sys
import tempfile
from pathlib import Path

from reader_seed import seed_media

from skaz.knowledge.service import KnowledgeService

SECONDS = 24


def generate(ffmpeg: Path, destination: Path) -> None:
    if not ffmpeg.is_absolute() or not ffmpeg.is_file():
        raise FileNotFoundError("C10 needs an absolute path to a local FFmpeg with libx264 and AAC.")
    # Silence exercises the audio track without emitting a test tone on the user's computer.
    subprocess.run(
        [
            str(ffmpeg), "-nostdin", "-hide_banner", "-loglevel", "error", "-n",
            "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30",
            "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
            "-t", str(SECONDS), "-map", "0:v:0", "-map", "1:a:0",
            "-c:v", "libx264", "-threads:v", "3", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-movflags", "+faststart", str(destination),
        ],
        check=True, timeout=120,
    )


def seed(data: Path, root: Path, ffmpeg: Path) -> None:
    profile = data.parent
    if (profile.parent != Path(tempfile.gettempdir()).resolve() or not profile.name.startswith("skaz-paper-")
            or data != profile / "data" or root != profile / "Documents" / "SKAZ"):
        raise ValueError("Expected a disposable Paper library.")
    inputs = Path(tempfile.mkdtemp(prefix="video-inputs-", dir=root.parent))
    clip = inputs / "pattern.mp4"
    generate(ffmpeg, clip)
    kb = KnowledgeService(data, documents_dir=root.parent, documents_sandbox=root.parent)
    try:
        kb.start()
        if kb.require().root.resolve() != root:
            raise ValueError("Expected the temporary library to be connected.")
        folder = kb.create_folder("Reader measurements").id
        seed_media(kb, folder, clip, "Offline video pattern", "video", SECONDS * 1000)
    finally:
        kb.close()


if __name__ == "__main__":
    seed(Path(sys.argv[1]).resolve(strict=True), Path(sys.argv[2]).resolve(strict=True), Path(sys.argv[3]))
