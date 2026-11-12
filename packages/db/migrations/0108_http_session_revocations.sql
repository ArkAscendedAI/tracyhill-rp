-- Session ids that were signed out or revoked. The session store refuses to write any of these back, so a request
-- that was still in flight when its session was destroyed cannot restore it. Rows are pruned once expired_at passes.
CREATE TABLE IF NOT EXISTS http_session_revocations (
  sid TEXT PRIMARY KEY NOT NULL,
  expired_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_http_session_revocations_expired ON http_session_revocations(expired_at);
