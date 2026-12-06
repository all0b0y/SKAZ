"""Outcomes survive a failed/trimmed program and app restart. Store no source values or secrets."""
NAME = 'chat_programs'
VERSION = 1
SQL = '''
CREATE TABLE IF NOT EXISTS chat_program_steps (
    chat_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    program_id TEXT NOT NULL,
    step INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    operation TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','completed','denied','cancelled','unknown','error')),
    PRIMARY KEY (chat_id,program_id,step)
) WITHOUT ROWID;
'''
