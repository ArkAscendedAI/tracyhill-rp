import { CAMPAIGN_SYSTEM_PROMPT_MAX, campaignSchema, type CampaignsListResponse, type UpdateCampaignRequest } from "@tracyhill-rp/contracts";
import { z } from "zod";

import { overLimitMessage } from "../../shared/text/lengthCap";

/** The campaign editor's fields at Save time. */
export type CampaignEditorFields = {
  name: string;
  version: number;
  initialVersion: number;
  systemPrompt: string;
};

/** The prompt the editor was seeded with, and its `systemPromptHash` (null from a server that sends none). */
export type CampaignPromptSeed = { prompt: string; hash: string | null };

export type CampaignSavePlan =
  | { kind: "send"; payload: UpdateCampaignRequest }
  | { kind: "refuse"; message: string };

/** The sentence for a prompt over the contract's limit, or null; measured as the server does (trimmed). */
export function campaignPromptTooLong(systemPrompt: string): string | null {
  const length = systemPrompt.trim().length;
  return length > CAMPAIGN_SYSTEM_PROMPT_MAX
    ? `${overLimitMessage("The system prompt", length, CAMPAIGN_SYSTEM_PROMPT_MAX)} Shorten it to save it.`
    : null;
}

/**
 * What Save does for the campaign editor.
 *
 * With the seed the editor was filled from, the prompt is sent only when the person changed it, together with the
 * seed's hash as `expectedSystemPromptHash`: a rename or a Version edit never carries the prompt back, and a prompt
 * changed elsewhere since (a perspective switch, the prompt updater, another tab) is refused by the server (409)
 * instead of being overwritten. Without a seed the prompt is always sent, as before.
 *
 * An emptied system prompt over a stored one is refused with a message and nothing is sent: the server reads a blank
 * prompt as "no change" (campaignService.update, so a client that never loaded the prompt cannot wipe it) and has no
 * way to clear one, so sending it kept the old prompt while the Save looked like it had emptied it. A campaign that
 * has no prompt saves with the prompt left blank, as before. A prompt over the contract's limit is refused here too.
 */
export function planCampaignSave(fields: CampaignEditorFields, storedSystemPrompt: string, seed?: CampaignPromptSeed): CampaignSavePlan {
  const sendPrompt = !seed || fields.systemPrompt !== seed.prompt;
  if (sendPrompt && !fields.systemPrompt.trim() && storedSystemPrompt.trim()) {
    return { kind: "refuse", message: "A campaign's system prompt cannot be saved empty, so nothing was saved. Paste the prompt back or write a new one; History shows the saved prompt." };
  }
  const tooLong = sendPrompt ? campaignPromptTooLong(fields.systemPrompt) : null;
  if (tooLong) return { kind: "refuse", message: tooLong };
  return {
    kind: "send",
    payload: {
      name: fields.name.trim(),
      ...(fields.version !== fields.initialVersion ? { version: fields.version } : {}),
      ...(sendPrompt ? { systemPrompt: fields.systemPrompt } : {}),
      ...(sendPrompt && seed?.hash ? { expectedSystemPromptHash: seed.hash } : {}),
    },
  };
}

/** The seed for a campaign as stored: its prompt and hash. */
export function promptSeedOf(campaign: { systemPrompt: string; systemPromptHash?: string }): CampaignPromptSeed {
  return { prompt: campaign.systemPrompt, hash: campaign.systemPromptHash ?? null };
}

/**
 * What the editor does when the stored campaign's prompt is no longer the one it was seeded with: "reseed" takes the
 * stored prompt quietly while the draft is still the seeded text; "changed" keeps the person's edited draft and
 * shows the stored prompt beside it; "none" when the prompt did not move.
 */
export function promptReseedDecision(seed: CampaignPromptSeed, draft: string, live: { systemPrompt: string; systemPromptHash?: string }): "none" | "reseed" | "changed" {
  const moved = seed.hash && live.systemPromptHash ? seed.hash !== live.systemPromptHash : seed.prompt !== live.systemPrompt;
  if (!moved) return "none";
  return draft === seed.prompt ? "reseed" : "changed";
}

const promptChangedBodySchema = z.object({ campaign: campaignSchema });

/**
 * The campaigns list with the row a refused save or restore (409) answered with: the server sends the campaign as it
 * is now in the refusal's body, so the editor can show the newer prompt without reading the list again. Null when the
 * error carries no such row (an older server), so the caller reads the list again instead. A cached row newer than the
 * answer's is kept.
 */
export function campaignsWithConflictRow(list: CampaignsListResponse | undefined, error: unknown): CampaignsListResponse | null {
  if (!list) return null;
  const parsed = promptChangedBodySchema.safeParse((error as { body?: unknown } | null)?.body);
  if (!parsed.success) return null;
  const current = parsed.data.campaign;
  const index = list.campaigns.findIndex((row) => row.id === current.id);
  if (index < 0) return null;
  if (list.campaigns[index]!.updatedAt > current.updatedAt) return list;
  const campaigns = list.campaigns.slice();
  campaigns[index] = current;
  return { ...list, campaigns };
}
