"""Paper page references and the user's decision to keep the current wording."""

NAME = "paper_wiki"
VERSION = 1

SQL = """
CREATE TABLE IF NOT EXISTS paper_dismissed_fixes (
    message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
    fix_id TEXT NOT NULL,
    PRIMARY KEY (message_id, fix_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS paper_wiki_fixes ON chat_messages(id)
    WHERE role='assistant' AND state<>'streaming' AND instr(parts, '"wiki_fix"');
CREATE INDEX IF NOT EXISTS paper_saved_pages ON chat_messages(saved_page_id)
    WHERE saved_page_id IS NOT NULL;
"""
