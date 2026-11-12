-- 0083: dead-column sweep (0068 pattern).
-- No item below has a reader or a writer left in the api, the worker or a client.
--
--   pipeline_run_artifacts        no writer left; its read plumbing is gone.
--   campaigns.context_defaults_json  retired IN PLACE by 0077, re-folded by 0081;
--                                 zero readers (the embedding-model
--                                 readers resolve off the newest session).
--   campaigns.creative_model_id   no reader/writer.
--   user_preferences.font_size / status_bar_open / ctrl_bar_open
--                                 defaults only; never in the workspace contract.
--   lorebook_entries.merged_into_id  write-only consolidation provenance;
--                                 the same information is kept in the entry's
--                                 comment ("merged_into:<id>:at:<ts>"), which is
--                                 what curators actually see.
--
-- NOT dropped (both alive): pipeline_runs.approved_at (three workers write it
-- as their "applied" marker; cancel reads it) and sessions.system_prompt (a
-- standalone session from an older version can carry one, and chatService
-- falls back to it).

DROP TABLE IF EXISTS pipeline_run_artifacts;

ALTER TABLE campaigns DROP COLUMN context_defaults_json;
ALTER TABLE campaigns DROP COLUMN creative_model_id;

ALTER TABLE user_preferences DROP COLUMN font_size;
ALTER TABLE user_preferences DROP COLUMN status_bar_open;
ALTER TABLE user_preferences DROP COLUMN ctrl_bar_open;

ALTER TABLE lorebook_entries DROP COLUMN merged_into_id;
