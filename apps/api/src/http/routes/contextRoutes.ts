import { DEFAULT_EMBEDDING_MODEL, getChatModel } from "@tracyhill-rp/model-catalog";
import { Router } from "express";

import { contextPreviewRequestSchema, contextPreviewResponseSchema, embeddingRebuildRequestSchema, lorebookEmbeddingStatusSchema, promptFragmentsResponseSchema } from "@tracyhill-rp/contracts";
import { composerTranscript } from "../../domain/chat/chatService";
import { listPromptFragments } from "../../domain/chat/promptFragments";
import { OPENING_SCENE_ROLE } from "../../domain/chat/openingScene";
import { normalizePresentNames } from "../../domain/chat/sceneParser";

import type { ContextEngine } from "../../domain/context/contextEngine";
import type { EmbeddingService } from "../../domain/context/embeddingService";
import type { LorebookRepository } from "../../domain/context/lorebookRepository";
import type { UserRepository } from "../../domain/users/userRepository";
import type { SessionRepository } from "../../domain/workspace/sessionRepository";
import type { CampaignRepository } from "../../domain/campaigns/campaignRepository";
import type { MessageRepository } from "../../domain/chat/messageRepository";
import type { CustomEndpointRepository } from "../../domain/providerKeys/customEndpointRepository";
import { resolveChatModelConfig } from "../../domain/providerKeys/chatModelConfig";
import type { ApiJobs } from "../../domain/jobs/apiJobs";
import { HttpError } from "../../lib/httpError";
import { describeIssues } from "../describeIssues";
import { idempotencyKeyOf, sendJob } from "../jobResponses";
import { createRequireAuth } from "../middleware/requireAuth";

/**
 * A rebuild's deadline: ten minutes, and two more per batch of 32 entries (a batch's call has 60 s, and a failed batch
 * is retried entry by entry until three fail in a row).
 */
export function embeddingDeadlineMs(entries: number): number {
  return (10 + 2 * Math.ceil(entries / 32)) * 60_000;
}

export function createContextRoutes(deps: {
  contextEngine: ContextEngine;
  embeddingService: EmbeddingService;
  lorebook: LorebookRepository;
  users: UserRepository;
  sessions: SessionRepository;
  campaigns: CampaignRepository;
  messages: MessageRepository;
  customEndpoints: CustomEndpointRepository;
  jobs: ApiJobs;
}) {
  const router = Router();
  router.use(createRequireAuth(deps.users));

  // Per-turn context preview (dry run)
  router.post("/sessions/:sessionId/preview", async (req, res, next) => {
    try {
      const parsed = contextPreviewRequestSchema.safeParse(req.body);
      // Both refusals here name the field and the reason after the old prefix.
      if (!parsed.success) { res.status(400).json({ error: `invalid preview request: ${describeIssues(parsed.error)}` }); return; }
      const userId = req.session.userId!;
      const session = deps.sessions.findActiveById(userId, String(req.params.sessionId));
      if (!session?.campaignId) { res.status(404).json({ error: "session not found or not a campaign session" }); return; }
      const campaign = deps.campaigns.findById(userId, session.campaignId);
      if (!campaign) { res.status(404).json({ error: "campaign not found" }); return; }
      // The live turn's history, built the same way: the opening scene is turn 0 and stays out of the engine's history
      // and so out of its turn count; the engine scans it on its own while the scan window reaches it.
      const transcript = deps.messages.listForSession(userId, session.id);
      const history = transcript
        .filter(m => m.role !== OPENING_SCENE_ROLE)
        .map(m => ({ role: m.role, content: m.content }));
      const openingScene = transcript.find(m => m.role === OPENING_SCENE_ROLE)?.content ?? null;
      // Live-turn parity: the same two lists chatService
      // passes. The aware list drives the scene-present guarantee, the budget
      // subtraction for guaranteed entries and knownBy routing; the
      // present-unaware list adds its cores to the guarantee (never as knowers).
      // Both go through normalizePresentNames as on the live turn (the raw list
      // missed "O’Brien" against a core named "O'Brien"); the unaware list drops
      // anyone also aware. Only these two lists are read: never NOT PRESENT or
      // the campaign roster.
      const nameList = (raw: string | null | undefined): string[] => {
        try { const v = JSON.parse(raw || "[]"); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; }
      };
      const presentCharacters = normalizePresentNames(nameList(session.scenePresent));
      const presentUnawareCharacters = normalizePresentNames(nameList(session.scenePresentUnaware))
        .filter((name) => !presentCharacters.includes(name));
      const result = await deps.contextEngine.assembleForTurn({
        userId,
        session: { id: session.id, contextOverridesJson: session.contextOverridesJson },
        campaign: { id: campaign.id },
        history,
        openingScene,
        userTurnText: parsed.data.prompt,
        // Defaults true (preview never mutates). dryRun:false only adds the two
        // events a dry run skips (retrieval starvation, a stale Thread Index);
        // this route never commits activation state either way.
        dryRun: parsed.data.dryRun,
        presentCharacters,
        presentUnawareCharacters,
        // `network: false` skips HyDE, the query embedding and the researcher, so
        // a measurement costs no paid call. Absent means true.
        network: parsed.data.network ?? true,
      });
      // Validated against the shared contract so the hand-built shape cannot
      // drift from what a client parses (the response schema was never used).
      res.json(contextPreviewResponseSchema.parse({
        entries: result.preview,
        totalTokens: result.debug.totalTokens,
        budgetTokens: deps.contextEngine.resolveSettings(session).retrievalBudgetTokens,
        debug: result.debug,
        // Degradation notes — the inspection surface could not show the very
        // signal it exists to inspect.
        notes: result.notes,
      }));
    } catch (error) { next(error); }
  });

  // What the engine injects for this session, in wire order (the Engine dialog's
  // "Injected text" viewer, 2026-09-24). Read-only; built by the live turn's own
  // builders so it cannot drift from the wire.
  router.get("/sessions/:sessionId/prompt-fragments", (req, res, next) => {
    try {
      const userId = req.session.userId!;
      const session = deps.sessions.findActiveById(userId, String(req.params.sessionId));
      if (!session?.campaignId) { res.status(404).json({ error: "session not found or not a campaign session" }); return; }
      const campaign = deps.campaigns.findById(userId, session.campaignId);
      if (!campaign) { res.status(404).json({ error: "campaign not found" }); return; }
      const modelId = typeof req.query.modelId === "string" && req.query.modelId ? req.query.modelId : null;
      const model = modelId ? { id: modelId, provider: getChatModel(modelId)?.provider ?? "custom" } : null;
      const settings = deps.contextEngine.resolveSettings(session);
      const antiRepetitionJson = (campaign as { antiRepetitionJson?: string | null }).antiRepetitionJson ?? null;
      // Whether the next turn's transcript starts at the opening scene, from the live turn's own window over the
      // session's messages and the next user message (its text does not move the window start).
      const rows = deps.messages.listForSession(userId, session.id);
      const openingPresent = rows[0]?.role === OPENING_SCENE_ROLE;
      const composer = openingPresent ? resolveChatModelConfig(deps.customEndpoints, userId, modelId ?? session.modelId) : null;
      const leadsNextTurn = composer
        ? composerTranscript([...rows, { role: "user", content: "" }], { isCampaignSession: true, campaign: { systemPrompt: campaign.systemPrompt, antiRepetitionJson }, contextSettings: settings, model: composer })[0]?.role === OPENING_SCENE_ROLE
        : false;
      res.json(promptFragmentsResponseSchema.parse({
        fragments: listPromptFragments({
          settings,
          model,
          campaignPrompt: campaign.systemPrompt ?? null,
          antiRepetitionJson,
          openingScene: { present: openingPresent, leadsNextTurn },
        }),
      }));
    } catch (error) { next(error); }
  });

  // Embedding rebuild, as a job (202): every enabled entry of the campaign (only the stale ones with staleOnly), with
  // its count as the job's progress. A page that opens again finds it (GET /api/jobs?kind=embeddings&campaignId=).
  router.post("/embeddings/rebuild-jobs", async (req, res, next) => {
    try {
      const parsed = embeddingRebuildRequestSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: `invalid rebuild request: ${describeIssues(parsed.error)}` }); return; }
      const userId = req.session.userId!;
      const target = { campaignId: parsed.data.campaignId, model: parsed.data.model };
      const key = idempotencyKeyOf(req);
      const earlier = deps.jobs.existing(userId, "embeddings", key, target);
      if (earlier) { await sendJob(res, deps.jobs, userId, earlier); return; }
      if (!deps.campaigns.findById(userId, target.campaignId)) throw new HttpError(404, "campaign not found");
      const entries = deps.lorebook.listEnabledForCampaign(userId, target.campaignId);
      const toIndex = entries.map(e => ({ id: e.id, userId: e.userId, content: e.content }));
      const job = deps.jobs.start({
        userId, kind: "embeddings", target, idempotencyKey: key, stage: "Embedding the lorebook",
        deadlineMs: embeddingDeadlineMs(toIndex.length),
        run: async ({ signal, progress }) => {
          const indexed = await deps.embeddingService.indexEntries(toIndex, target.model, { staleOnly: parsed.data.staleOnly, signal, onProgress: progress });
          return { indexed, total: entries.length };
        },
      });
      await sendJob(res, deps.jobs, userId, job);
    } catch (error) { next(error); }
  });

  // Embedding status. The repository counts `total`; the contract and the
  // clients read `totalEntries`. Parsed through the contract so the shape
  // cannot drift from what the clients read.
  router.get("/embeddings/status", (req, res, next) => {
    try {
      const userId = req.session.userId!;
      const campaignIdRaw = req.query.campaignId;
      if (typeof campaignIdRaw !== "string" || !campaignIdRaw) { res.status(400).json({ error: "campaignId required" }); return; }
      const campaignId = campaignIdRaw;
      const model = String(req.query.model || DEFAULT_EMBEDDING_MODEL);
      const { total, indexed, stale, missing } = deps.embeddingService.getStatus(userId, campaignId, model);
      res.json(lorebookEmbeddingStatusSchema.parse({ totalEntries: total, indexed, stale, missing, model }));
    } catch (error) { next(error); }
  });

  return router;
}
