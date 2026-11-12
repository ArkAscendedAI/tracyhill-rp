-- The campaign wizard's document (2026-10-29): the campaign as a wizard session's interview has agreed it so far, one
-- row per wizard session, kept beside the conversation. The interview rewrites its sections after each reply, the
-- person edits any of them, Generate Campaign reads it, and the web lookups the interview asks for keep their results
-- in it. It goes with its session.
CREATE TABLE IF NOT EXISTS wizard_documents (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS wizard_documents_user_idx ON wizard_documents (user_id);
