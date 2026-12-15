"""Paper benchmark corpus. CLI: library_seed.py DATA LIBRARY [--stress].

Run once after connecting a disposable library (optionally after chat_seed.py).
Creates actual SKAZ Markdown files, manifests, saved moments and chat threads,
then restarts the service to verify the counts. Reuse those two directories
across backend and UI runs. No source corpus, network, model or credentials are
needed. The two-hour media fixture is silence with a synthetic benchmark
transcript and saved moments. It cannot verify speech recognition.
"""

from __future__ import annotations

import argparse
import json
import tempfile
from dataclasses import dataclass
from pathlib import Path

from skaz.knowledge.chats.model import Chat, Message, TextPart
from skaz.knowledge.chats.store import ChatRepository
from skaz.knowledge.ids import new_id, utc_now
from skaz.knowledge.ingest.pages import spaced
from skaz.knowledge.markdown.page import Block, Cite, PageDocument, PageMeta, render_page
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.service import KnowledgeService

TOPICS = (
    "Garden", "Field", "Лёд", "Astrometry", "Seasons", "Evolution", "Оптика", "Геология",
    "Electrons", "Climate", "Pollen", "Ecology", "Estuary", "Prism", "Limestone", "Листья",
)
LECTURE = "Offline two hour recording"
LECTURE_LINES = 720
MOMENTS = 24


@dataclass(frozen=True)
class Size:
    materials: int = 1_000
    pages: int = 10_000
    fragments: int = 25_000
    chats: int = 200
    messages: int = 300

    @classmethod
    def profile(cls, stress: bool) -> Size:
        return cls(pages=50_000, fragments=1_000_000) if stress else cls()


def options(*, measure: bool = False) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("root", type=Path)
    parser.add_argument("--stress", action="store_true")
    if measure:
        parser.add_argument("--rounds", type=int, default=20)
    args = parser.parse_args()
    args.data, args.root = temporary_dirs(args.data, args.root)
    if measure and not 1 <= args.rounds <= 1_000:
        parser.error("--rounds must be between 1 and 1000")
    return args


def temporary_dirs(data: Path, root: Path) -> tuple[Path, Path]:
    temporary = Path(tempfile.gettempdir()).resolve()
    data, root = data.resolve(strict=True), root.resolve(strict=True)
    for path in (data, root):
        if not path.is_dir() or path == temporary or not path.is_relative_to(temporary):
            raise ValueError("Only a temporary Paper profile may be used.")
    if data == root or not (root / ".skaz" / "library.json").is_file():
        raise ValueError("Connect a disposable library before preparing this corpus.")
    return data, root


def connected(kb: KnowledgeService, root: Path) -> None:
    if not kb.open_connected() or kb.require().root.resolve() != root:
        raise ValueError("The benchmark library must be the one connected to this temporary profile.")
    kb.rescan(verify_manifests=False)


def inventory(kb: KnowledgeService) -> dict[str, int]:
    with kb.db.read() as db:
        return {
            "materials": db.execute("SELECT count(*) FROM materials").fetchone()[0],
            "fragments": db.execute("SELECT count(*) FROM fragments").fetchone()[0],
            "pages": db.execute("SELECT count(*) FROM pages WHERE kind='concept'").fetchone()[0],
            "chats": ChatRepository(kb.db).count(),
            "messages": db.execute("SELECT count(*) FROM chat_messages WHERE chat_id='long'").fetchone()[0],
        }


def verify(kb: KnowledgeService, size: Size) -> None:
    from skaz.knowledge.sources import clips

    counts = inventory(kb)
    if counts != vars(size):
        raise ValueError(f"Incorrect corpus counts: {counts}")
    with kb.db.read() as db:
        mid = db.execute("SELECT id FROM materials WHERE kind IN ('recording','audio') AND title=?",
                         (LECTURE,)).fetchone()
        query = "SELECT max(end_ms) FROM fragments WHERE material_id=?"
        end = db.execute(query, mid).fetchone()[0] if mid else 0
    expected = 119 if size.fragments >= Size.fragments else MOMENTS
    if not mid or not end or end < 7_194_000 or len(clips.clips(kb, mid[0]).clips) != expected:
        raise ValueError("The two-hour transcript with its moments is missing.")


def add_chats(kb: KnowledgeService, count: int, length: int) -> None:
    repo = ChatRepository(kb.db)
    existing = {chat.id for chat in repo.list_all()}
    for n in range(count - len(existing)):
        thread = "long" if n == 0 and not existing else new_id("chat")
        title = "Long conversation" if thread == "long" else f"{TOPICS[n % len(TOPICS)]} discussion {n:03}"
        now = utc_now()
        repo.create(Chat(thread, title, False, False, "codex", None, None, None, (), False, "", now, now))
        if thread != "long":
            repo.add_messages([
                Message(new_id("msg"), thread, 1, "user", "done", now, (TextPart(f"Discuss {title}."),)),
                Message(new_id("msg"), thread, 2, "assistant", "done", now,
                        (TextPart(f"Notes for {title}."),)),
            ], {"updated_at": now})
    now = utc_now()
    messages = []
    for i in range(length):
        topic = TOPICS[(i // 2) % len(TOPICS)]
        text = f"Summarize {topic}, set {i // 2}." if not i % 2 else (
            f"## {topic}\n\nThe field notes in set {i // 2} describe a repeated observation. "
            "Compare the first three measurements with the last three.\n\n"
            "- Keep the temperature constant.\n- Record the time and position.\n- Repeat on another day."
        )
        messages.append(Message(new_id("msg"), "long", i+1, "assistant" if i % 2 else "user",
                                "done", now, (TextPart(text),)))
    repo.add_messages(messages, {"updated_at": now})


def lecture(kb: KnowledgeService, folder_id: str) -> None:
    """Short integration-test profile only. No PCM fixture in unit tests."""
    from skaz.knowledge.sources import clips
    from skaz.knowledge.sources.service import SourceService

    chapter_ms = 7_200_000 // MOMENTS
    chapters = [{"title": f"Part {i + 1}", "start_ms": i * chapter_ms} for i in range(MOMENTS)]
    lines = [FragmentInput(f"Field lecture section {i+1}, {TOPICS[i % len(TOPICS)]} observation.",
                           start_ms=i * 10_000, end_ms=(i + 1) * 10_000, speaker="Lecturer")
             for i in range(LECTURE_LINES)]
    entry = kb.create_material(folder_id, LECTURE, "recording", lines,
                               origin=Origin.model_validate({"type": "recording", "chapters": chapters}))
    service = SourceService(kb)
    for i in range(MOMENTS):
        start = i * chapter_ms
        target = clips.KbClipMoment(kind="moment", start_ms=start, end_ms=start + 30_000)
        payload = clips.KbClipCreate(title=f"Part {i+1}", target=target)
        clips.save(service, clips.prepare(service, entry.manifest.id, payload), None)


def seed(kb: KnowledgeService, size: Size, *, shared_profile: bool = False) -> None:
    initial = inventory(kb)
    with kb.db.read() as db:
        sources = [tuple(row) for row in db.execute("SELECT title,kind FROM materials")]
        threads = {chat.id for chat in ChatRepository(kb.db).list_all()}
        pages = db.execute("SELECT count(*) FROM pages").fetchone()[0]
    empty = not sources and not threads
    # The chat harness can add purpose-specific conversations independently.
    # Recognize its stable anchors and fill only the remaining slots.
    chat_smoke = (sources == [("Seminar notes", "text")]
                  and {"long", "notes", "legacy"} <= threads and len(threads) <= size.chats)
    if pages or initial["messages"] or not (empty or chat_smoke):
        raise ValueError("Expected a fresh library, optionally prepared by chat_seed.py.")
    add_chats(kb, size.chats, size.messages)
    if shared_profile:
        # 0.3.2 has no clips or list pagination. Both sides use exactly 40
        # materials per folder and the same all-text corpus for shared routes.
        folders = [kb.create_folder(f"Observations {i:02}") for i in range(size.materials // 40)]
    else:
        folders = [kb.create_folder(f"{topic} observations") for topic in TOPICS]
    if not shared_profile and size.fragments >= Size.fragments:
        if __package__:
            from .reader_seed import seed_recording
        else:
            from reader_seed import seed_recording

        inputs = Path(tempfile.mkdtemp(prefix="reader-inputs-", dir=kb.require().root.parent))
        seed_recording(kb, kb.create_folder("Reader measurements").id, inputs)
    elif not shared_profile:
        lecture(kb, folders[1].id)
    current = inventory(kb)
    total = size.materials - current["materials"]
    base, extra = divmod(size.fragments - current["fragments"], total)
    if base < 1:
        raise ValueError("Not enough fragments for this corpus.")
    links: list[tuple[str, str, str]] = []
    for n in range(total):
        topic = TOPICS[n % len(TOPICS)]
        folder = folders[n % len(folders)]
        title = f"{topic} notebook {n:04}"
        rows = [FragmentInput(f"{topic} observation {n:04} {i:04}. Trial {n*base+i} recorded a "
                              f"change of {i % 59} units near sample {n % 41}.")
                for i in range(base + (n < extra))]
        files = kb.create_material(folder.id, title, "text", rows, origin=Origin(type="paste"))
        links.append((files.manifest.id, folder.id, rows[0].text))
    # Write exclusive files using the app's Markdown renderer. Avoid quadratic
    # per-page name collision scans. The normal startup scanner indexes all of them.
    directory = kb.require().page_directory("concept")
    if directory.is_symlink() or not directory.resolve().is_relative_to(kb.require().root.resolve()):
        raise ValueError("Expected a local wiki directory in the temporary library.")
    directory.mkdir(parents=True, exist_ok=True)
    for n in range(size.pages):
        mid, folder_id, quote = links[n % len(links)]
        title = f"{quote.split()[0]} concept {n:05}"
        meta = PageMeta(new_id("pg"), "concept", title=title, language="en",
                        sources=(mid,), folders=(folder_id,))
        block = Block.create(new_id("c"), "from_source", quote, cites=(Cite(mid, 1, quote),))
        with (directory / f"{title}.md").open("x", encoding="utf-8") as file:
            file.write(render_page(PageDocument(meta, spaced([block]))))


def prepare(data: Path, root: Path, size: Size) -> dict[str, int]:
    data, root = temporary_dirs(data, root)
    service = KnowledgeService(data, documents_dir=root.parent, documents_sandbox=root.parent)
    try:
        connected(service, root)
        seed(service, size)
    finally:
        service.close()
    reopened = KnowledgeService(data, documents_dir=root.parent, documents_sandbox=root.parent)
    try:
        connected(reopened, root)
        verify(reopened, size)
        return inventory(reopened)
    finally:
        reopened.close()


if __name__ == "__main__":
    args = options()
    print(json.dumps(prepare(args.data, args.root, Size.profile(args.stress))))
