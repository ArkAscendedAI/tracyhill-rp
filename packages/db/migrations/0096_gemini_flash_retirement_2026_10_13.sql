-- 2026-10-13 Gemini catalog: retarget the two ids the catalog removed to gemini-3.8-flash.
--   gemini-3.7-flash -> gemini-3.8-flash  (deprecated 2026-10-08; Google answers the id with gemini-3.8-flash)
--   gemini-3.5-flash -> gemini-3.8-flash  (deprecated 2026-10-08; Google answers the id with gemini-3.6-flash, which
--                                          the catalog does not carry; 3.8 Flash is its successor at the same price)
-- Historical messages keep their original model_id on
-- purpose (0060/0073/0080/0090 pattern), and so do completed and canceled pipeline runs, which are records of
-- what ran; a run that can still run (queued, running, failed) is retargeted. Every statement is idempotent
-- (`WHERE … IN (…)`). Key lists: the sessions' Engine model dials (packages/contracts context.ts, minus
-- embeddingModel) and every model key the run-details writers store (pipelineQueueService + pipelineService
-- recapModel), as in 0090.

UPDATE sessions SET model_id = CASE model_id WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' ELSE model_id END
WHERE model_id IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pending_assistant_messages SET model_id = CASE model_id WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' ELSE model_id END
WHERE model_id IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE wizard_runs SET model_id = CASE model_id WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' ELSE model_id END
WHERE model_id IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.antagonistModel', CASE json_extract(context_overrides_json, '$.antagonistModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.antagonistModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.auditModel', CASE json_extract(context_overrides_json, '$.auditModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.auditModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.dramatistModel', CASE json_extract(context_overrides_json, '$.dramatistModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.dramatistModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.driveModel', CASE json_extract(context_overrides_json, '$.driveModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.driveModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.hydeModel', CASE json_extract(context_overrides_json, '$.hydeModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.hydeModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.repetitionModel', CASE json_extract(context_overrides_json, '$.repetitionModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.repetitionModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.researcherModel', CASE json_extract(context_overrides_json, '$.researcherModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.researcherModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.rollingModel', CASE json_extract(context_overrides_json, '$.rollingModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.rollingModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.sceneValidatorModel', CASE json_extract(context_overrides_json, '$.sceneValidatorModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.sceneValidatorModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.syspromptAuditModel', CASE json_extract(context_overrides_json, '$.syspromptAuditModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.syspromptAuditModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.worldStateModel', CASE json_extract(context_overrides_json, '$.worldStateModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.worldStateModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE sessions SET context_overrides_json = json_set(context_overrides_json, '$.worldTickModel', CASE json_extract(context_overrides_json, '$.worldTickModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE context_overrides_json IS NOT NULL AND json_valid(context_overrides_json) AND json_extract(context_overrides_json, '$.worldTickModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.rollingModel', CASE json_extract(details_json, '$.rollingModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.rollingModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.consolidationModel', CASE json_extract(details_json, '$.consolidationModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.consolidationModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.archivalModel', CASE json_extract(details_json, '$.archivalModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.archivalModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.trackerModel', CASE json_extract(details_json, '$.trackerModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.trackerModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.repetitionModel', CASE json_extract(details_json, '$.repetitionModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.repetitionModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.auditModel', CASE json_extract(details_json, '$.auditModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.auditModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.syspromptAuditModel', CASE json_extract(details_json, '$.syspromptAuditModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.syspromptAuditModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.driveModel', CASE json_extract(details_json, '$.driveModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.driveModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.worldTickModel', CASE json_extract(details_json, '$.worldTickModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.worldTickModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.dramatistModel', CASE json_extract(details_json, '$.dramatistModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.dramatistModel') IN ('gemini-3.7-flash','gemini-3.5-flash');

UPDATE pipeline_runs SET details_json = json_set(details_json, '$.recapModel', CASE json_extract(details_json, '$.recapModel') WHEN 'gemini-3.7-flash' THEN 'gemini-3.8-flash' WHEN 'gemini-3.5-flash' THEN 'gemini-3.8-flash' END)
WHERE status NOT IN ('completed', 'canceled') AND details_json IS NOT NULL AND json_valid(details_json) AND json_extract(details_json, '$.recapModel') IN ('gemini-3.7-flash','gemini-3.5-flash');
