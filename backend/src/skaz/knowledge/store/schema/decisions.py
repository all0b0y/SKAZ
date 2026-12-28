"""Decision events: how many questions the decision layer answered and how many went to the writing model.

No question, state or answer text is stored — only the decider, the
primitive, the outcome and SKAZ's own plain-English reason.
"""
from __future__ import annotations

NAME = "decisions"
VERSION = 2

SQL = """
CREATE TABLE IF NOT EXISTS decision_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    at         TEXT NOT NULL,
    decider    TEXT NOT NULL,
    primitive  TEXT NOT NULL CHECK (primitive IN ('choice', 'noul', 'score')),
    outcome    TEXT NOT NULL CHECK (outcome IN ('decided', 'undecided')),
    reason     TEXT,
    elapsed_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS decision_events_by_time ON decision_events(at);
"""

#: v2: a third decider (a model of a subscription). SQLite can't change a CHECK, so the table is copied.
#: One transaction: a start cut short leaves the old table or the new one, never half of the copy.
UPGRADES = {2: """
BEGIN;
ALTER TABLE decision_events RENAME TO decision_events_v1;
DROP INDEX IF EXISTS decision_events_by_time;
""" + SQL + """
INSERT INTO decision_events(id, at, decider, primitive, outcome, reason, elapsed_ms)
    SELECT id, at, decider, primitive, outcome, reason, elapsed_ms FROM decision_events_v1;
DROP TABLE decision_events_v1;
COMMIT;
"""}
