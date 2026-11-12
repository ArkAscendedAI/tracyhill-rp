import { Router } from "express";
import type { RequestHandler } from "express";

import {
  PANEL_UPLOAD_MAX_BYTES,
  base64DecodedBytes,
  claudeCodeAnswerRequestSchema,
  claudeCodeAttachmentExpiredResponseSchema,
  claudeCodeMemoryConflictResponseSchema,
  claudeCodeForkRequestSchema,
  claudeCodeMemoryWriteRequestSchema,
  claudeCodeModeRequestSchema,
  claudeCodePatchRequestSchema,
  claudeCodeRejectPlanRequestSchema,
  claudeCodeRewindRequestSchema,
  claudeCodeSendRequestSchema,
  claudeCodeUploadRequestSchema,
  kimiServingProbeRequestSchema,
  kimiServingSetRequestSchema,
} from "@tracyhill-rp/contracts";

import type { AuditService } from "../../domain/audit/auditService";
import type { ClaudeCodeBridge, ClaudeCodePanel } from "../../domain/claudeCode/claudeCodeBridgeService";
import { writeSseErrorFrame } from "../../domain/claudeCode/claudeCodeBridgeService";
import { upstreamBodyOf, upstreamStatusOf } from "../../domain/codingAgent/codingAgentClient";
import { getAuditContext } from "../auditContext";
import type { UserRepository } from "../../domain/users/userRepository";
import { createRequireAuth } from "../middleware/requireAuth";

// The routes of the Claude Code panel and of the Kimi panel, its profile on the same engine. Each panel is audited and
// labelled as itself.
export function createClaudeCodeRoutes(claudeCode: ClaudeCodeBridge, audit: AuditService, requireAdmin: RequestHandler, users: UserRepository, options?: { panel?: ClaudeCodePanel }) {
  const router = Router();
  router.use(createRequireAuth(users), requireAdmin);
  const panel = options?.panel ?? "claude-code";
  const label = panel === "kimi" ? "Kimi" : "Claude Code";
  const action = (name: string) => `${panel === "kimi" ? "kimi_code" : "claude_code"}.${name}`;
  const target = (kind: "session" | "upload" | "memory") => `${panel === "kimi" ? "kimi-code" : "claude-code"}-${kind}`;

  // Serving control is mounted for the Kimi panel only (its engine swaps wire
  // identity between the Moonshot API and the Kimi For Coding subscription).
  if (panel === "kimi") {
    router.get("/serving", async (_req, res) => {
      try {
        res.json(await claudeCode.servingInfo());
      } catch (error) {
        res.status(503).json({ error: error instanceof Error ? error.message : "Serving info unavailable" });
      }
    });

    router.post("/serving/probe", async (req, res) => {
      try {
        const { mode } = kimiServingProbeRequestSchema.parse(req.body);
        res.json(await claudeCode.servingProbe(mode));
      } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Serving probe failed" });
      }
    });

    router.post("/sessions/:sessionId/serving", async (req, res) => {
      try {
        const { mode } = kimiServingSetRequestSchema.parse(req.body);
        const response = await claudeCode.setServing(req.params.sessionId, mode);
        audit.record({
          ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
          action: action("serving_set"),
          metadata: { sessionId: req.params.sessionId, mode },
        });
        res.json(response);
      } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Serving change failed" });
      }
    });
  }

  router.post("/upload", async (req, res) => {
    try {
      const payload = claudeCodeUploadRequestSchema.parse(req.body);
      // Same ceiling the agent enforces on the decoded bytes — reject here with
      // a clear 413 instead of proxying a 20 MB+ body just to be refused
      // (the body-parser mount for these routes lives in createApp).
      if (base64DecodedBytes(payload.data) > PANEL_UPLOAD_MAX_BYTES) {
        res.status(413).json({ error: `Upload exceeds ${PANEL_UPLOAD_MAX_BYTES / (1024 * 1024)} MB` });
        return;
      }
      const response = await claudeCode.upload(payload);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("upload"), targetId: response.path }),
        action: action("uploaded"),
        metadata: { name: response.name, path: response.path },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Upload failed" });
    }
  });

  router.post("/send", async (req, res) => {
    try {
      const payload = claudeCodeSendRequestSchema.parse(req.body);
      const response = await claudeCode.send(payload);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: payload.sessionId ?? "new-session" }),
        action: action("sent"),
        metadata: {
          sessionId: payload.sessionId ?? null,
          promptLength: payload.prompt?.length ?? 0,
          fileCount: payload.files?.length ?? 0,
          queryKey: response.queryKey,
        },
      });
      res.json(response);
    } catch (error) {
      // An attachment whose upload is gone: the body names the attachments, so the client can drop them and keep the draft.
      const expired = upstreamStatusOf(error) === 400 ? claudeCodeAttachmentExpiredResponseSchema.safeParse(upstreamBodyOf(error)) : null;
      if (expired?.success) { res.status(400).json(expired.data); return; }
      res.status(400).json({ error: error instanceof Error ? error.message : `${label} bridge unavailable` });
    }
  });

  router.get("/sessions", async (_req, res) => {
    try {
      res.json(await claudeCode.listSessions());
    } catch (error) {
      res.status(503).json({ error: error instanceof Error ? error.message : `${label} bridge unavailable` });
    }
  });

  router.get("/sessions/:sessionId/messages", async (req, res) => {
    try {
      res.json(await claudeCode.getMessages(req.params.sessionId));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : `Unable to load ${label} session messages` });
    }
  });

  router.get("/sessions/:sessionId/stream", async (req, res) => {
    try {
      const after = Number.parseInt(String(req.query.after ?? "-1"), 10);
      await claudeCode.stream(req.params.sessionId, Number.isNaN(after) ? -1 : after, res);
    } catch (error) {
      const message = error instanceof Error ? error.message : `${label} bridge unavailable`;
      if (!res.headersSent) res.status(502).json({ error: message });
      // Headers already out: the relay normally settles every failure itself,
      // but never let an unexpected throw end an SSE stream silently — the
      // panel keys end-of-turn on a frame, not on the socket.
      else try { writeSseErrorFrame(res, message, null); } catch {}
    }
  });

  router.get("/sessions/:sessionId/status", async (req, res) => {
    try {
      res.json(await claudeCode.getStatus(req.params.sessionId));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : `Unable to load ${label} status` });
    }
  });

  router.post("/sessions/:sessionId/interrupt", async (req, res) => {
    try {
      const response = await claudeCode.interrupt(req.params.sessionId);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("interrupted"),
        metadata: { sessionId: req.params.sessionId },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : `Unable to interrupt ${label} session` });
    }
  });

  router.delete("/sessions/:sessionId", async (req, res) => {
    try {
      const response = await claudeCode.deleteSession(req.params.sessionId);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("deleted"),
        metadata: { sessionId: req.params.sessionId },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : `Unable to delete ${label} session` });
    }
  });

  router.patch("/sessions/:sessionId", async (req, res) => {
    try {
      const payload = claudeCodePatchRequestSchema.parse(req.body);
      const response = await claudeCode.patchSession(req.params.sessionId, payload);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("patched"),
        metadata: { sessionId: req.params.sessionId, ...payload },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Unable to update session" });
    }
  });

  router.get("/sessions/:sessionId/export", async (req, res) => {
    try {
      await claudeCode.exportSession(req.params.sessionId, res);
    } catch (error) {
      if (!res.headersSent) res.status(400).json({ error: error instanceof Error ? error.message : "Export failed" });
      else try { res.end(); } catch {}
    }
  });

  router.get("/fs/tree", async (req, res) => {
    try {
      const path = typeof req.query.path === "string" ? req.query.path : undefined;
      res.json(await claudeCode.fsTree(path));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Filesystem unavailable" });
    }
  });

  router.post("/sessions/:sessionId/answer", async (req, res) => {
    try {
      const payload = claudeCodeAnswerRequestSchema.parse(req.body);
      const response = await claudeCode.answer(req.params.sessionId, payload);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("answered"),
        metadata: { sessionId: req.params.sessionId, questionId: payload.questionId },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Unable to post answer" });
    }
  });

  router.get("/sessions/:sessionId/doctor", async (req, res) => {
    try {
      res.json(await claudeCode.doctor(req.params.sessionId));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Doctor unavailable" });
    }
  });

  router.get("/memory", async (_req, res) => {
    try {
      res.json(await claudeCode.memoryList());
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Memory list failed" });
    }
  });

  router.get("/memory/read", async (req, res) => {
    try {
      const path = typeof req.query.path === "string" ? req.query.path : "";
      res.json(await claudeCode.memoryRead(path));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Memory read failed" });
    }
  });

  router.put("/memory/write", async (req, res) => {
    try {
      const payload = claudeCodeMemoryWriteRequestSchema.parse(req.body);
      const response = await claudeCode.memoryWrite(payload);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("memory"), targetId: payload.path }),
        action: action("memory_wrote"),
        metadata: { path: payload.path, size: payload.content.length },
      });
      res.json(response);
    } catch (error) {
      // The file changed since the client read it: the body carries its current hash and text.
      const conflict = upstreamStatusOf(error) === 409 ? claudeCodeMemoryConflictResponseSchema.safeParse(upstreamBodyOf(error)) : null;
      if (conflict?.success) { res.status(409).json(conflict.data); return; }
      res.status(400).json({ error: error instanceof Error ? error.message : "Memory write failed" });
    }
  });

  router.post("/sessions/:sessionId/rewind", async (req, res) => {
    try {
      const payload = claudeCodeRewindRequestSchema.parse(req.body);
      const response = await claudeCode.rewind(req.params.sessionId, payload);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("rewound"),
        metadata: { sessionId: req.params.sessionId, userMessageId: payload.userMessageId, dryRun: !!payload.dryRun },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Rewind failed" });
    }
  });

  // ── v2 control surface ──

  router.post("/sessions/:sessionId/mode", async (req, res) => {
    try {
      const payload = claudeCodeModeRequestSchema.parse(req.body);
      const response = await claudeCode.setMode(req.params.sessionId, payload);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("mode_set"),
        metadata: { sessionId: req.params.sessionId, ...payload },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Mode change failed" });
    }
  });

  router.post("/sessions/:sessionId/approve-plan", async (req, res) => {
    try {
      const response = await claudeCode.approvePlan(req.params.sessionId);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("plan_approved"),
        metadata: { sessionId: req.params.sessionId },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Approve-plan failed" });
    }
  });

  router.post("/sessions/:sessionId/reject-plan", async (req, res) => {
    try {
      const payload = claudeCodeRejectPlanRequestSchema.parse(req.body ?? {});
      const response = await claudeCode.rejectPlan(req.params.sessionId, payload);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("plan_rejected"),
        metadata: { sessionId: req.params.sessionId },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Reject-plan failed" });
    }
  });

  router.get("/sessions/:sessionId/context", async (req, res) => {
    try {
      res.json(await claudeCode.context(req.params.sessionId));
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : "No context data" });
    }
  });

  router.post("/sessions/:sessionId/compact", async (req, res) => {
    try {
      const response = await claudeCode.compact(req.params.sessionId);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("compacted"),
        metadata: { sessionId: req.params.sessionId },
      });
      res.json(response);
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : "Compact failed" });
    }
  });

  router.post("/sessions/:sessionId/fork", async (req, res) => {
    try {
      const payload = claudeCodeForkRequestSchema.parse(req.body ?? {});
      const response = await claudeCode.fork(req.params.sessionId, payload);
      audit.record({
        ...getAuditContext(req, res, { targetType: target("session"), targetId: req.params.sessionId }),
        action: action("forked"),
        metadata: { sessionId: req.params.sessionId, forkId: response.sessionId },
      });
      res.json(response);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Fork failed" });
    }
  });

  router.get("/commands", async (_req, res) => {
    try {
      res.json(await claudeCode.commands());
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : "Commands unavailable" });
    }
  });

  router.get("/sessions/:sessionId/commands", async (req, res) => {
    try {
      res.json(await claudeCode.commands(req.params.sessionId));
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : "Commands unavailable" });
    }
  });

  return router;
}
