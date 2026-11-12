import { createHash } from "node:crypto";

import {
  WIZARD_PLAYER_CHARACTER_FALLBACK,
  characterBaseName,
  findNonCanonicalStrippedLines,
  isNowEntry,
  keepSectionA,
  sectionABlock,
  sectionAPlayerCharacterName,
  stampCanonicalPcProtectionBlock,
  type CampaignPerspectiveResponse,
  type CampaignsListResponse,
  type CampaignVersionsResponse,
  type CreateCampaignRequest,
  type SwitchPerspectiveRequest,
  type UpdateCampaignRequest,
} from "@tracyhill-rp/contracts";

import { createId } from "../../lib/ids";
import { HttpError } from "../../lib/httpError";
import { UserRepository } from "../users/userRepository";
import { FolderRepository } from "../workspace/folderRepository";
import { LorebookRepository } from "../context/lorebookRepository";
import { CampaignRepository } from "./campaignRepository";
import { CampaignVersionRepository } from "./campaignVersionRepository";
import { SessionRepository } from "../workspace/sessionRepository";

/** SHA-256 hex of a stored campaign prompt: what a client sends back to say which prompt it loaded. */
export function systemPromptHash(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

export const CAMPAIGN_PROMPT_CHANGED = "The campaign prompt changed since you opened it.";

/** A save or restore onto a prompt other than the one the client loaded. */
export class CampaignPromptChangedError extends HttpError {
  constructor(readonly campaignId: string) {
    super(409, CAMPAIGN_PROMPT_CHANGED);
    this.name = "CampaignPromptChangedError";
  }
}

export class CampaignService {
  constructor(
    private readonly users: UserRepository,
    private readonly campaigns: CampaignRepository,
    private readonly versions: CampaignVersionRepository,
    private readonly folders: FolderRepository,
    private readonly lorebook?: LorebookRepository,
    private readonly sessions?: SessionRepository,
  ) {}

  list(userId: string): CampaignsListResponse {
    this.requireUser(userId);
    const counts = this.lorebook?.countPerCampaign(userId);
    return {
      campaigns: this.campaigns.listForUser(userId).map((campaign) => ({
        id: campaign.id,
        name: campaign.name,
        folderId: campaign.folderId,
        systemPrompt: campaign.systemPrompt,
        systemPromptHash: systemPromptHash(campaign.systemPrompt),
        version: campaign.version,
        ...this.resolveFromNewestSession(userId, campaign.id),
        ...readAntiRepetitionState(campaign.antiRepetitionJson),
        lorebookEntryCount: counts?.get(campaign.id) ?? 0,
        createdAt: campaign.createdAt,
        updatedAt: campaign.updatedAt,
      })),
    };
  }

  /** The PC identity for campaign-wide surfaces, resolved from the campaign's
   *  session (its most recent live one while an older campaign still holds
   *  several). Settings are per-session (0077), so a campaign has no identity
   *  of its own. */
  private resolveFromNewestSession(userId: string, campaignId: string): { playerCharacterKeys: string[]; embeddingModel: string | null } {
    const sessions = this.sessions?.listForCampaign(userId, campaignId) ?? [];
    const newest = [...sessions].sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))[0];
    const dials = safeParseJson<{ playerCharacterKeys?: unknown; embeddingModel?: unknown }>(newest?.contextOverridesJson ?? null, {}) ?? {};
    return {
      playerCharacterKeys: Array.isArray(dials.playerCharacterKeys) ? dials.playerCharacterKeys.map(String).filter(Boolean) : [],
      embeddingModel: typeof dials.embeddingModel === "string" && dials.embeddingModel ? dials.embeddingModel : null,
    };
  }

  create(userId: string, input: CreateCampaignRequest) {
    this.requireUser(userId);
    const now = new Date().toISOString();
    this.campaigns.createCampaign({
      id: createId(),
      userId,
      name: input.name.trim(),
      folderId: this.resolveFolderId(userId, input.folderId),
      systemPrompt: input.systemPrompt.trim(),
      version: input.version,
      createdAt: now,
      updatedAt: now,
    });
    return this.list(userId);
  }

  update(userId: string, campaignId: string, input: UpdateCampaignRequest) {
    this.requireUser(userId);
    this.campaigns.transact(() => {
      const current = this.campaigns.findById(userId, campaignId);
      if (!current) throw new HttpError(404, "campaign not found");
      // Treat empty systemPrompt as "no change" so an accidental wipe doesn't
      // archive the prior prompt and leave the live campaign with no prompt.
      // This path cannot clear a prompt; restoring a version replaces it.
      const nextSystemPrompt = Object.prototype.hasOwnProperty.call(input, "systemPrompt")
        ? (input.systemPrompt?.trim() || current.systemPrompt)
        : current.systemPrompt;
      const hasVersionOverride = Object.prototype.hasOwnProperty.call(input, "version");
      const contentChanged = nextSystemPrompt !== current.systemPrompt;
      // A prompt save from an editor that names the prompt it loaded is refused when the stored prompt is another.
      const guarded = contentChanged && input.expectedSystemPromptHash !== undefined;
      if (guarded && systemPromptHash(current.systemPrompt) !== input.expectedSystemPromptHash) throw new CampaignPromptChangedError(campaignId);
      const nextVersion = hasVersionOverride ? input.version ?? current.version : (contentChanged ? current.version + 1 : current.version);
      const folderPatch = Object.prototype.hasOwnProperty.call(input, "folderId") ? { folderId: this.resolveFolderId(userId, input.folderId) } : {};
      const nextName = input.name ? input.name.trim() : null;
      const now = new Date().toISOString();
      if (contentChanged) {
        this.versions.createVersion({
          id: createId(),
          campaignId: current.id,
          userId,
          version: current.version,
          systemPrompt: current.systemPrompt,
          createdAt: now,
          label: null,
        });
      }
      // No contextDefaults write path (0077): campaign-scoped settings are retired.
      // Accepting writes into a tier nothing resolves is how `playerCharacterKeys`
      // appeared settable in the campaign editor while doing precisely nothing.
      const patch = {
        updatedAt: now,
        ...(nextName !== null ? { name: nextName } : {}),
        ...folderPatch,
        ...(Object.prototype.hasOwnProperty.call(input, "systemPrompt") ? { systemPrompt: nextSystemPrompt } : {}),
        ...(nextVersion !== current.version ? { version: nextVersion } : {}),
      };
      if (guarded) {
        if (!this.campaigns.updateCampaignIfPrompt(userId, campaignId, patch, current.systemPrompt)) throw new CampaignPromptChangedError(campaignId);
      } else {
        this.campaigns.updateCampaign(userId, campaignId, patch);
      }
      // One name: a renamed campaign's session takes the new name, in this transaction. While an older campaign still
      // holds several live sessions, its newest one is the campaign's session.
      const sessions = this.sessions;
      if (sessions && nextName !== null && nextName !== current.name) {
        const session = sessions.findNewestForCampaign(userId, campaignId);
        if (session) sessions.updateSession(userId, session.id, { name: nextName, updatedAt: now });
      }
    });
    return this.list(userId);
  }

  delete(userId: string, campaignId: string) {
    this.requireUser(userId);
    const current = this.campaigns.findById(userId, campaignId);
    if (!current) throw new HttpError(404, "campaign not found");
    // One transaction for the whole cascade: the repository sweeps
    // every campaign-keyed table; sessions are unlinked inside it so a failure
    // mid-way leaves nothing half-deleted.
    this.campaigns.deleteCampaign(userId, campaignId, () => {
      this.sessions?.clearCampaignForSessions(userId, campaignId);
    });
    return this.list(userId);
  }

  listVersions(userId: string, campaignId: string): CampaignVersionsResponse {
    this.requireUser(userId);
    const current = this.campaigns.findById(userId, campaignId);
    if (!current) throw new HttpError(404, "campaign not found");
    const archived = this.versions.listForCampaign(userId, campaignId).map((version) => ({
      // The row's id is what a restore by history row names; the current row has none.
      id: version.id,
      version: version.version,
      systemPrompt: version.systemPrompt,
      systemPromptHash: systemPromptHash(version.systemPrompt),
      createdAt: version.createdAt,
      isCurrent: false,
      label: version.label ?? null,
    }));
    return {
      campaignId,
      versions: [{
        id: null,
        version: current.version,
        systemPrompt: current.systemPrompt,
        systemPromptHash: systemPromptHash(current.systemPrompt),
        createdAt: current.updatedAt,
        isCurrent: true,
        label: null,
      }, ...archived],
    };
  }

  /** Restores an archived prompt's body. Section A stays the live one (`keepSectionA`): only approval and a perspective
   *  switch write it, so a restore never brings back an earlier player character; `sectionAKept` in the answer says
   *  the archive's Section A differed. With `expectedSystemPromptHash`, refused (409) when the live prompt is not the
   *  one the reader chose from. */
  restoreVersion(userId: string, campaignId: string, version: number, archiveId?: string, expectedSystemPromptHash?: string) {
    this.requireUser(userId);
    // One (IMMEDIATE) transaction around the read AND the archive+update
    // pair, through the same version-guarded bump the sysprompt-audit worker
    // uses. Two autocommit writes with no guard let a worker bump land between
    // the read and the update: the restore then archived a stale snapshot,
    // the worker's applied prompt was never archived, and one version number
    // meant two prompts.
    return this.campaigns.transact(() => {
      const current = this.campaigns.findById(userId, campaignId);
      if (!current) throw new HttpError(404, "campaign not found");
      if (expectedSystemPromptHash !== undefined && systemPromptHash(current.systemPrompt) !== expectedSystemPromptHash) {
        throw new CampaignPromptChangedError(campaignId);
      }
      // `archiveId` names the exact history row the reader chose: a number cannot, since a Version edit
      // can rewind the counter, leaving two unlabeled archives with one number or an archive with the current
      // row's number. Without it (older clients) the number path is unchanged: the current number is a no-op
      // and otherwise the newest unlabeled archive with that number is restored. Labeled rows (pre-restore
      // snapshots) are not restore targets on either path.
      if (archiveId === undefined && current.version === version) return this.list(userId);
      const archived = archiveId !== undefined
        ? this.versions.findById(userId, campaignId, archiveId)
        : this.versions.findByVersion(userId, campaignId, version);
      if (!archived || archived.label != null) throw new HttpError(404, "campaign version not found");
      const now = new Date().toISOString();
      const sectionAKept = sectionABlock(archived.systemPrompt) !== sectionABlock(current.systemPrompt);
      const applied = this.campaigns.bumpVersionWithArchive(userId, campaignId, {
        archive: {
          id: createId(),
          campaignId: current.id,
          userId,
          version: current.version,
          systemPrompt: current.systemPrompt,
          createdAt: now,
          label: `Restored-V${archived.version}-${now}`,
        },
        nextSystemPrompt: keepSectionA(current.systemPrompt, archived.systemPrompt),
        // Restore the CONTENT but keep the version counter monotonic: rewinding
        // it produced duplicate unlabeled version numbers on the next edit and
        // permanently shadowed historical archives in findByVersion.
        nextVersion: current.version + 1,
        updatedAt: now,
        expectedVersion: current.version,
        expectedPrompt: current.systemPrompt,
      });
      if (!applied) throw new HttpError(409, "campaign changed while restoring — reload the version history and try again");
      return { ...this.list(userId), sectionAKept };
    });
  }

  /** Who the player plays in the campaign's session, and the campaign's characters they could play instead. */
  getPerspective(userId: string, campaignId: string, sessionId: string): CampaignPerspectiveResponse {
    this.requireUser(userId);
    const campaign = this.campaigns.findById(userId, campaignId);
    if (!campaign) throw new HttpError(404, "campaign not found");
    const session = this.requireCampaignSession(userId, campaignId, sessionId);
    return {
      campaignId,
      sessionId: session.id,
      playerCharacterName: sectionAPlayerCharacterName(campaign.systemPrompt),
      names: sessionPlayerNames(session.contextOverridesJson),
      characters: this.campaignCharacters(userId, campaignId),
    };
  }

  /**
   * Plays the session as another character: in one transaction, the campaign prompt's Section A is stamped for them
   * (the stamping approval uses; the prompt before it is kept as a labeled snapshot, which the version list shows and
   * does not restore, since switching back is the way back) and the session's player character names become theirs.
   * Refused when Section A holds text of its own, which re-stamping would lose, as approval refuses it.
   */
  switchPerspective(userId: string, campaignId: string, input: SwitchPerspectiveRequest): CampaignsListResponse {
    this.requireUser(userId);
    const name = input.playerCharacterName.replace(/[\r\n]+/g, " ").trim();
    if (!name || name.toLowerCase() === WIZARD_PLAYER_CHARACTER_FALLBACK) throw new HttpError(400, "Name the character to play.");
    const names = uniqueNames([name, ...(input.names ?? [])]);
    return this.campaigns.transact(() => {
      const current = this.campaigns.findById(userId, campaignId);
      if (!current) throw new HttpError(404, "campaign not found");
      const session = this.requireCampaignSession(userId, campaignId, input.sessionId);
      const previous = sectionAPlayerCharacterName(current.systemPrompt);
      const dropped = findNonCanonicalStrippedLines(current.systemPrompt, previous ?? WIZARD_PLAYER_CHARACTER_FALLBACK);
      if (dropped.length > 0) {
        throw new HttpError(409, `Section A of the campaign prompt holds text of its own, which the switch would lose: "${dropped[0]!.slice(0, 120)}". Move that text under its own "## " heading in the campaign prompt, then switch.`);
      }
      const now = new Date().toISOString();
      const nextPrompt = stampCanonicalPcProtectionBlock(current.systemPrompt, name);
      if (nextPrompt !== current.systemPrompt) {
        const applied = this.campaigns.bumpVersionWithArchive(userId, campaignId, {
          archive: {
            id: createId(),
            campaignId: current.id,
            userId,
            version: current.version,
            systemPrompt: current.systemPrompt,
            createdAt: now,
            label: previous ? `Before the switch from ${previous} to ${name}` : `Before the switch to ${name}`,
          },
          nextSystemPrompt: nextPrompt,
          nextVersion: current.version + 1,
          updatedAt: now,
          expectedVersion: current.version,
          expectedPrompt: current.systemPrompt,
        });
        if (!applied) throw new HttpError(409, "The campaign changed while switching. Try again.");
      }
      const dials = safeParseJson<Record<string, unknown>>(session.contextOverridesJson, {}) ?? {};
      this.sessions!.updateSession(userId, session.id, {
        contextOverridesJson: JSON.stringify({ ...dials, playerCharacterKeys: names }),
        updatedAt: now,
      });
      return this.list(userId);
    });
  }

  /** The live, non-wizard session of this campaign the request names. */
  private requireCampaignSession(userId: string, campaignId: string, sessionId: string) {
    const session = this.sessions?.findActiveById(userId, sessionId);
    if (!session || session.campaignId !== campaignId || session.sessionType === "wizard") throw new HttpError(404, "session not found in this campaign");
    return session;
  }

  /** The campaign's enabled characters entries by name with their keys, sorted by name; a Now entry is not listed apart
   *  from its character. */
  private campaignCharacters(userId: string, campaignId: string): CampaignPerspectiveResponse["characters"] {
    const byName = new Map<string, { name: string; keys: string[] }>();
    for (const entry of this.lorebook?.listAllForCampaign(userId, campaignId) ?? []) {
      if (entry.tag?.trim() !== "characters" || !entry.isEnabled || isNowEntry(entry)) continue;
      const name = characterBaseName(entry.name);
      if (!name) continue;
      const key = name.toLowerCase();
      const keys = safeParseJson<unknown>(entry.keys, []);
      const listed = Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0).map((k) => k.trim()) : [];
      const known = byName.get(key);
      if (known) known.keys = uniqueNames([...known.keys, ...listed]);
      else byName.set(key, { name, keys: uniqueNames(listed) });
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private requireUser(userId: string) {
    const user = this.users.findById(userId);
    if (!user) throw new HttpError(401, "authentication required");
    return user;
  }

  private resolveFolderId(userId: string, folderId: string | null | undefined) {
    if (!folderId) return null;
    if (!this.folders.findById(userId, folderId)) throw new HttpError(400, "folder not found");
    return folderId;
  }
}

/** The session's player character names, as its dials hold them. */
function sessionPlayerNames(contextOverridesJson: string | null | undefined): string[] {
  const dials = safeParseJson<{ playerCharacterKeys?: unknown }>(contextOverridesJson, {}) ?? {};
  return Array.isArray(dials.playerCharacterKeys) ? dials.playerCharacterKeys.map(String).filter(Boolean) : [];
}

/** Trimmed names, the first spelling of each kept, in order. */
function uniqueNames(names: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    kept.push(name);
  }
  return kept;
}

function safeParseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

/** Anti-repetition rules live in their own column since 0077 (they are campaign
 *  STATE the repetition worker rewrites, not a user setting). Surfaced read-only
 *  for the Android rules viewer. */
function readAntiRepetitionState(raw: string | null | undefined): { antiRepetitionRules: unknown[]; archivedAntiRepetitionRules: unknown[] } {
  const parsed = safeParseJson<{ antiRepetitionRules?: unknown; archivedAntiRepetitionRules?: unknown }>(raw ?? null, {}) ?? {};
  return {
    antiRepetitionRules: Array.isArray(parsed.antiRepetitionRules) ? parsed.antiRepetitionRules : [],
    archivedAntiRepetitionRules: Array.isArray(parsed.archivedAntiRepetitionRules) ? parsed.archivedAntiRepetitionRules : [],
  };
}
