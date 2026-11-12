import { z } from "zod";

import { CAMPAIGN_SYSTEM_PROMPT_MAX } from "./common";

/** A SHA-256 hex digest of a stored campaign prompt, as the server computes it. */
export const systemPromptHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const campaignSchema = z.object({
  id: z.string(),
  name: z.string(),
  folderId: z.string().nullable(),
  systemPrompt: z.string(),
  /** SHA-256 hex of `systemPrompt` as stored (additive): what a save of the prompt sends back as
   *  `expectedSystemPromptHash`. Older servers send none. */
  systemPromptHash: z.string().optional(),
  version: z.number().int().min(0),
  // Settings are per-session (0077). This is the PC identity RESOLVED from the
  // campaign's newest live session — read-only, for campaign-wide surfaces like
  // the Drives panel. There is no campaign settings tier to write.
  playerCharacterKeys: z.array(z.string()),
  // Likewise resolved from the newest session — campaign-wide surfaces (embedding
  // status/rebuild) must target the vector namespace retrieval actually uses.
  embeddingModel: z.string().nullable(),
  // Anti-repetition STATE (campaigns.anti_repetition_json since 0077), surfaced
  // read-only. The Android client has a rules viewer — web has none — and moving
  // this out of the settings blob silently emptied it. Exposed from its new home
  // rather than dropping a working client feature.
  antiRepetitionRules: z.array(z.unknown()).default([]),
  archivedAntiRepetitionRules: z.array(z.unknown()).default([]),
  lorebookEntryCount: z.number().int().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type Campaign = z.infer<typeof campaignSchema>;

export const campaignVersionSchema = z.object({
  // The archived row's id, null on the current row (additive, 2026-09-30): what the restore request's
  // `archiveId` names. Older servers send none; a client then restores by number.
  id: z.string().nullable().optional(),
  version: z.number().int().min(0),
  systemPrompt: z.string(),
  /** SHA-256 hex of this row's prompt (additive); on the current row, what a restore sends as
   *  `expectedSystemPromptHash`. */
  systemPromptHash: z.string().optional(),
  createdAt: z.string(),
  isCurrent: z.boolean(),
  label: z.string().nullable(),
});

export type CampaignVersion = z.infer<typeof campaignVersionSchema>;

export const campaignsListResponseSchema = z.object({
  campaigns: z.array(campaignSchema),
  /** Set by a version restore only: true when the restored version's player character section (Section A) differed
   *  from the live one, which was kept as it is (only approval and a perspective switch write Section A). */
  sectionAKept: z.boolean().optional(),
});

export type CampaignsListResponse = z.infer<typeof campaignsListResponseSchema>;

export const campaignVersionsResponseSchema = z.object({
  campaignId: z.string(),
  versions: z.array(campaignVersionSchema),
});

export type CampaignVersionsResponse = z.infer<typeof campaignVersionsResponseSchema>;

export const createCampaignRequestSchema = z.object({
  name: z.string().trim().min(1).max(160),
  folderId: z.string().trim().min(1).max(160).nullable().optional(),
  systemPrompt: z.string().trim().max(CAMPAIGN_SYSTEM_PROMPT_MAX).default(""),
  version: z.number().int().min(0).default(0),
});

export type CreateCampaignRequest = z.infer<typeof createCampaignRequestSchema>;

export const updateCampaignRequestSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  folderId: z.string().trim().min(1).max(160).nullable().optional(),
  systemPrompt: z.string().trim().max(CAMPAIGN_SYSTEM_PROMPT_MAX).optional(),
  /** The `systemPromptHash` of the prompt the editor loaded (optional). With it, a save whose `systemPrompt` changes
   *  the prompt is refused with 409 when the stored prompt is no longer that one; without it, the save writes as
   *  before. Ignored when the body carries no `systemPrompt`. */
  expectedSystemPromptHash: systemPromptHashSchema.optional(),
  version: z.number().int().min(0).optional(),
});

export type UpdateCampaignRequest = z.infer<typeof updateCampaignRequestSchema>;

/** GET /api/campaigns/:campaignId/perspective?sessionId=…: who the player plays in the session, and the campaign's
 *  characters they could play instead. */
export const campaignPerspectiveResponseSchema = z.object({
  campaignId: z.string(),
  sessionId: z.string(),
  /** The character Section A of the campaign prompt names; null when the prompt has no canonical Section A. */
  playerCharacterName: z.string().nullable(),
  /** The session's player character names. */
  names: z.array(z.string()),
  /** The campaign's characters: its enabled characters entries by name, with their keys; a Now entry is not listed apart
   *  from its character. */
  characters: z.array(z.object({ name: z.string(), keys: z.array(z.string()) })),
});

export type CampaignPerspectiveResponse = z.infer<typeof campaignPerspectiveResponseSchema>;

/** POST /api/campaigns/:campaignId/perspective: play the session as another character. The campaign prompt's Section A
 *  is stamped for them and the session's player character names become `names`, in one transaction; the new
 *  character's name is always among the names. Answers the campaign list. */
export const switchPerspectiveRequestSchema = z.object({
  sessionId: z.string().trim().min(1).max(200),
  playerCharacterName: z.string().trim().min(1).max(120),
  names: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
});

export type SwitchPerspectiveRequest = z.infer<typeof switchPerspectiveRequestSchema>;

/** Body of POST /api/campaigns/:campaignId/versions/:version/restore (additive, 2026-09-30).
 *  `archiveId` (an `id` from the versions list) restores that exact history row: a Version edit can rewind the
 *  counter, so two archived rows can share a number and the current row can carry an archive's number. Without
 *  it (older clients post no body) the number picks the newest unlabeled archive and the current number is a
 *  no-op, as before. Labeled rows (pre-restore snapshots) are not restore targets either way. */
export const restoreCampaignVersionRequestSchema = z.object({
  archiveId: z.string().trim().min(1).max(200).optional(),
  /** The current row's `systemPromptHash` from the versions list the reader chose in (optional): the restore is
   *  refused with 409 when the live prompt is no longer that one. */
  expectedSystemPromptHash: systemPromptHashSchema.optional(),
});

export type RestoreCampaignVersionRequest = z.infer<typeof restoreCampaignVersionRequestSchema>;
