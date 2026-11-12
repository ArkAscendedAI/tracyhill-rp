-- 2026-11-09 model refresh: retarget the two ids the catalog removed to their GMI successors.
--   mimo-v2.5-pro-gmicloud -> mimo-v2.6-pro-gmicloud    (GMI no longer lists MiMo V2.5 and answers it with 503s;
--   mimo-v2.5-gmicloud     -> mimo-v2.6-flash-gmicloud   Xiaomi retired V2.5 on its own API on 2026-10-21)
-- Historical messages keep their original model_id on purpose, and so do completed and canceled
-- pipeline runs, which are records of what ran (0090/0096 pattern); a run that
-- can still run (queued, running, failed) is retargeted. Every statement is idempotent (`WHERE … IN (…)`). Key lists:
-- the sessions' Engine model dials (packages/contracts context.ts, minus embeddingModel), every model key the
-- run-details writers store (pipelineQueueService + pipelineService recapModel), as in 0096, and the account's default
-- model (users.default_model_id, 0097).

UPDATE sessions SET model_id = CASE model_id WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' ELSE model_id END
WHERE model_id IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pending_assistant_messages SET model_id = CASE model_id WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' ELSE model_id END
WHERE model_id IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE wizard_runs SET model_id = CASE model_id WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' ELSE model_id END
WHERE model_id IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE users SET default_model_id = CASE default_model_id WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' ELSE default_model_id END
WHERE default_model_id IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.antagonistModel', CASE json_extract(context_overrides_json, '$.antagonistModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.antagonistModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.auditModel', CASE json_extract(context_overrides_json, '$.auditModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.auditModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.dramatistModel', CASE json_extract(context_overrides_json, '$.dramatistModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.dramatistModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.driveModel', CASE json_extract(context_overrides_json, '$.driveModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.driveModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.hydeModel', CASE json_extract(context_overrides_json, '$.hydeModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.hydeModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.repetitionModel', CASE json_extract(context_overrides_json, '$.repetitionModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.repetitionModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.researcherModel', CASE json_extract(context_overrides_json, '$.researcherModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.researcherModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.rollingModel', CASE json_extract(context_overrides_json, '$.rollingModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.rollingModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.sceneValidatorModel', CASE json_extract(context_overrides_json, '$.sceneValidatorModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.sceneValidatorModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.syspromptAuditModel', CASE json_extract(context_overrides_json, '$.syspromptAuditModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.syspromptAuditModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.worldStateModel', CASE json_extract(context_overrides_json, '$.worldStateModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.worldStateModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.worldTickModel', CASE json_extract(context_overrides_json, '$.worldTickModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.worldTickModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.rollingModel', CASE json_extract(details_json, '$.rollingModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.rollingModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.consolidationModel', CASE json_extract(details_json, '$.consolidationModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.consolidationModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.archivalModel', CASE json_extract(details_json, '$.archivalModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.archivalModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.trackerModel', CASE json_extract(details_json, '$.trackerModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.trackerModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.repetitionModel', CASE json_extract(details_json, '$.repetitionModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.repetitionModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.auditModel', CASE json_extract(details_json, '$.auditModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.auditModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.syspromptAuditModel', CASE json_extract(details_json, '$.syspromptAuditModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.syspromptAuditModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.driveModel', CASE json_extract(details_json, '$.driveModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.driveModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.worldTickModel', CASE json_extract(details_json, '$.worldTickModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.worldTickModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.dramatistModel', CASE json_extract(details_json, '$.dramatistModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.dramatistModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.recapModel', CASE json_extract(details_json, '$.recapModel') WHEN 'mimo-v2.5-pro-gmicloud' THEN 'mimo-v2.6-pro-gmicloud' WHEN 'mimo-v2.5-gmicloud' THEN 'mimo-v2.6-flash-gmicloud' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.recapModel') IN ('mimo-v2.5-pro-gmicloud','mimo-v2.5-gmicloud');
