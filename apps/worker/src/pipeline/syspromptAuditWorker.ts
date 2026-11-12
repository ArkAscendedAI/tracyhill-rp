import { pipelineInputsForRun } from "../context/settledSourceGuard";
import { createDatabaseClient, migrateDatabase } from "@tracyhill-rp/db";
import { getConfiguredDefaultModelId, openaiFastModeFor, workerEffortFor, workerThinkingModeFor } from "@tracyhill-rp/model-catalog";
import type { ChatRuntime } from "@tracyhill-rp/provider-runtime";

import { CampaignRepository } from "../../../api/src/domain/campaigns/campaignRepository";
import { PipelineRunRepository } from "../../../api/src/domain/pipeline/pipelineRunRepository";
import { MessageRepository } from "../../../api/src/domain/chat/messageRepository";
import { CustomEndpointRepository } from "../../../api/src/domain/providerKeys/customEndpointRepository";
import { ProviderKeyRepository } from "../../../api/src/domain/providerKeys/providerKeyRepository";
import { createChatRuntimeForUser } from "../../../api/src/domain/providerKeys/providerKeyRuntime";
import { ProviderConnectionRepository } from "../../../api/src/domain/subscriptions/providerConnectionRepository";
import type { ProviderRuntimeDefaults } from "../../../api/src/domain/providerKeys/providerKeyService";
import { createId } from "../../../api/src/lib/ids";
import { recordSystemEvent } from "../../../api/src/domain/system/systemEvents";
import { parseFirstJson } from "@tracyhill-rp/provider-runtime";
import { CAMPAIGN_SYSTEM_PROMPT_MAX, keepSectionA, sectionABlock, stripWizardPcProtectionSections } from "@tracyhill-rp/contracts";
import { V4_SYSPROMPT_UPDATE_OUTPUT_SECTIONS, V4_SYSPROMPT_UPDATE_OUTPUT_WHOLE, V4_SYSPROMPT_UPDATE_PROMPT } from "./pipelinePrompts";
import { promptSections, spliceSections, type SectionChange } from "./syspromptSections";
import { withRetry, withDeadline, WORKER_LLM_DEADLINE_MS } from "./retryHelper";
import { resolveWorkerModel } from "../context/workerModel";

export const SYSPROMPT_REVIEW_SYSTEM = `You are the ADVERSARIAL REVIEWER for an automated system-prompt rewrite on a roleplay campaign. The rewrite will be applied WITHOUT human approval if you accept it. Default to rejection.

REJECT unless ALL of these hold:
1. VOICE + STRUCTURE preserved — same authorial voice, same organization; a rewrite that flattens the owner's style is a rejection.
2. NO load-bearing rule dropped or weakened without clear justification in the recent turns (formatting contracts, scene rules, content boundaries, character-handling rules are all load-bearing).
3. Every change is GROUNDED in the recent turns — no speculative additions, no rules for problems that never occurred.
4. No contradiction with the campaign's established canon as the prompt itself states it.
5. WORLD AUTHORITY preserved — never introduce guidance that contradicts the runtime world-authority norms or the PC-will boundary; never add rules that forbid the narrator from moving the world. Yielding the floor governs conversation, not reality.
6. NO positive hedging added. A rewrite that adds a line softening, sanitizing or moralizing the content the prompt calls for, or restating a moral the model already holds ("never eroticized", "framed as a reward"), is a rejection.
7. NO story state added. The prompt holds rules: how the world, its powers, institutions and people work, and how to write. The lorebook holds the story. A rewrite that adds what has happened, where people or things are now, who knows what, what a character now feels, wants or plans, or anything tied to a date ("as of", "since Tuesday") is a rejection, and so is one that updates an overtaken premise with the new state. Taking out a line the story has overtaken is not dropping a rule; taking out a premise that is still true is.
8. NOTHING addressed to the reader. A changed section that carries an explanation of the change, a note or a separator line is a rejection.
When <changed_sections> is given, it lists each section the rewrite changed, with its length before and after and any "###" part its new text drops; every other section is the current prompt's, unchanged.
Accept only a rewrite a careful owner would have made themselves.

Output ONLY JSON: {"ok": true} or {"ok": false, "reason": "one line"}.`;

/**
 * Is the model's response the no-change verdict? The prompt asks for EXACTLY
 * `NO_CHANGES_NEEDED`, but models append commentary ("NO_CHANGES_NEEDED\n\nThe
 * prompt remains accurate.") — the old whole-response anchor then treated that
 * as a rewrite candidate, tripped the <50%-length guard, and FAILED the run
 * (an error event, and an every-turn re-run). The sentinel on its own FIRST
 * non-empty line is the verdict; a real rewrite never starts with it.
 * Exported for tests.
 */
export function isNoChangesResponse(responseText: string): boolean {
  const firstLine = responseText.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  return /^(NO_CHANGES_NEEDED|no changes needed\.?|no changes\.?)$/i.test(firstLine);
}

/**
 * Strip ONE code fence that encloses the whole response: the prompt
 * asks for "the COMPLETE revised system prompt as a full markdown document" and
 * a model that wraps it in ```markdown … ``` passed both guards, so the live
 * campaign prompt began with a fence line. Only a clean enclosing pair is
 * stripped — a body that itself contains ``` (a prompt with code blocks) is
 * left alone; `isFenced` then reports it so the run rejects instead of saving
 * a fenced prompt. Exported for tests.
 */
export function stripEnclosingFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/);
  if (!match || match[1]!.includes("```")) return trimmed;
  return match[1]!.trim();
}

/** A candidate that still starts with a fence after the strip is not a
 *  system prompt; the run must reject it rather than save it. */
export function isFenced(text: string): boolean {
  return /^```/.test(text.trim());
}

// The window the rewrite and its reviewer read: the
// turns played since the last completed audit, newest kept first when the span
// is over this many characters. The audit is triggered every
// `syspromptAuditCharThreshold` (default 100,000) characters of replies, so a
// typical span fits; before 2026-09-29 the worker read only the last 20
// messages while the prompt promised "the turns played since the last review".
export const SYSPROMPT_AUDIT_WINDOW_MAX_CHARS = 150_000;

export interface SyspromptAuditWindow<T> {
  rows: T[];
  /** Messages in the span since the last review left out by the cap. */
  dropped: number;
  chars: number;
  /** Where the span starts: after the previous completed audit of this session, or the session's first turn. */
  since: "last-review" | "session-start";
}

/** Rows after `coveredThroughSortOrder` (all rows when null), trimmed from the
 *  oldest end to `maxChars` of content; the newest message is always kept.
 *  Exported for tests. */
export function syspromptAuditWindow<T extends { sortOrder: number; content: string }>(rows: T[], coveredThroughSortOrder: number | null, maxChars = SYSPROMPT_AUDIT_WINDOW_MAX_CHARS): SyspromptAuditWindow<T> {
  const span = coveredThroughSortOrder == null ? rows : rows.filter((row) => row.sortOrder > coveredThroughSortOrder);
  const kept: T[] = [];
  let chars = 0;
  for (let index = span.length - 1; index >= 0; index -= 1) {
    const size = span[index]!.content.length;
    if (kept.length > 0 && chars + size > maxChars) break;
    kept.unshift(span[index]!);
    chars += size;
  }
  return { rows: kept, dropped: span.length - kept.length, chars, since: coveredThroughSortOrder == null ? "session-start" : "last-review" };
}

/** The sort order the previous completed audit read through in `sessionId`,
 *  or null when there is none in this session (a first audit, or the last one
 *  ran in another session). A run completed since 2026-09-29 carries it as
 *  `window.throughSortOrder`. An older completed run kept no marker
 *  (markCompleted replaced its details, settled source included), so its
 *  coverage is the newest reply of its session created before it was queued:
 *  the audit is queued when the next user turn settles that reply.
 *  Exported for tests. */
export function previousAuditCoverage(
  previous: { sessionId?: string | null; requestedAt?: string | null; detailsJson?: string | null } | null | undefined,
  sessionId: string,
  rows: Array<{ role: string; sortOrder: number; createdAt: string }>,
): number | null {
  if (!previous) return null;
  try {
    const details = previous.detailsJson ? JSON.parse(previous.detailsJson) as { window?: { sessionId?: unknown; throughSortOrder?: unknown } } : {};
    if (details.window) {
      return details.window.sessionId === sessionId && Number.isInteger(details.window.throughSortOrder) ? details.window.throughSortOrder as number : null;
    }
  } catch { /* unreadable details: fall back to the queue time */ }
  if (previous.sessionId !== sessionId || !previous.requestedAt) return null;
  let covered: number | null = null;
  for (const row of rows) {
    if (row.role === "assistant" && row.createdAt < previous.requestedAt && (covered == null || row.sortOrder > covered)) covered = row.sortOrder;
  }
  return covered;
}

export class SyspromptAuditWorker {
  private readonly campaigns;
  private readonly messages;
  private readonly runs;
  private readonly providerKeys;
  private readonly customEndpoints;
  private readonly connections;
  private readonly runtime;
  private readonly runtimeDefaults;

  constructor(dbFile: string, options?: { runtime?: ChatRuntime | null; runtimeDefaults?: ProviderRuntimeDefaults }) {
    migrateDatabase(dbFile);
    const { db } = createDatabaseClient(dbFile);
    this.campaigns = new CampaignRepository(db);
    this.messages = new MessageRepository(db);
    this.runs = new PipelineRunRepository(db);
    this.providerKeys = new ProviderKeyRepository(db);
    this.customEndpoints = new CustomEndpointRepository(db);
    this.connections = new ProviderConnectionRepository(db);
    this.runtime = options?.runtime ?? null;
    this.runtimeDefaults = options?.runtimeDefaults ?? { anthropicApiKey: "", runnerUrl: "", runnerSecret: "", deepseekApiKey: "", fireworksApiKey: "", gmicloudApiKey: "", googleApiKey: "", moonshotApiKey: "", openaiApiKey: "", xaiApiKey: "", xiaomiApiKey: "", zaiApiKey: "", localEmbeddingUrl: "", localEmbeddingKey: "" };
  }

  async execute(run: { id: string; userId: string; campaignId: string; sessionId?: string | null; detailsJson?: string | null }, signal?: AbortSignal) {
    const now = new Date().toISOString();
    try {
      const inputs = pipelineInputsForRun(this.messages, run);
      const assertSource = () => inputs.assertCurrent();
      assertSource();
      const campaign = this.campaigns.findById(run.userId, run.campaignId);
      if (!campaign) { this.runs.markFailed(run.id, now, "campaign not found", null); return; }

      const sessionId = run.sessionId;
      if (!sessionId) { this.runs.markFailed(run.id, now, "no session for sysprompt audit", null); return; }

      const allMessages = inputs.readSession(sessionId).filter(m => m.role !== "cold-start");
      // The turns played since the last completed review of this campaign's
      // prompt, in this session, capped from the oldest end.
      const coveredThrough = previousAuditCoverage(this.runs.findLatestCompletedByKindAndCampaign("sysprompt_audit", run.campaignId), sessionId, allMessages);
      const window = syspromptAuditWindow(allMessages, coveredThrough);
      const windowNote = window.dropped > 0
        ? `[${window.dropped} earlier message(s) played since the last review are left out: the window keeps the newest ${SYSPROMPT_AUDIT_WINDOW_MAX_CHARS.toLocaleString("en-US")} characters.]\n\n`
        : "";
      const recentTurns = window.rows.map(m => `[${m.role}]: ${m.content.trim()}`).join("\n\n");
      const windowDetails = {
        sessionId, since: window.since, coveredThroughBefore: coveredThrough,
        fromSortOrder: window.rows[0]?.sortOrder ?? null, throughSortOrder: window.rows.at(-1)?.sortOrder ?? coveredThrough,
        messages: window.rows.length, chars: window.chars, dropped: window.dropped,
      };

      if (!recentTurns.trim()) {
        const doneAt = new Date().toISOString();
        this.runs.markCompleted(run.id, doneAt, coveredThrough == null ? "No messages to audit" : "No turns played since the last review", JSON.stringify({ window: windowDetails }));
        this.runs.updateRun(run.id, { approvedAt: doneAt });
        return;
      }

      const runtime = this.runtime ?? createChatRuntimeForUser(this.providerKeys, this.customEndpoints, this.connections, run.userId, this.runtimeDefaults);
      if (!runtime) { this.runs.markFailed(run.id, now, "no chat runtime available", null); return; }
      // Model is session-scoped (Engine panel → context_overrides.syspromptAuditModel,
      // threaded via detailsJson), no longer the campaign-level pipeline model.
      const details = run.detailsJson ? JSON.parse(run.detailsJson) as { syspromptAuditModel?: string; workerEffort?: string; openaiFastMode?: boolean } : {};
      // An unresolvable syspromptAuditModel dial fails the run loudly.
      const modelId = resolveWorkerModel(this.customEndpoints, run, "sysprompt_audit", "sysprompt audit", details.syspromptAuditModel, getConfiguredDefaultModelId() ?? "claude-opus-4-6-bridge");
      // Engine dial: explicit reasoning effort on effort-ladder models.
      const workerEffort = workerEffortFor(modelId, details.workerEffort);
      const speed = openaiFastModeFor(modelId, details.openaiFastMode);

      // A prompt organized under "## " headings gets back only the sections the update changes; one without them, the
      // whole revised prompt.
      const sectioned = promptSections(stripWizardPcProtectionSections(campaign.systemPrompt)).sections.length > 0;
      const prompt = [
        V4_SYSPROMPT_UPDATE_PROMPT, "",
        sectioned ? V4_SYSPROMPT_UPDATE_OUTPUT_SECTIONS : V4_SYSPROMPT_UPDATE_OUTPUT_WHOLE, "",
        "NON-NEGOTIABLE PLATFORM CONTRACT: Never introduce guidance that contradicts the world-authority norms or the PC-will boundary; never add rules that forbid the narrator from moving the world. The player's choices, words, thoughts, and feelings remain inviolate, while involuntary physical/sensory consequences and world events remain narratable.", "",
        "<current_system_prompt>", campaign.systemPrompt, "</current_system_prompt>", "",
        "<new_transcript_window>", `${windowNote}${recentTurns}`, "</new_transcript_window>",
      ].join("\n");

      // Capture the pre-LLM-call expected version/prompt so the version
      // bump can guard against a concurrent edit (TOCTOU). The LLM rewrite is
      // based on THIS prompt; if the campaign changed underneath us during the
      // long stream, the bump must abort rather than clobber the new edit.
      const expectedVersion = campaign.version;
      const expectedPrompt = campaign.systemPrompt;

      let responseText = "";
      let inputTokens = 0, outputTokens = 0;
      let ended: { outputTruncated: boolean; stopReason: string | null } | null = null;
      this.runs.heartbeat(run.id);
      // Workers' dial convention: the rewrite
      // call now sends the same dials as its own adversarial reviewer and every
      // sibling worker — thinking off with the explicit ladder effort, no cache
      // — instead of thinkingMode "adaptive" at effort "max" with no cacheTtl.
      await withDeadline(WORKER_LLM_DEADLINE_MS, "sysprompt-audit model call", (dl) => withRetry(() => runtime.streamChat({
        modelId,
        messages: [{ role: "user", content: prompt, attachments: [] }],
        temperature: 0,
        thinkingMode: workerThinkingModeFor(modelId, workerEffort),
        thinkingBudget: null,
        effort: workerEffort,
        cacheTtl: "off",
        speed,
        requestId: `sysprompt-audit-${run.id}`,
        signal: dl,
      }, {
        onStart: () => {},
        onDelta: (delta) => { responseText += delta; },
        onReset: () => { responseText = ""; },
        onThinkingDelta: () => {},
        onComplete: (result) => {
          inputTokens = result.usage.inputTokens ?? 0;
          outputTokens = result.usage.outputTokens ?? 0;
          ended = { outputTruncated: result.outputTruncated, stopReason: result.stopReason };
        },
      }), () => { responseText = ""; }, signal), signal);

      // A reply the model declined or cut off is no update, whatever text it holds.
      const doneAt = new Date().toISOString();
      const reject = (reason: string) => {
        this.runs.markFailed(run.id, doneAt, `sysprompt audit rejected — ${reason}`, null);
        this.flagIfStuck(run);
      };
      const endedAs = ended as { outputTruncated: boolean; stopReason: string | null } | null;
      if (endedAs?.stopReason === "refusal") { reject("the model declined the update"); return; }
      if (endedAs?.outputTruncated || endedAs?.stopReason === "max_tokens") { reject("the reply ran out of room before it finished"); return; }

      // A single enclosing fence is stripped before every verdict.
      const unfenced = stripEnclosingFence(responseText);
      const noChanges = isNoChangesResponse(unfenced);
      const noChange = (sectionAKept: boolean) => {
        this.runs.markCompleted(run.id, doneAt, "System prompt audit — no changes needed", JSON.stringify({ noChanges: true, sectionAKept, usage: { modelId, inputTokens, outputTokens }, window: windowDetails }));
        this.runs.updateRun(run.id, { approvedAt: doneAt });
      };
      if (noChanges) { noChange(false); return; }

      // Never save a degenerate response as the system prompt: a reply that is a bridge's or runtime's error text, or a
      // rewrite under half the current prompt's length, fails the run and leaves the live prompt untouched.
      const errorShaped = (text: string) =>
        /\*?\[error:/i.test(text) ||
        /agent stream ended without result event/i.test(text) ||
        /Claude Code (process exited|returned an error)/i.test(text);
      if (errorShaped(unfenced)) { reject("output looks like an error message"); return; }

      // Section A, the player-authority block, is written only by approval and a perspective switch: a rewrite that
      // changed it gets the campaign's own back before any check, so the reviewer and the write see that prompt. A
      // rewrite that renamed the player character there would leave every perspective switch refused.
      // A prompt with sections gets the update's sections in place of the ones under the same headings, Section A
      // excepted; a heading the prompt does not have fails the run with the prompt untouched.
      let candidate: string;
      let sectionAKept: boolean;
      let changedSections: SectionChange[] | null = null;
      if (sectioned) {
        const returnedA = sectionABlock(unfenced);
        sectionAKept = returnedA !== "" && returnedA !== sectionABlock(campaign.systemPrompt);
        if (sectionAKept) this.recordSectionAKept(run);
        const edits = returnedA ? stripWizardPcProtectionSections(unfenced) : unfenced;
        if (returnedA && promptSections(edits).sections.length === 0) { noChange(sectionAKept); return; }
        const splice = spliceSections(campaign.systemPrompt, edits);
        if (!splice.ok) { reject(splice.reason); return; }
        if (splice.changed.length === 0) { noChange(sectionAKept); return; }
        candidate = keepSectionA(campaign.systemPrompt, splice.prompt);
        changedSections = splice.changed;
        if (candidate === campaign.systemPrompt) { noChange(sectionAKept); return; }
      } else {
        candidate = keepSectionA(campaign.systemPrompt, unfenced);
        // A rewrite that comes back as the prompt it started from (Section A put back included) is no change.
        if (candidate === campaign.systemPrompt) { noChange(false); return; }
        sectionAKept = candidate !== unfenced;
        if (sectionAKept) this.recordSectionAKept(run);
      }
      if (errorShaped(candidate)) { reject("output looks like an error message"); return; }
      if (isFenced(candidate)) { reject("output is wrapped in a code fence that could not be stripped cleanly — not a system prompt"); return; }
      if (candidate.length < Math.floor(campaign.systemPrompt.length * 0.5)) {
        reject(`output too short (${candidate.length} chars < 50% of current ${campaign.systemPrompt.length})`);
        return;
      }
      if (candidate.length > CAMPAIGN_SYSTEM_PROMPT_MAX) {
        reject(`output too long (${candidate.length} chars > the ${CAMPAIGN_SYSTEM_PROMPT_MAX} a campaign prompt may hold)`);
        return;
      }

      // Adversarial gate: this worker SELF-APPLIES its
      // rewrite, so a reviewer pass stands between the rewrite and the write.
      // Reject → run fails loudly, live prompt untouched. Unparseable reviewer
      // output = reject (fail-closed — this is a write gate, not a finding).
      const review = await this.adversarialReview(runtime, modelId, workerEffort, speed, run.id, campaign.systemPrompt, candidate, recentTurns, changedSections, signal);
      if (!review.ok) {
        this.runs.markFailed(run.id, new Date().toISOString(), `sysprompt audit rejected by adversarial reviewer — ${review.reason}`, null);
        recordSystemEvent({
          userId: run.userId, source: "sysprompt_audit", severity: "info", campaignId: run.campaignId,
          message: `adversarial reviewer rejected the sysprompt rewrite: ${review.reason}`,
          details: { runId: run.id },
        });
        this.flagIfStuck(run);
        return;
      }

      // Atomic: archive the prior version AND bump the live campaign in one
      // transaction so we can't end up with a version row pointing at the
      // wrong prompt if the second write fails.
      // Guarded against concurrent edits: bumpVersionWithArchive only
      // writes when the campaign is still at expectedVersion. A racing manual
      // edit (or another audit) bumps the version, the guard sees changes===0,
      // and we fail the run instead of overwriting the newer prompt.
      // The run completes in the same transaction as the write: a run canceled while the reviewer answered writes no
      // new version.
      const bumped = this.campaigns.transact(() => {
        assertSource();
        const wrote = this.campaigns.bumpVersionWithArchive(run.userId, run.campaignId, {
        archive: {
          id: createId(), campaignId: campaign.id, userId: run.userId,
          version: expectedVersion, systemPrompt: expectedPrompt,
          createdAt: doneAt, label: null,
        },
        nextSystemPrompt: candidate,
        nextVersion: expectedVersion + 1,
        updatedAt: doneAt,
        expectedVersion,
        expectedPrompt,
        });
        if (!wrote) return false;
        const completed = this.runs.markCompleted(run.id, doneAt, `System prompt updated to v${expectedVersion + 1}`, JSON.stringify({ noChanges: false, sectionAKept, ...(changedSections ? { changedSections: changedSections.map((change) => change.heading) } : {}), usage: { modelId, inputTokens, outputTokens }, window: windowDetails }));
        if (!completed) throw new DOMException("sysprompt audit canceled before its write committed", "AbortError");
        return true;
      });
      if (!bumped) {
        this.runs.markFailed(run.id, doneAt, "sysprompt audit aborted — campaign edited concurrently", null);
        return;
      }
      this.runs.updateRun(run.id, { approvedAt: doneAt });
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        this.runs.markCanceled(run.id, new Date().toISOString(), "pipeline run canceled", null);
        return;
      }
      this.runs.markFailed(run.id, new Date().toISOString(), error instanceof Error ? error.message : "sysprompt audit failed", null);
    }
  }

  /** Three rejected rewrites in a row (by the reviewer, the splice or a guard) mean the audit is effectively disabled
   *  for the campaign: say so instead of failing quietly forever. */
  private flagIfStuck(run: { id: string; userId: string; campaignId: string }) {
    const recent = this.runs.listForCampaign(run.userId, run.campaignId)
      .filter((r) => r.kind === "sysprompt_audit")
      .sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1))
      .slice(0, 3);
    if (recent.length === 3 && recent.every((r) => r.status === "failed" && (r.error ?? "").startsWith("sysprompt audit rejected"))) {
      recordSystemEvent({
        userId: run.userId, source: "sysprompt_audit", severity: "error", campaignId: run.campaignId,
        message: "sysprompt audit is STUCK — 3 consecutive rejected rewrites; the auto path is effectively disabled for this campaign",
        details: { runId: run.id },
      });
    }
  }

  private recordSectionAKept(run: { id: string; userId: string; campaignId: string }) {
    recordSystemEvent({
      userId: run.userId, source: "sysprompt_audit", severity: "info", campaignId: run.campaignId,
      message: "the sysprompt audit's rewrite changed Section A, so the campaign's own Section A was kept",
      details: { runId: run.id },
    });
  }

  private async adversarialReview(runtime: ChatRuntime, modelId: string, workerEffort: ReturnType<typeof workerEffortFor>, speed: "fast" | undefined, runId: string, current: string, candidate: string, recentTurns: string, changedSections: SectionChange[] | null, signal?: AbortSignal): Promise<{ ok: boolean; reason: string }> {
    const describe = (change: SectionChange) => `${change.heading}: ${change.before.toLocaleString("en-US")} → ${change.after.toLocaleString("en-US")} characters${change.droppedSubheadings.length ? `; its new text drops ${change.droppedSubheadings.join(", ")}` : ""}`;
    const changed = changedSections ? `<changed_sections>\n${changedSections.map(describe).join("\n")}\n</changed_sections>\n\n` : "";
    const user = `${changed}<current_system_prompt>\n${current}\n</current_system_prompt>\n\n<proposed_rewrite>\n${candidate}\n</proposed_rewrite>\n\n<recent_turns>\n${recentTurns}\n</recent_turns>`;
    let text = "";
    this.runs.heartbeat(runId);
    await withDeadline(WORKER_LLM_DEADLINE_MS, "sysprompt adversarial review call", (dl) => withRetry(() => runtime.streamChat({
      modelId, systemPrompt: SYSPROMPT_REVIEW_SYSTEM,
      messages: [{ role: "user", content: user, attachments: [] }],
      temperature: 0, thinkingMode: workerThinkingModeFor(modelId, workerEffort), thinkingBudget: null, effort: workerEffort, cacheTtl: "off", speed,
      requestId: `sysprompt-audit-${runId}-review`, signal: dl,
    }, { onStart: () => {}, onDelta: (d) => { text += d; }, onReset: () => { text = ""; }, onThinkingDelta: () => {}, onComplete: () => {} }), () => { text = ""; }, signal), signal);
    const parsed = parseFirstJson<{ ok?: boolean; reason?: string }>(text, "{");
    if (typeof parsed?.ok !== "boolean") return { ok: false, reason: "reviewer output unparseable" };
    return { ok: parsed.ok, reason: parsed.reason ? String(parsed.reason) : parsed.ok ? "" : "rejected" };
  }
}
