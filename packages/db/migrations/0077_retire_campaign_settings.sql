-- Campaign-scoped SETTINGS are retired. The Engine (context) panel is the single
-- source of truth for every dial, and every dial is per-session.
--
-- The campaign editor's Context tab is gone, but two settings stayed behind on
-- the campaign side, and nothing surfaced the inconsistency:
--   * `playerCharacterKeys` was readable ONLY from campaign contextDefaults
--     (driveUpdateWorker) with its only UI in the campaign editor — structurally
--     invisible to the Engine panel. Consequence: it stayed at its `[]` default,
--     the PC-exclusion guard never fired once, and the player's own protagonist
--     accumulated a worker-maintained drive sheet that was injected as an agenda
--     to service every turn (a sycophancy vector aimed at the PC).
--   * `npcAgendaEnabled` existed at BOTH scopes and could hold different values
--     (campaign 0, session 1) — a split brain on one flag.
--
-- This migration makes the subsequent code change (dropping the campaign-defaults
-- merge from contextEngine.resolveSettings) behaviorally a NO-OP rather than a
-- silent settings reset: campaign settings are folded down into every session
-- FIRST, preserving the old precedence exactly.
--
-- Settings a campaign can hold at campaign scope (they would otherwise be
-- silently lost): embeddingModel, rollingModel, researcherModel,
-- retrievalBudgetTokens, mode, driveModel, worldTickModel, npcAgendaEnabled
-- and playerCharacterKeys.
--
-- `context_defaults_json` is deliberately NOT cleared here. The fold is the
-- preservation step, and leaving the original values in place means a
-- corrected re-fold is possible if this migration proves wrong.
-- Regrowth is prevented structurally instead — `contextDefaults` is removed from
-- the campaign contracts and `resolveSettings` no longer accepts a campaign
-- argument, so no code can read a setting from campaign scope without a
-- deliberate new addition. 0083 drops the column, once nothing reads it.

-- 1. Anti-repetition rules are STATE, not settings: the repetition-detection
--    worker WRITES them back every run. They were the only genuinely
--    campaign-scoped thing in the settings blob, which is exactly why the blob
--    kept looking load-bearing. Give them their own column.
ALTER TABLE campaigns ADD COLUMN anti_repetition_json TEXT;

UPDATE campaigns
SET anti_repetition_json = json_object(
      'antiRepetitionRules',
      json(COALESCE(json_extract(context_defaults_json, '$.antiRepetitionRules'), '[]')),
      'archivedAntiRepetitionRules',
      json(COALESCE(json_extract(context_defaults_json, '$.archivedAntiRepetitionRules'), '[]'))
    )
WHERE context_defaults_json IS NOT NULL
  AND json_valid(context_defaults_json)
  AND (
    json_extract(context_defaults_json, '$.antiRepetitionRules') IS NOT NULL
    OR json_extract(context_defaults_json, '$.archivedAntiRepetitionRules') IS NOT NULL
  );

-- 2. Fold campaign settings down into every live session of that campaign.
--    json_patch(base, overlay) merges overlay over base with overlay winning —
--    identical precedence to the retired
--    `{...buildDefaults(), ...campaignDefaults, ...sessionOverrides}`. A session
--    that already set a key keeps its own value; a session that never set it
--    inherits what the campaign was supplying, so nothing changes behaviorally.
--    The two state keys are stripped from the base so they don't leak into
--    session settings.
UPDATE sessions
SET context_overrides_json = json_patch(
      (
        SELECT json_remove(
                 COALESCE(NULLIF(c.context_defaults_json, ''), '{}'),
                 '$.antiRepetitionRules',
                 '$.archivedAntiRepetitionRules'
               )
        FROM campaigns c
        WHERE c.id = sessions.campaign_id
      ),
      COALESCE(NULLIF(context_overrides_json, ''), '{}')
    )
WHERE campaign_id IS NOT NULL
  AND deleted_at IS NULL
  AND EXISTS (
    SELECT 1 FROM campaigns c
    WHERE c.id = sessions.campaign_id
      AND c.context_defaults_json IS NOT NULL
      AND json_valid(c.context_defaults_json)
      AND c.context_defaults_json <> '{}'
  );

-- Note on campaigns with zero live sessions: their campaign settings have no
-- fold target and are dropped. This is a no-op in practice — a campaign with no
-- session already resolved to code defaults on its next new session (new
-- sessions clone the most-recent session's dials, and there is none), so no
-- behavior changes.
