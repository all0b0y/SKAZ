"""Owner-written follow-ups. A pending action is never replayed on startup."""
NAME = "chat_followups"
VERSION = 1
SQL = """
CREATE TABLE IF NOT EXISTS chat_followups (
    seq INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    answer_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    message_id TEXT NOT NULL UNIQUE,
    text TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('clarify','next')),
    state TEXT NOT NULL CHECK(state IN ('waiting','queued','sending','sent','held',
        'delivering','delivered','unknown','undelivered','removed')),
    UNIQUE(chat_id,id)
);
CREATE INDEX IF NOT EXISTS chat_followups_state ON chat_followups(chat_id,state,seq);
"""
