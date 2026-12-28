"""A durable fence spanning the encrypted vault and the chat database."""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import tempfile
from pathlib import Path
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field

from ..memory.store import forget_all
from ..store.database import KnowledgeDatabase


class Erasure(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    generation: str = Field(default_factory=lambda: uuid4().hex)
    operation: str
    revision: int
    enabled: bool
    personal: bool
    # SQLite rowids may be reused. Verify the original opaque identity as well.
    boundary: dict[int, str] | None = None

    def publish(self, path: Path) -> None:
        fd, name = tempfile.mkstemp(dir=path.parent, prefix=".me-erase-", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(self.model_dump_json().encode())
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, path)
        finally:
            Path(name).unlink(missing_ok=True)

    def clear(self, database: KnowledgeDatabase | None) -> None:
        if self.boundary is None:
            return
        if database is None:
            raise sqlite3.OperationalError("Chat database unavailable")
        with database.transaction() as conn:
            current = exchange_ids(conn)
            boundary = [i for i, key in self.boundary.items() if current.get(i) == key]
            forget_all(conn, boundary=boundary)
            for table in ("memory_nights", "memory_facts", "memory_episodes"):
                if conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone():
                    raise sqlite3.IntegrityError("Memory cleanup incomplete")
            seen = {row[0] for row in conn.execute("SELECT exchange_id FROM memory_read")}
            if not seen.issuperset(boundary):
                raise sqlite3.IntegrityError("Memory read boundary incomplete")


def exchange_ids(conn: sqlite3.Connection) -> dict[int, str]:
    return {
        row[0]: hashlib.sha256(json.dumps(tuple(row[1:])).encode()).hexdigest()
        for row in conn.execute("SELECT id, chat_id, request_id, asked_at FROM chat_exchanges")
    }
