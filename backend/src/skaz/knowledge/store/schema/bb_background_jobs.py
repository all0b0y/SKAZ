"""Durable background agent calls. Rows belong to this knowledge library."""

NAME = "bb_background_jobs"
VERSION = 1
SQL = """
CREATE TABLE IF NOT EXISTS bb_background_jobs (
    id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL UNIQUE,
    request TEXT,
    library_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('queued', 'reserving', 'bound', 'dispatching')),
    deadline_ms INTEGER NOT NULL,
    lease TEXT,
    lease_expires_ms INTEGER NOT NULL DEFAULT 0,
    project_id TEXT,
    thread_id TEXT UNIQUE,
    message_id TEXT,
    cursor INTEGER NOT NULL DEFAULT 0,
    output_chars INTEGER NOT NULL DEFAULT 0,
    result TEXT,
    stop_reason TEXT CHECK (stop_reason IN ('cancelled', 'timeout', 'unsafe')),
    cleanup_done INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS bb_background_outstanding
    ON bb_background_jobs(library_id, lease_expires_ms, deadline_ms)
    WHERE result IS NULL OR (stop_reason IS NOT NULL AND cleanup_done = 0);
CREATE TABLE IF NOT EXISTS bb_background_chunks (
    job_id TEXT NOT NULL REFERENCES bb_background_jobs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY(job_id, seq)
);
"""
