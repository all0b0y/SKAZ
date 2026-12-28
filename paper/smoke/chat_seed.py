"""Seed only a fresh local smoke library before Electron starts."""

import sys
import tempfile
from io import BytesIO
from pathlib import Path

from PIL import Image

from skaz.knowledge.chats.model import Chat, FilePart, Message, TextPart
from skaz.knowledge.chats.store import ChatRepository
from skaz.knowledge.ids import utc_now
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.permissions.search_rules import ChatRules
from skaz.knowledge.service import KnowledgeService


def seed(data: Path, root: Path, *, result_files: bool = False) -> None:
    temporary = Path(tempfile.gettempdir()).resolve()
    if not all(path != temporary and path.is_relative_to(temporary) for path in (data, root)):
        raise ValueError("A disposable smoke-test profile is required.")
    service = KnowledgeService(data, documents_dir=root.parent, documents_sandbox=root.parent)
    try:
        service.start()
        repo = ChatRepository(service.db)
        if service.require().root.resolve() != root or service.materials() or repo.count():
            raise ValueError("Expected an empty, isolated library.")
        folder = service.create_folder("Seminar")
        service.create_material(
            folder.id, "Seminar notes", "text", [FragmentInput("Reference passage for the reading seminar.")]
        )
        now = utc_now()
        # Focus, permissions and context remain on the real local API.
        for key, title in (
            ("notes", "Reading notes"),
            ("long", "Long conversation"),
            ("decision", "Decision"),
            ("math", "Fifty formulas"),
            ("permissions", "Permissions"),
            ("tables", "Comparison tables"),
            ("plan", "Planning"),
            ("new-question", "New question"),
            ("legacy", "Earlier discussion"),
        ):
            rules = ChatRules(web_mode="allow") if key == "notes" else None
            repo.create(
                Chat(key, title, False, False, "codex", None, None, None, (), False, "", now, now),
                search_rules=rules,
            )
        csv = b'key,value\n"Value, one",42\n'
        files = [(FilePart("table", "observations.csv", "text/csv", len(csv)), csv)]
        if result_files:
            output = BytesIO()
            Image.new("RGB", (16, 12), "#0e8293").save(output, "PNG")
            png = output.getvalue()
            files.append((FilePart("picture", "observations.png", "image/png", len(png)), png))
        repo.add_messages(
            [
                Message("old-q", "legacy", 1, "user", "done", now, (TextPart("Show the observations"),)),
                Message(
                    "old-a",
                    "legacy",
                    2,
                    "assistant",
                    "done",
                    now,
                    (TextPart("Saved observations"), *(part for part, _ in files)),
                    work_duration_ms=0,
                ),
            ],
            {"updated_at": now},
        )
        with service.db.write() as db:
            db.executemany(
                "INSERT INTO chat_result_files(id, message_id, name, mime_type, content) "
                "VALUES (?, ?, ?, ?, ?)",
                [(part.id, "old-a", part.name, part.mime_type, content) for part, content in files],
            )
    finally:
        service.close()


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[3:] not in ([], ["--result-files"]):
        raise SystemExit("Expected DATA ROOT [--result-files]")
    seed(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), result_files=bool(sys.argv[3:]))
