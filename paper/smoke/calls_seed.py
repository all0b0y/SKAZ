"""Steps of the main agent, written where the service keeps them. Only for a disposable window test.

Usage: calls_seed.py <profile> <what> <chat_id> <when_ms>. No agent and no catalogue is asked.
"""

import sys
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

# The service has to be loaded before its parts.
import skaz.knowledge.api  # noqa: F401
from skaz.knowledge.explore.calls import CallStore
from skaz.knowledge.store.database import KNOWLEDGE_DB_NAME, KnowledgeDatabase

PAPER = {"work_id": "W9900990000", "title": "Observing Blue light", "url": None}
ANSWER = {
    "from_papers": [
        {"text": "Evening light moved sleep by 38 minutes.", "paper": PAPER, "quote": "", "checked": True},
        {"text": "Morning light was not measured.", "paper": PAPER, "quote": "", "checked": False},
    ],
    "conclusion": "For mornings this paper proves nothing.",
    "missing": "How long the effect lasts.",
    "read": [{"paper": PAPER, "full_text": False}],
}


def main(what: str, chat_id: str, when: datetime, db: KnowledgeDatabase) -> None:
    calls = CallStore(db)
    with db.read() as connection:
        blue, leaf = (
            connection.execute("SELECT id FROM explore_topics WHERE title = ?", (title,)).fetchone()["id"]
            for title in ("Blue light", "Leaf shape")
        )

    def add(kind, topic_id, after, state="done", **details):
        call = calls.add(
            chat_id=chat_id, request_id="r", kind=kind, topic_id=topic_id, state=state, **details
        )
        at = (when + timedelta(seconds=after)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        with db.write() as connection:
            connection.execute("UPDATE explore_calls SET created_at = ? WHERE id = ?", (at, call.id))

    if what == "steps":
        add("ask", blue, 1, text="What about evening light?", answer=ANSWER, in_a_row=1)
        add("ask", blue, 11, text="And in the morning?", answer=ANSWER, in_a_row=3)
        add("pin", leaf, 21, title="Leaf shape")
        add("search", None, 22, state="waiting", text="melatonin in the evening")
        with db.read() as connection:
            found = connection.execute("SELECT id FROM explore_runs WHERE topic_id = ?", (leaf,)).fetchone()
        add("search", leaf, 23, text="Leaf shape", run_id=found["id"], new_topic=True)
        add("open", blue, 31, text="We stopped at evening light.", go=False, others=[leaf])
    elif what == "own":
        with db.read() as connection:
            found = connection.execute(
                "SELECT id FROM explore_runs WHERE topic_id = ? ORDER BY rowid DESC", (blue,)
            ).fetchone()
        add("search", blue, 1, text="light in the evening", run_id=found["id"], new_topic=False)
        add("search", blue, 2, state="waiting", act="next")
        add("search", blue, 3, act="correct", text="skip surveys", run_id=found["id"], note_id="n")
    elif what == "asking":
        add("ask", blue, 1, state="running", text="What about evening light?")
    elif what == "answered":
        calls.change(calls.of_chat(chat_id)[-1].id, "done", answer=ANSWER, in_a_row=1)
    elif what == "go":
        add("open", blue, 0, text="Begin with evening light.", go=True, others=[])


if __name__ == "__main__":
    profile, what, chat_id, when_ms = sys.argv[1:]
    base = Path(profile).resolve()
    if base.parent != Path(tempfile.gettempdir()).resolve() or not base.name.startswith("skaz-paper-"):
        raise ValueError("Only isolated Paper smoke profiles can be seeded.")
    database = KnowledgeDatabase(base / "data" / KNOWLEDGE_DB_NAME)
    try:
        main(what, chat_id, datetime.fromtimestamp(int(when_ms) / 1000, UTC), database)
    finally:
        database.close()
