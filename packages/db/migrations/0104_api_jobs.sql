-- Jobs of the API (2026-10-25): work that takes longer than a request should wait (a scene's resolution, an embedding
-- rebuild) answers its start at once and runs on in the API process. A row holds the job's state, what it works on and
-- its result. A row left running by a stopped process is marked failed at the next boot, and a row is deleted a day
-- after its job ended. `idempotency_key` is the client's key for one action of the person: a second start with the
-- same key answers with this job.
CREATE TABLE IF NOT EXISTS api_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  target_json TEXT NOT NULL,
  idempotency_key TEXT,
  state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'canceled')),
  stage TEXT,
  progress_json TEXT,
  result_json TEXT,
  error TEXT,
  deadline_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS api_jobs_idempotency_idx ON api_jobs (user_id, kind, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS api_jobs_user_idx ON api_jobs (user_id, kind, created_at);
CREATE INDEX IF NOT EXISTS api_jobs_running_idx ON api_jobs (state) WHERE state = 'running';
CREATE INDEX IF NOT EXISTS api_jobs_ended_idx ON api_jobs (ended_at) WHERE ended_at IS NOT NULL;
