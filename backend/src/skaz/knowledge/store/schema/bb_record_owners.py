"""Remember the dispatch owning each new product interaction, even after the next dispatch."""
NAME = "bb_record_owners"
VERSION = 1
SQL = """
CREATE TABLE IF NOT EXISTS bb_record_owners (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES bb_chat_bindings(chat_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bb_record_chat ON bb_record_owners(chat_id);
"""

# Read the active receipt in the insert transaction, before the next message can replace it.
