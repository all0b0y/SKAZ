"""Page history survives rebuilds of the pages index."""

NAME = "wiki_history"
VERSION = 1
SQL = """
CREATE TABLE IF NOT EXISTS wiki_history (
    page_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    at TEXT NOT NULL,
    author TEXT NOT NULL CHECK(author IN ('user','agent')),
    summary TEXT NOT NULL,
    added TEXT NOT NULL,
    removed TEXT NOT NULL,
    sha TEXT NOT NULL,
    snapshot BLOB NOT NULL,
    PRIMARY KEY(page_id,version)
) WITHOUT ROWID;
"""
