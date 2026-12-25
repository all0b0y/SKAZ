"""A dossier with repeats that a night has tidied, for the window scenarios. The night itself is SKAZ's own code; only the
model's answer is written here. Usage: night_seed.py USER_DATA"""
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path

from skaz.knowledge.api.schemas_topics import KbTopicPaperRef
from skaz.knowledge.explore.night_store import NightStore
from skaz.knowledge.explore.nights import Tidying
from skaz.knowledge.explore.topic_store import TopicStore
from skaz.knowledge.store.database import KNOWLEDGE_DB_NAME, KnowledgeDatabase

LINES = (
    ("unclear", "Do warm lamps in the evening change sleep?"),
    ("known", "Bright screens in the last hour before bed moved sleep by about ten minutes."),
    ("known", "Bright screens in the last hour move sleep."),
    ("known", "Warm lamps in the evening did not change sleep in two small trials."),
)


def main(db: KnowledgeDatabase) -> None:
    store, nights, now = TopicStore(db), NightStore(db), datetime.now(UTC)
    topic = next(topic.id for topic in store.topics() if topic.title == "Blue light")
    for number, (kind, text) in enumerate(LINES):
        store.add_note(topic, kind=kind, text=text, author="specialist",
                       papers=[KbTopicPaperRef(work_id=f"W990099000{number}", title=f"Lamp study {number}")])
    night = nights.due(now)
    assert night is not None
    nights.write(night, Tidying.model_validate({
        "same": [{"keep": "K1", "twin": "K2"}], "answered": [{"question": "U1", "answer": "K3"}]}), now)


if __name__ == "__main__":
    base = Path(sys.argv[1]).resolve()
    if base.parent != Path(tempfile.gettempdir()).resolve() or not base.name.startswith("skaz-paper-"):
        raise ValueError("Only isolated Paper smoke profiles can be seeded.")
    database = KnowledgeDatabase(base / "data" / KNOWLEDGE_DB_NAME)
    try:
        main(database)
    finally:
        database.close()
