-- The worker's claim filters on status and orders by priority, then requested_at.
CREATE INDEX IF NOT EXISTS idx_pipeline_runs_status_priority ON pipeline_runs(status, priority, requested_at);
