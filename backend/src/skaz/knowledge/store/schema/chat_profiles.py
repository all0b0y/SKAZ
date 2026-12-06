"""An owner's explicit consent to one installed profile, never a global agent preference."""
NAME = 'chat_profiles'
VERSION = 1
SQL = """
CREATE TABLE IF NOT EXISTS chat_personal_profiles (
    chat_id TEXT PRIMARY KEY REFERENCES chat_threads(id) ON DELETE CASCADE,
    engine TEXT NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS chat_profile_owner_only BEFORE INSERT ON chat_personal_profiles
WHEN NOT EXISTS (SELECT 1 FROM chat_threads WHERE id=NEW.chat_id AND engine=NEW.engine)
  OR EXISTS (SELECT 1 FROM mcp_client_chats WHERE chat_id=NEW.chat_id)
BEGIN SELECT RAISE(ABORT, 'Not the selected personal chat and agent'); END;
CREATE TRIGGER IF NOT EXISTS chat_profile_no_client BEFORE INSERT ON mcp_client_chats
WHEN EXISTS (SELECT 1 FROM chat_personal_profiles WHERE chat_id=NEW.chat_id)
BEGIN SELECT RAISE(ABORT, 'Cannot adopt a personal profile'); END;
CREATE TRIGGER IF NOT EXISTS chat_profile_engine_changed AFTER UPDATE OF engine ON chat_threads
WHEN NEW.engine <> OLD.engine
BEGIN DELETE FROM chat_personal_profiles WHERE chat_id=NEW.id; END;
"""
