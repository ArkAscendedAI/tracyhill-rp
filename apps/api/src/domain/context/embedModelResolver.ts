import { DEFAULT_EMBEDDING_MODEL } from "@tracyhill-rp/model-catalog";

/**
 * The ONE campaign-scoped embedding-model resolver.
 *
 * The embedding model is a per-SESSION Engine dial; a campaign holds no settings
 * of its own. A campaign-scoped caller (a manual lorebook create, update, revert
 * or import, the coverage monitor) must still embed with the model the campaign's
 * sessions search with: an entry embedded under another model is invisible to
 * the session's semantic pool.
 *
 * Authority = the campaign's NEWEST non-deleted session's
 * `contextOverrides.embeddingModel` — the same "most recently touched session"
 * rule workspaceService uses to find the campaign's session — falling back
 * to DEFAULT_EMBEDDING_MODEL (which is also what contextEngine.resolveSettings
 * yields for a session with no override).
 */
export interface EmbedModelSessionSource {
  findNewestForCampaign(userId: string, campaignId: string): { contextOverridesJson: string | null; updatedAt?: string | null } | undefined;
}

export function resolveCampaignEmbedModel(
  sessions: EmbedModelSessionSource | null | undefined,
  userId: string,
  campaignId: string,
): string {
  if (!sessions) return DEFAULT_EMBEDDING_MODEL;
  try {
    const session = sessions.findNewestForCampaign(userId, campaignId);
    return embedModelFromOverrides(session?.contextOverridesJson);
  } catch {
    return DEFAULT_EMBEDDING_MODEL;
  }
}

export function embedModelFromOverrides(contextOverridesJson: string | null | undefined): string {
  if (!contextOverridesJson) return DEFAULT_EMBEDDING_MODEL;
  try {
    const overrides = JSON.parse(contextOverridesJson) as { embeddingModel?: unknown } | null;
    const model = overrides?.embeddingModel;
    return typeof model === "string" && model ? model : DEFAULT_EMBEDDING_MODEL;
  } catch {
    return DEFAULT_EMBEDDING_MODEL;
  }
}
