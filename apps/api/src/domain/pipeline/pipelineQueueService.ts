import { CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS } from "@tracyhill-rp/contracts";
import { characterDrives, lorebookEntries, lorebookEntryRevisions, sessions, type DatabaseClient } from "@tracyhill-rp/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { createLogger } from "@tracyhill-rp/logging";

import { createId } from "../../lib/ids";
import { AuditFindingRepository } from "./auditFindingRepository";
import type { SettledAssistantSource } from "../chat/messageRepository";
import type { PipelineRunRepository } from "./pipelineRunRepository";

// Shared priority map for every queued kind — lower runs first WITHIN a lane.
// Each campaign has its own fast and slow lane since 2026-10-02, so these numbers
// order one campaign's runs, never one campaign against another.
// `audit_ruling` (15) sits just behind `rolling_diff` so an owner's rulings
// execute ahead of the rest of the background backbone; `campaign_audit` (90)
// runs in its campaign's slow lane, so its number only orders it against that
// campaign's other audits. "recap" is manual-trigger only (never auto-enqueued here).
export const PIPELINE_KIND_PRIORITY = { rolling_diff: 10, repetition_detection: 20, sysprompt_audit: 30, thread_tracker: 40, drive_update: 45, world_tick: 50, lorebook_consolidation: 60, lorebook_archival: 70, recap: 80, campaign_audit: 90, audit_ruling: 15 } as const;
const PRIORITY = PIPELINE_KIND_PRIORITY;
const STALE_LOCK_MS = 60 * 60 * 1000;

// Write sources that repair the lorebook. An entry whose newest write is one of these holds nothing new for a campaign
// audit, so the automatic audit's change count leaves it out.
const REPAIR_SOURCES: readonly string[] = [
  "campaign_audit",
  "campaign_audit_ruling",
];

type AutoKind = "rolling_diff" | "repetition_detection" | "sysprompt_audit";

interface Thresholds {
  rollingDiffCharThreshold: number;
  repetitionCharThreshold: number;
  syspromptAuditCharThreshold: number;
  rollingModel: string;
  repetitionModel: string;
  syspromptAuditModel: string;
  embeddingModel: string;
  driveModel: string;
  npcAgendaEnabled: boolean;
  worldTickModel: string;
  dramatistEnabled: boolean;
  dramatistModel: string;
  dramatistIntensity: "restrained" | "standard" | "bold";
  tickEveryNthRollingDiff: number;
  pipelineAutoEnabled: boolean;
  auditModel: string;
  auditAutoEnabled: boolean;
  // Optional so an older caller or fixture without the switch means OFF, the contract default.
  auditAutoFullEnabled?: boolean;
  auditQuickEveryNChanges: number;
  auditFullEveryNChanges: number;
  // Engine dial: explicit reasoning effort for every worker call.
  workerEffort: string;
  // Engine dial: OpenAI fast mode for every worker call whose resolved model
  // supports it, threaded through detailsJson beside workerEffort as
  // `openaiFastMode`. Optional so a caller without the dial takes the contract
  // default, never a type-level break.
  openaiFastModeEnabled?: boolean;
  // Anti-repetition caps (0077): Engine dials the repetition worker used to read
  // from CAMPAIGN contextDefaults — a scope the Engine panel never writes — so both
  // silently fell back to hardcoded 80/5 and changing either in the panel did
  // nothing. Threaded through detailsJson like every other worker dial.
  maxAntiRepetitionRules: number;
  antiRepArchiveAfter: number;
  // PC exclusion (0077): same story. driveUpdateWorker read this from campaign
  // contextDefaults, whose only editor was the campaign panel, so it sat at its `[]`
  // default and the guard never fired once — the player's own protagonist accumulated
  // a worker-maintained drive sheet that was injected as an agenda to service.
  playerCharacterKeys: string[];
}

const AUDIT_FULL_FLOOR_MS = 30 * 24 * 60 * 60 * 1000;

export class PipelineQueueService {
  private readonly logger = createLogger("pipeline-queue");
  // Reads the queue's own db handle; built here rather than injected so every
  // existing construction (createApp, the worker tests) keeps its shape.
  private readonly findings: AuditFindingRepository;

  constructor(
    private readonly db: DatabaseClient["db"],
    private readonly runs: PipelineRunRepository,
    private readonly kick: () => void,
  ) {
    this.findings = new AuditFindingRepository(db);
  }

  evaluateAndEnqueue(
    userId: string,
    campaignId: string,
    sessionId: string,
    newContentLength: number,
    thresholds: Thresholds,
    settledSource?: SettledAssistantSource,
  ) {
    if (!thresholds.pipelineAutoEnabled) return;
    if (newContentLength <= 0) return;

    // Counters: increment FIRST, unconditionally — enqueue decisions below
    // must never cost a turn its char accounting.
    this.db.update(sessions).set({
      pipelineCharsSinceRollingDiff: sql`${sessions.pipelineCharsSinceRollingDiff} + ${newContentLength}`,
      pipelineCharsSinceRepetition: sql`${sessions.pipelineCharsSinceRepetition} + ${newContentLength}`,
      pipelineCharsSinceSysprompt: sql`${sessions.pipelineCharsSinceSysprompt} + ${newContentLength}`,
    }).where(eq(sessions.id, sessionId)).run();

    const session = this.db.select({
      rd: sessions.pipelineCharsSinceRollingDiff,
      rep: sessions.pipelineCharsSinceRepetition,
      sp: sessions.pipelineCharsSinceSysprompt,
    }).from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!session) return;

    const now = new Date().toISOString();
    const enqueued: AutoKind[] = [];

    // The rolling diff is the campaign's story-change clock: cadenced sweeps
    // (Dramatist tick, consolidation, archival) key on the ORDINAL of the run
    // being enqueued (completed + 1), stamped into its details.
    let rollingDiffRunId: string | null = null;
    let rollingDiffOrdinal = 0;
    if (session.rd >= thresholds.rollingDiffCharThreshold) {
      if (!this.runs.hasQueuedOrRunningByKindAndCampaign("rolling_diff", campaignId)) {
        const completedCount = this.runs.countCompletedByKindAndCampaign("rolling_diff", campaignId);
        rollingDiffOrdinal = completedCount + 1;
        rollingDiffRunId = createId();
        // `counterThreshold`: the session dial this run was enqueued
        // at, so the runner settles the counter by the SAME amount instead of
        // the repository's hard-coded default. `dramatistEnabled`: whether the
        // Dramatist was on when this diff was enqueued, which the liveness
        // check counts.
        this.runs.createRun({
          id: rollingDiffRunId, userId, campaignId, sessionId, kind: "rolling_diff",
          priority: PRIORITY.rolling_diff, status: "queued",
          detailsJson: JSON.stringify({ settledSource, rollingModel: thresholds.rollingModel, embeddingModel: thresholds.embeddingModel, workerEffort: thresholds.workerEffort, openaiFastMode: thresholds.openaiFastModeEnabled ?? CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS.openaiFastModeEnabled, staleSweep: completedCount > 0 && completedCount % 2 === 0, rollingDiffOrdinal, counterThreshold: thresholds.rollingDiffCharThreshold, dramatistEnabled: thresholds.dramatistEnabled === true }),
          requestedAt: now, updatedAt: now,
        });
        enqueued.push("rolling_diff");
      }
    }
    // Cadenced sweeps are armed ONCE per ordinal. A boundary rolling diff that
    // fails leaves the completed count parked on the boundary, so its
    // re-enqueue carries the same ordinal and used to arm a second
    // consolidation/archival. Failed/canceled runs keep
    // their details (the sweep workers rewrite their own at completion, so the
    // marker cannot live there), which makes the earlier attempt visible.
    const ordinalAlreadyArmed = rollingDiffRunId !== null
      && this.runs.hasRunAtRollingDiffOrdinal("rolling_diff", campaignId, rollingDiffOrdinal, rollingDiffRunId);

    if (session.rep >= thresholds.repetitionCharThreshold) {
      if (!this.runs.hasQueuedOrRunningByKindAndCampaign("repetition_detection", campaignId)) {
        this.runs.createRun({
          id: createId(), userId, campaignId, sessionId, kind: "repetition_detection",
          priority: PRIORITY.repetition_detection, status: "queued",
          detailsJson: JSON.stringify({ settledSource, repetitionModel: thresholds.repetitionModel, workerEffort: thresholds.workerEffort, openaiFastMode: thresholds.openaiFastModeEnabled ?? CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS.openaiFastModeEnabled, maxAntiRepetitionRules: thresholds.maxAntiRepetitionRules, antiRepArchiveAfter: thresholds.antiRepArchiveAfter, counterThreshold: thresholds.repetitionCharThreshold }), requestedAt: now, updatedAt: now,
        });
        enqueued.push("repetition_detection");
      }
    }

    if (session.sp >= thresholds.syspromptAuditCharThreshold) {
      if (!this.runs.hasQueuedOrRunningByKindAndCampaign("sysprompt_audit", campaignId)) {
        this.runs.createRun({
          id: createId(), userId, campaignId, sessionId, kind: "sysprompt_audit",
          priority: PRIORITY.sysprompt_audit, status: "queued",
          detailsJson: JSON.stringify({ settledSource, syspromptAuditModel: thresholds.syspromptAuditModel, workerEffort: thresholds.workerEffort, openaiFastMode: thresholds.openaiFastModeEnabled ?? CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS.openaiFastModeEnabled, counterThreshold: thresholds.syspromptAuditCharThreshold }), requestedAt: now, updatedAt: now,
        });
        enqueued.push("sysprompt_audit");
      }
    }

    // Thread tracker — runs alongside every rolling diff. Maintains the campaign's
    // pending-thread ledger (the constant Thread Index + per-thread lorebook entries).
    if (enqueued.includes("rolling_diff")) {
      if (!this.runs.hasQueuedOrRunningByKindAndCampaign("thread_tracker", campaignId)) {
        this.runs.createRun({
          id: createId(), userId, campaignId, sessionId, kind: "thread_tracker",
          priority: PRIORITY.thread_tracker, status: "queued",
          detailsJson: JSON.stringify({ settledSource, trackerModel: thresholds.rollingModel, embeddingModel: thresholds.embeddingModel, workerEffort: thresholds.workerEffort, openaiFastMode: thresholds.openaiFastModeEnabled ?? CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS.openaiFastModeEnabled }),
          requestedAt: now, updatedAt: now,
        });
        this.logger.info({ campaignId }, "auto-enqueued thread tracker");
      }
    }

    // Living World — drive_update runs alongside every rolling diff, keeping NPC
    // drive sheets current. Gated on npcAgendaEnabled so campaigns not using the
    // feature never enqueue it.
    if (enqueued.includes("rolling_diff") && thresholds.npcAgendaEnabled) {
      if (!this.runs.hasQueuedOrRunningByKindAndCampaign("drive_update", campaignId)) {
        this.runs.createRun({
          id: createId(), userId, campaignId, sessionId, kind: "drive_update",
          priority: PRIORITY.drive_update, status: "queued",
          detailsJson: JSON.stringify({ settledSource, driveModel: thresholds.driveModel, workerEffort: thresholds.workerEffort, openaiFastMode: thresholds.openaiFastModeEnabled ?? CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS.openaiFastModeEnabled, playerCharacterKeys: thresholds.playerCharacterKeys }),
          requestedAt: now, updatedAt: now,
        });
        this.logger.info({ campaignId }, "auto-enqueued drive update");
      }
    }

    // The Dramatist shares rolling-diff cadence because that worker is the
    // campaign's reliable story-change clock. Count the run being enqueued as
    // the next ordinal; never increment a separate counter that can drift.
    // Same once-per-ordinal guard as the sweeps below.
    let dramatistEnqueued = false;
    if (enqueued.includes("rolling_diff") && thresholds.dramatistEnabled && !ordinalAlreadyArmed) {
      const cadence = Math.max(1, Math.round(thresholds.tickEveryNthRollingDiff));
      const atCadence = rollingDiffOrdinal % cadence === 0;
      const hasDriveSheets = (this.db.select({ count: sql<number>`count(*)` }).from(characterDrives)
        .where(eq(characterDrives.campaignId, campaignId)).get()?.count ?? 0) > 0;
      if (atCadence && hasDriveSheets && !this.runs.hasQueuedOrRunningByKindAndCampaign("world_tick", campaignId)) {
        this.runs.createRun({
          id: createId(), userId, campaignId, sessionId, kind: "world_tick",
          priority: PRIORITY.world_tick, status: "queued",
          detailsJson: JSON.stringify({ settledSource,
            automatic: true,
            autoApply: true,
            mode: "catchup",
            fromInWorld: null,
            toInWorld: "story-now",
            worldTickModel: thresholds.worldTickModel,
            dramatistEnabled: true,
            dramatistModel: thresholds.dramatistModel,
            dramatistIntensity: thresholds.dramatistIntensity,
            embeddingModel: thresholds.embeddingModel,
            workerEffort: thresholds.workerEffort,
            openaiFastMode: thresholds.openaiFastModeEnabled ?? CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS.openaiFastModeEnabled,
            rollingDiffOrdinal,
            cadence,
          }),
          requestedAt: now, updatedAt: now,
        });
        dramatistEnqueued = true;
        this.logger.info({ campaignId, rollingDiffOrdinal, cadence }, "auto-enqueued Dramatist world tick");
      }
    }

    // Consolidation sweep every 10th rolling diff, archival every 20th — on the
    // ordinal, guarded once per ordinal (see above). The old gate was the raw
    // completed count (`rdCount % 10`), which fired alongside the 11th diff and
    // again if that diff failed.
    if (enqueued.includes("rolling_diff") && !ordinalAlreadyArmed) {
      const ordinal = rollingDiffOrdinal;
      if (ordinal % 10 === 0 && !this.runs.hasQueuedOrRunningByKindAndCampaign("lorebook_consolidation", campaignId)) {
        this.runs.createRun({
          id: createId(), userId, campaignId, sessionId, kind: "lorebook_consolidation",
          priority: PRIORITY.lorebook_consolidation, status: "queued",
          detailsJson: JSON.stringify({ settledSource, consolidationModel: thresholds.rollingModel, embeddingModel: thresholds.embeddingModel, workerEffort: thresholds.workerEffort, openaiFastMode: thresholds.openaiFastModeEnabled ?? CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS.openaiFastModeEnabled, rollingDiffOrdinal: ordinal }),
          requestedAt: now, updatedAt: now,
        });
        this.logger.info({ campaignId, rollingDiffOrdinal: ordinal }, "auto-enqueued lorebook consolidation");
      }

      if (ordinal % 20 === 0 && !this.runs.hasQueuedOrRunningByKindAndCampaign("lorebook_archival", campaignId)) {
        this.runs.createRun({
          id: createId(), userId, campaignId, sessionId, kind: "lorebook_archival",
          priority: PRIORITY.lorebook_archival, status: "queued",
          detailsJson: JSON.stringify({ settledSource, archivalModel: thresholds.rollingModel, embeddingModel: thresholds.embeddingModel, workerEffort: thresholds.workerEffort, openaiFastMode: thresholds.openaiFastModeEnabled ?? CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS.openaiFastModeEnabled, rollingDiffOrdinal: ordinal }),
          requestedAt: now, updatedAt: now,
        });
        this.logger.info({ campaignId, rollingDiffOrdinal: ordinal }, "auto-enqueued lorebook archival");
      }
    }

    // Campaign audit — cadenced on ENTRY CHANGES since the last audit that settled
    // the trigger (not chars): the audit reconciles lorebook state, so lorebook churn is the
    // signal. QUICK and FULL each have their own switch: quick audits on by default, full
    // audits off, since a first full audit of a mature campaign sweeps its whole transcript
    // one window at a time, hours at max effort. A full audit counts
    // its threshold from the last full audit and keeps a 30-day floor; with quick audits
    // on it starts at a quick audit's turn instead of right after one.
    //
    // REPAIR WRITES DO NOT COUNT. Fixing an audit's findings edits entries, and
    // counting those edits would ratchet the next audit closer: an audit partly
    // triggered by the cleanup after the previous one. A run's own auto-applied ops land
    // before its completedAt, so the time alone excludes them, but not rulings
    // executed AFTER it completes — the ⚖ review queue, or an out-of-band fix.
    // So classify by the entry's most recent revision source, which is
    // the write that superseded it: the repair sources (REPAIR_SOURCES) are excluded; story
    // churn (rolling_diff, consolidation, thread_tracker) and human edits
    // (manual, user) still count. Entries with no revision at all count:
    // constants are never revision-captured.
    //
    // The count starts at the newest audit that SETTLED the trigger: completed, or failed with an error that would
    // repeat. Were a failed audit to leave the count where it was, the next turn would start the same doomed run.
    let auditEnqueued = false;
    if ((thresholds.auditAutoEnabled || thresholds.auditAutoFullEnabled) && !this.runs.hasQueuedOrRunningByKindAndCampaign("campaign_audit", campaignId)) {
      const changedSince = (since: string) => this.db.select({ n: sql<number>`count(*)` }).from(lorebookEntries)
        .where(and(
          eq(lorebookEntries.campaignId, campaignId),
          gt(lorebookEntries.updatedAt, since),
          sql`coalesce((select r.source from ${lorebookEntryRevisions} r
                        where r.entry_id = ${lorebookEntries.id}
                        order by r.revision_no desc limit 1), '')
              not in (${sql.join(REPAIR_SOURCES.map((source) => sql`${source}`), sql`, `)})`,
        ))
        .get()?.n ?? 0;
      const lastAudit = this.runs.findLatestSettledByKindAndCampaign("campaign_audit", campaignId);
      const changed = changedSince(lastAudit?.completedAt ?? "");
      const quickDue = thresholds.auditAutoEnabled && changed >= thresholds.auditQuickEveryNChanges;
      let fullDue = false;
      if (thresholds.auditAutoFullEnabled && (!thresholds.auditAutoEnabled || quickDue)) {
        const lastFull = this.runs.findLatestSettledByKindAndCampaign("campaign_audit", campaignId, { path: "$.mode", value: "full" });
        const floorOk = !lastFull?.completedAt || Date.now() - new Date(lastFull.completedAt).getTime() > AUDIT_FULL_FLOOR_MS;
        const fullChanged = lastFull?.completedAt === lastAudit?.completedAt ? changed : changedSince(lastFull?.completedAt ?? "");
        fullDue = floorOk && fullChanged >= thresholds.auditFullEveryNChanges;
      }
      const mode: "quick" | "full" | null = fullDue ? "full" : quickDue ? "quick" : null;
      if (mode) {
        this.runs.createRun({
          id: createId(), userId, campaignId, sessionId, kind: "campaign_audit",
          priority: PRIORITY.campaign_audit, status: "queued",
          detailsJson: JSON.stringify({ settledSource, mode, auditModel: thresholds.auditModel, embeddingModel: thresholds.embeddingModel, workerEffort: thresholds.workerEffort, openaiFastMode: thresholds.openaiFastModeEnabled ?? CONTEXT_SETTINGS_EFFECTIVE_DEFAULTS.openaiFastModeEnabled, auto: true }),
          requestedAt: now, updatedAt: now,
        });
        auditEnqueued = true;
        this.logger.info({ campaignId, mode, changed }, "auto-enqueued campaign audit");
      }
    }

    if (enqueued.length > 0 || auditEnqueued || dramatistEnqueued) {
      this.logger.info({ campaignId, sessionId, enqueued, auditEnqueued, dramatistEnqueued }, "auto-enqueued pipeline jobs");
      this.kick();
    }
  }

  sweepStaleLocks() {
    const cutoff = new Date(Date.now() - STALE_LOCK_MS).toISOString();
    const stale = this.runs.findStaleRunningJobs(cutoff);
    const now = new Date().toISOString();
    for (const run of stale) {
      this.logger.warn({ runId: run.id, kind: run.kind, startedAt: run.startedAt }, "stale lock timeout — marking failed");
      const failed = this.runs.markFailed(run.id, now, "stale lock timeout (60 min)", null);
      // A reaped ruling executor never reaches the worker's in-process catch
      // paths — the only callers of reopenByRulingRun — so its findings stayed
      // `processing` forever: the chip polled at 4 s, resubmits 409'd, and no
      // sweep touched them.
      if (failed && run.kind === "audit_ruling") {
        const reopened = this.findings.reopenByRulingRun(run.id, now);
        if (reopened > 0) this.logger.warn({ runId: run.id, reopened }, "released the findings of a stale ruling run");
      }
    }
    // Same class, other entry points (worker-side sweep, cancel, deleted run):
    // any processing finding with no queued/running ruling run is released.
    const orphaned = this.findings.releaseOrphanedProcessing(now);
    if (orphaned > 0) this.logger.warn({ orphaned }, "released processing findings with no live ruling run");
    return stale.length;
  }
}
