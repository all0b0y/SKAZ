"""Synthetic, offline P23–P26 inputs. No speech engine, provider or private library is used."""
from __future__ import annotations

import math
import sys
import tempfile
import wave
import zlib
from pathlib import Path
from typing import Literal

from PIL import Image, ImageDraw

from skaz import repository
from skaz.db import Database
from skaz.gateways.soniox_async import AsyncToken
from skaz.import_store import ImportSource, ImportStore, digest_file
from skaz.knowledge.ids import new_id, utc_now_ms
from skaz.knowledge.markdown.source import Origin
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources import drawing, figures
from skaz.knowledge.sources.clips import KbClip, KbClipMoment
from skaz.knowledge.sources.reader import records
from skaz.knowledge.sources.service import SourceService
from skaz.knowledge.speech.carriers import CarrierRepository
from skaz.knowledge.speech.projector import SpeechProjector


def chart_file(path: Path, image: Image.Image) -> None:
    """One vector plot with ticks and a second, independent raster plot on the same PDF page."""
    ops = ["BT /F1 14 Tf 50 760 Td (Offline sample of a periodic function) Tj ET",
           "1 w 80 450 m 560 450 l S 80 450 m 80 690 l S"]
    for i in range(5):
        x, y = 80 + 120*i, 450 + 60*i
        ops += [f"{x} 450 m {x} 445 l S BT /F1 10 Tf {x-3} 432 Td ({i}) Tj ET",
                f"80 {y} m 75 {y} l S BT /F1 10 Tf 66 {y-3} Td ({i}) Tj ET"]
    ops.append("0.15 0.3 0.8 RG")
    for n in range(1000):
        ops.append(f"{80+480*n/999:.5f} {570+75*math.sin(n/50):.5f} {'l' if n else 'm'}")
    ops += ["S BT /F1 11 Tf 80 392 Td (Figure 1. One thousand samples.) Tj ET",
            "q 480 0 0 240 80 100 cm /Im1 Do Q",
            "BT /F1 11 Tf 80 70 Td (Figure 2. Raster plot.) Tj ET"]
    commands = "\n".join(ops).encode("ascii")
    pixels = zlib.compress(image.tobytes())
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 800] /Resources "
        b"<< /Font << /F1 4 0 R >> /XObject << /Im1 6 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n" % len(commands) + commands + b"\nendstream",
        b"<< /Type /XObject /Subtype /Image /ColorSpace /DeviceRGB /BitsPerComponent 8 "
        b"/Width %d /Height %d /Filter /FlateDecode /Length %d >>\nstream\n"
        % (*image.size, len(pixels)) + pixels + b"\nendstream",
    ]
    content = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for i, obj in enumerate(objects, 1):
        offsets.append(len(content))
        content.extend(b"%d 0 obj\n" % i + obj + b"\nendobj\n")
    xref = len(content)
    content.extend(b"xref\n0 7\n0000000000 65535 f \n")
    for offset in offsets:
        content.extend(b"%010d 00000 n \n" % offset)
    content.extend(b"trailer << /Size 7 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % xref)
    path.write_bytes(content)


def seed_charts(kb: KnowledgeService, folder: str, inputs: Path) -> None:
    source = SourceService(kb)
    picture = Image.new("RGB", (960, 480), "white")
    draw = ImageDraw.Draw(picture)
    draw.line([(80, 48), (80, 400), (880, 400)], "black", 2)
    for n in range(5):
        x, y = 80 + n*200, 400-n*88
        draw.text((x-6, 412), str(n), "black", font_size=22)
        draw.text((48, y-12), str(n), "black", font_size=22)
    draw.line([(80+n, 224-100*math.sin(n/45)) for n in range(801)], "#3a68cf", 4)
    picture.save(inputs / "sample.png")
    chart_file(inputs / "sample.pdf", picture)
    source.add_file(inputs / "sample.png", folder, "Offline chart image", to_wiki=False)
    result = source.add_file(inputs / "sample.pdf", folder, "Offline chart document", to_wiki=False)
    if result.failure:
        raise ValueError(result.failure)

    # Count actual backend calls on consecutive opens. The profiler observes, never replaces code.
    calls = 0

    def trace(frame, event, _arg):
        nonlocal calls
        if event == "call" and frame.f_code is drawing.read_chart.__code__:
            calls += 1

    previous = sys.getprofile()
    try:
        sys.setprofile(trace)
        for _ in range(2):
            plots = figures.list_figures(source, result.material_id).figures
    finally:
        sys.setprofile(previous)
    points = sum(len(s.points) for f in plots if f.data for s in f.data.series)
    if points != 1000 or not any(f.source == "raster" for f in plots):
        raise ValueError(f"The PDF did not import the expected test plots ({points} points).")
    if calls:
        raise ValueError(f"P24. Chart checks were repeated while opening the PDF ({calls}).")
    print(f"P24 reopen read_chart calls = {calls}, vector points = {points}")


def seed_recording(kb: KnowledgeService, folder: str, inputs: Path) -> None:
    # A two-hour PCM file of digital silence. Its text is synthetic benchmark data only.
    path = inputs / "two-hours.wav"
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, 8000, 0, "NONE", ""))
        for _ in range(120):
            stream.writeframesraw(bytes(8000*2*60))
    duration = 7_200_000
    mid, tokens = seed_media(kb, folder, path, "Offline two hour recording", "audio", duration)
    seed_moments(kb, mid, tokens, duration)


def write_video(path: Path, seconds: int) -> None:
    """An actual seekable video track. No decoder shim, microphone, speech engine or network."""
    import av

    with av.open(str(path), "w", format="webm") as container:
        stream = container.add_stream("libvpx", rate=1)
        stream.width = 96
        stream.height = 54
        stream.pix_fmt = "yuv420p"
        stream.options = {"deadline": "realtime", "cpu-used": "8", "g": "10"}
        for second in range(seconds):
            frame = av.VideoFrame.from_image(
                Image.new("RGB", (96, 54), (second % 240, 75, (second // 60) % 120))
            )
            frame.pts = second
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)


def seed_video(kb: KnowledgeService, folder: str, inputs: Path) -> None:
    path = inputs / "two-hours.webm"
    duration = 7_200_000
    write_video(path, duration // 1000)
    mid, tokens = seed_media(kb, folder, path, "Offline two hour video", "video", duration)
    seed_moments(kb, mid, tokens, duration)


def seed_moments(kb: KnowledgeService, mid: str, tokens: list[AsyncToken], duration: int) -> None:
    with records(kb, mid, "clips.json", KbClip) as clips:
        for i, start in enumerate(range(60_000, duration, 60_000)):
            clips.append(KbClip(id=new_id("clip"), material_id=mid, created_at=utc_now_ms(),
                                title=f"Minute {i+1}", note=None, text=tokens[(i+1)*10].text,
                                target=KbClipMoment(kind="moment", start_ms=start, end_ms=start+12_000),
                                still_frame_id=None))


def seed_media(
    kb: KnowledgeService, folder: str, path: Path, title: str, kind: Literal["audio", "video"], duration: int,
) -> tuple[str, list[AsyncToken]]:
    """Register a generated local file with synthetic timed text and no speech engine."""
    info = path.stat()
    source = ImportSource(str(path), path.name, info.st_size, info.st_mtime_ns, digest_file(path))
    db = Database(kb.data_dir / "skaz.sqlite3")
    try:
        sid = repository.create_session(db, title).id
        store = ImportStore(db)
        store.create(sid, source=source, model="offline-fixture", translate=False,
                     translation_target_language="en", used_languages=None, declared_duration_ms=duration)
        store.mark_processing(sid, transcription_id="offline-fixture")
        tokens = [AsyncToken(f"Sample passage number {i+1}.", t, t+1000, 1, None, "en", "none")
                  for i, t in enumerate(range(0, duration, 6000))]
        store.apply_transcript(sid, tokens=tokens, audio_duration_ms=duration)
        chapters = [{"title": f"Part {i+1}", "start_ms": start}
                    for i, start in enumerate(range(0, duration, 600_000))]
        origin = Origin(type="file", file_name=path.name, session_id=sid, sha256=source.sha256,
                        size_bytes=source.size_bytes, chapters=chapters)
        mid = kb.create_material(folder, title, kind, [], origin=origin).manifest.id
        CarrierRepository(kb.db).add(mid, sid, kind)
        SpeechProjector(kb, db.read).project(mid, sid, final=True)
        return mid, tokens
    finally:
        db.close()


def seed_wiki(kb: KnowledgeService, folder: str) -> None:
    """Small, reproducible linked pages in the dedicated reader profile only."""
    from skaz.knowledge.chats.fix_part import WikiFixPart
    from skaz.knowledge.chats.model import Chat, Message, TextPart
    from skaz.knowledge.chats.store import ChatRepository
    from skaz.knowledge.ids import utc_now
    from skaz.knowledge.ingest.pages import spaced
    from skaz.knowledge.markdown.page import Block, Cite, PageDocument, PageMeta
    from skaz.knowledge.markdown.source import FragmentInput

    title = "Periodic motion"
    now = utc_now()
    folder_ids = (folder,)
    kb.create_page(PageDocument(
        PageMeta(new_id("pg"), "concept", title="Frequency", language="en", folders=folder_ids),
        spaced([Block.create(new_id("c"), "explanation", "Cycles per second.")]),
    ))
    pid = new_id("pg")
    sources = []
    claims = []
    fixes = []
    for i, count in enumerate([8, 9]):
        quote = f"Our test recorded {count} cycles per second."
        source = kb.create_material(folder, f"Sample run {i+1}", "text", [FragmentInput(quote)])
        sources.append(source.manifest.id)
        text = f"Sample {i+1} covered {count} repetitions."
        claim = Block.create(new_id("c"), "from_source", text, cites=(Cite(sources[-1], 1, quote),))
        claims.append(claim)
        fixes.append(WikiFixPart(new_id("fix"), pid, claim.id, title, text,
                                 f"Sample {i+1} measured {count} cycles in one second.",
                                 "State the interval explicitly."))
    parts = [Block.create(new_id("c"), "explanation", "A cycle repeats after a fixed interval."),
             *claims, Block.create(new_id("c"), "connection", "See also [[Frequency]]."),
             Block.create(new_id("c"), "explanation",
                          "| Trial | Error |\n| --- | --- |\n| A | 12% |\n| B | 8% |")]
    kb.create_page(PageDocument(
        PageMeta(pid, "concept", title=title, language="en", folders=folder_ids, sources=tuple(sources)),
        spaced(parts),
    ))
    chat_id = new_id("chat")
    chats = ChatRepository(kb.db)
    chats.create(Chat(chat_id, "Compare intervals", False, False, "codex", None, None, None, (),
                      False, "", now, now))
    chats.add_messages([
        Message(new_id("msg"), chat_id, 1, "user", "done", now, (TextPart("Check both samples"),)),
        Message(new_id("msg"), chat_id, 2, "assistant", "done", now,
                (TextPart("Two local observations"), *fixes), saved_page_id=pid),
    ], {"updated_at": now})
    alert = kb.notify("discrepancy", "Compare samples", payload={"page_id": pid, "sides": [
        {"text": b.body, "material_title": f"Sample run {i+1}"} for i, b in enumerate(claims)
    ]}, requires_action=True, subject={"type": "page", "id": pid})
    with kb.db.write() as db:
        db.execute(
            "INSERT INTO wiki_discrepancies(id,page_id,block_a,block_b,notification_id,created_at) "
            "VALUES (?,?,?,?,?,?)",
            (new_id("dis"), pid, claims[0].id, claims[1].id, alert.id, now),
        )


if __name__ == "__main__":
    data, root = (Path(arg).resolve() for arg in sys.argv[1:])
    if not all(path.is_relative_to(Path(tempfile.gettempdir()).resolve()) for path in (data, root)):
        raise ValueError("Only temporary benchmark libraries can be seeded.")
    kb = KnowledgeService(data, documents_dir=root.parent, documents_sandbox=root.parent)
    try:
        kb.start()
        if kb.require().root.resolve() != root:
            raise ValueError("Expected the temporary library to be connected.")
        inputs = Path(tempfile.mkdtemp(prefix="reader-inputs-", dir=root.parent))
        folder = kb.create_folder("Reader measurements").id
        seed_recording(kb, folder, inputs)
        seed_video(kb, folder, inputs)
        seed_charts(kb, folder, inputs)
        seed_wiki(kb, folder)
    finally:
        kb.close()
