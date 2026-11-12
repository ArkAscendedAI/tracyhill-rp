import { forkSession } from "@anthropic-ai/claude-agent-sdk";

import { DEFAULT_CWD, sdkVersion } from "../config.js";
import { readBody, json } from "../guards.js";
import { findQuery } from "../state.js";
import { loadManifest, updateManifest } from "../manifest.js";
import { normalizeMode, researchAllowedList, sdkPermissionModeFor } from "../modes.js";
import { closeInput, enqueueUserMessage, makeUserMessage } from "../runQuery.js";
import { DEFAULT_SERVING, normalizeServingMode, resolveServing, servingModes } from "../kimi.js";

// ── /answer — resolve an AskUserQuestion + persist the answered state ────────
export async function handleAnswer(req, res, sessionId) {
  const body = await readBody(req);
  const { questionId, answers } = body;
  if (!questionId) return json(res, 400, { error: "questionId required" });
  const found = findQuery(sessionId);
  if (!found) return json(res, 404, { error: "session not found" });
  const resolver = found.session.pendingQuestions?.get(questionId);
  if (!resolver) return json(res, 404, { error: "no pending question with that id" });
  resolver(answers || {});
  found.session.pendingQuestions.delete(questionId);
  // The replay-bug fix: persist the answered state so a reloaded session
  // renders the question as answered instead of re-presenting the live card.
  found.session.pushEventRef?.("question_answered", { id: questionId, answers: answers || {} });
  json(res, 200, { ok: true });
}

// ── /rewind — file checkpoint restore ────────────────────────────────────────
export async function handleRewind(req, res, sessionId) {
  const body = await readBody(req);
  const { userMessageId, dryRun } = body;
  if (!userMessageId) return json(res, 400, { error: "userMessageId required" });
  const found = findQuery(sessionId);
  if (!found?.session.queryHandle) return json(res, 404, { error: "no active query with checkpointing" });
  try {
    const result = await found.session.queryHandle.rewindFiles(userMessageId, { dryRun: !!dryRun });
    found.session.pushEventRef?.("rewind", { userMessageId, dryRun: !!dryRun, ...result });
    json(res, 200, result);
  } catch (e) {
    json(res, 400, { error: e.message });
  }
}

// ── /mode — live binary-mode + researchBash switching ───────────────────────
export async function handleMode(req, res, sessionId) {
  const body = await readBody(req);
  const found = findQuery(sessionId);
  if (!found) return json(res, 404, { error: "session not found" });
  const session = found.session;
  const mode = body.mode !== undefined ? normalizeMode(body.mode) : session.mode;
  const researchBash = body.researchBash !== undefined ? !!body.researchBash : session.researchBash;

  const modeChanged = mode !== session.mode;
  const bashChanged = researchBash !== session.researchBash;
  session.researchBash = researchBash;

  if (modeChanged) {
    session.mode = mode;
    if (session.queryHandle && session.status === "running") {
      try { await session.queryHandle.setPermissionMode(sdkPermissionModeFor(mode)); }
      catch (e) { return json(res, 400, { error: `setPermissionMode failed: ${e.message}` }); }
    }
    session.pushEventRef?.("mode_change", { mode, reason: body.reason || "Switched by user", model_initiated: false });
  } else if (bashChanged) {
    session.pushEventRef?.("mode_change", { mode, reason: researchBash ? "Shell access enabled" : "Shell access disabled", model_initiated: false, researchBash });
  }
  updateManifest(session.resolvedSessionId || sessionId, { mode });
  json(res, 200, { ok: true, mode, researchBash });
}

// ── /approve-plan + /reject-plan — native ExitPlanMode round-trip ────────────
export async function handleApprovePlan(req, res, sessionId) {
  const found = findQuery(sessionId);
  if (!found) return json(res, 404, { error: "session not found" });
  const session = found.session;
  const pending = session.pendingPlan;
  if (!pending) return json(res, 404, { error: "no plan awaiting approval" });
  try {
    // Flip to Full Execution first so the turn continues unrestricted, then
    // release the held ExitPlanMode call.
    if (session.queryHandle) await session.queryHandle.setPermissionMode("bypassPermissions");
    session.mode = "execute";
    session.pushEventRef?.("plan_approved", { id: pending.id });
    session.pushEventRef?.("mode_change", { mode: "execute", reason: "Plan approved", model_initiated: false });
    updateManifest(session.resolvedSessionId || sessionId, { mode: "execute" });
    pending.resolve({ behavior: "allow", updatedInput: pending.input });
    json(res, 200, { ok: true, mode: "execute" });
  } catch (e) {
    // Never leave the ExitPlanMode promise hanging — release it so the turn
    // can end even if the mode switch failed.
    try { pending.resolve({ behavior: "deny", message: `Approval failed: ${e.message}` }); } catch {}
    json(res, 400, { error: e.message });
  }
}

export async function handleRejectPlan(req, res, sessionId) {
  const body = await readBody(req);
  const found = findQuery(sessionId);
  if (!found) return json(res, 404, { error: "session not found" });
  const session = found.session;
  const pending = session.pendingPlan;
  if (!pending) return json(res, 404, { error: "no plan awaiting approval" });
  const feedback = typeof body.feedback === "string" && body.feedback.trim() ? body.feedback.trim() : null;
  session.pushEventRef?.("plan_rejected", { id: pending.id, feedback });
  pending.resolve({ behavior: "deny", message: feedback || "Plan rejected — revise the plan and present it again." });
  json(res, 200, { ok: true });
}

// Deprecated v1 alias: /execute-plan behaves like approve-plan when a plan is
// pending; otherwise falls back to the closest v2 equivalent (mode switch +
// queued instruction) so old panel builds keep working during cutover.
export async function handleExecutePlan(req, res, sessionId) {
  const found = findQuery(sessionId);
  if (!found?.session) return json(res, 404, { error: "no active query" });
  const session = found.session;
  if (session.pendingPlan) return handleApprovePlan(req, res, sessionId);
  try {
    if (session.queryHandle && session.status === "running") {
      await session.queryHandle.setPermissionMode("bypassPermissions");
      session.mode = "execute";
      session.pushEventRef?.("mode_change", { mode: "execute", reason: "User approved plan for execution", model_initiated: false });
      session.turnStatus = "running";
      enqueueUserMessage(session, makeUserMessage("Now execute the plan you just outlined.", session.resolvedSessionId));
      session.pushEventRef?.("user", { content: "Now execute the plan you just outlined.", queued: false });
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "no active query" });
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
}

// ── /context — real context usage for the meter ──────────────────────────────
export async function handleContext(req, res, sessionId) {
  const found = findQuery(sessionId);
  if (!found) return json(res, 404, { error: "session not found" });
  const session = found.session;
  if (session.queryHandle && session.status === "running") {
    try {
      const usage = await session.queryHandle.getContextUsage();
      const trimmed = {
        totalTokens: usage.totalTokens, maxTokens: usage.maxTokens, percentage: usage.percentage,
        model: usage.model,
        categories: (usage.categories || []).map((c) => ({ name: c.name, tokens: c.tokens, color: c.color })),
        memoryFiles: (usage.memoryFiles || []).slice(0, 50),
        mcpTools: (usage.mcpTools || []).slice(0, 50),
        live: true,
      };
      session.lastContextUsage = trimmed;
      return json(res, 200, trimmed);
    } catch { /* fall through to snapshot */ }
  }
  if (session.lastContextUsage) return json(res, 200, { ...session.lastContextUsage, live: false });
  return json(res, 404, { error: "no context data yet" });
}

// ── /compact — slash pass-through ────────────────────────────────────────────
export async function handleCompact(req, res, sessionId) {
  const found = findQuery(sessionId);
  if (!found?.session.queryHandle || found.session.status !== "running" || found.session.inputClosed) {
    return json(res, 409, { error: "session not live — send a message first, then compact" });
  }
  const session = found.session;
  session.turnStatus = "running";
  session.pushEventRef?.("user", { content: "/compact", queued: false, control: true });
  enqueueUserMessage(session, makeUserMessage("/compact", session.resolvedSessionId));
  json(res, 200, { ok: true });
}

// ── /model — live model switch ───────────────────────────────────────────────
export async function handleModel(req, res, sessionId, panel = "claude-code") {
  const body = await readBody(req);
  // Kimi's wire model is owned by the serving mode (kimi-k3 / k3); swap serving
  // via POST /sessions/:id/serving instead.
  if (panel === "kimi") return json(res, 400, { error: "The model is fixed by the serving mode on this service — swap serving (API ⇄ Subscription) instead" });
  const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : null;
  if (!model) return json(res, 400, { error: "model required" });
  const found = findQuery(sessionId);
  if (!found) return json(res, 404, { error: "session not found" });
  const session = found.session;
  if (session.queryHandle && session.status === "running") {
    try { await session.queryHandle.setModel(model); }
    catch (e) { return json(res, 400, { error: `setModel failed: ${e.message}` }); }
  }
  session.model = model;
  updateManifest(session.resolvedSessionId || sessionId, { model });
  session.pushEventRef?.("model_change", { model });
  json(res, 200, { ok: true, model });
}

// ── /fork — branch the conversation ──────────────────────────────────────────
export async function handleFork(req, res, sessionId) {
  const body = await readBody(req);
  try {
    const opts = {};
    if (typeof body.upToMessageId === "string") opts.upToMessageId = body.upToMessageId;
    if (typeof body.title === "string") opts.title = body.title;
    const result = await forkSession(sessionId, opts);
    const src = loadManifest()[sessionId] || {};
    updateManifest(result.sessionId, {
      title: body.title || (src.title ? `${src.title} (fork)` : null) || undefined,
      lastPrompt: src.lastPrompt, cwd: src.cwd, source: src.source || null,
      model: src.model || null, mode: src.mode || null,
      ...(src.panel === "kimi" ? { panel: "kimi", servingMode: src.servingMode || null } : {}),
      createdAt: new Date().toISOString(),
    });
    json(res, 200, { sessionId: result.sessionId });
  } catch (e) {
    json(res, 400, { error: e.message });
  }
}

// ── /tasks — background task list ────────────────────────────────────────────
export function handleTasks(req, res, sessionId) {
  const found = findQuery(sessionId);
  if (!found) return json(res, 404, { error: "session not found" });
  json(res, 200, { tasks: [...found.session.tasks.values()] });
}

// ── /mcp + toggle/reconnect ──────────────────────────────────────────────────
export async function handleMcp(req, res, sessionId) {
  const found = findQuery(sessionId);
  if (!found) return json(res, 404, { error: "session not found" });
  const session = found.session;
  if (session.queryHandle && session.status === "running") {
    try { return json(res, 200, { servers: await session.queryHandle.mcpServerStatus(), live: true }); } catch {}
  }
  json(res, 200, { servers: session.initInfo?.mcpServers || [], live: false });
}

export async function handleMcpAction(req, res, sessionId, serverName, action) {
  const found = findQuery(sessionId);
  if (!found?.session.queryHandle || found.session.status !== "running") return json(res, 409, { error: "session not live" });
  try {
    if (action === "reconnect") await found.session.queryHandle.reconnectMcpServer(serverName);
    else {
      const body = await readBody(req);
      await found.session.queryHandle.toggleMcpServer(serverName, body.enabled !== false);
    }
    json(res, 200, { ok: true });
  } catch (e) {
    json(res, 400, { error: e.message });
  }
}

// ── /commands — slash commands + skills for the composer menu ────────────────
export async function handleCommands(req, res, sessionId) {
  const found = sessionId ? findQuery(sessionId) : null;
  const session = found?.session;
  if (session?.queryHandle && session.status === "running") {
    try {
      const commands = await session.queryHandle.supportedCommands();
      return json(res, 200, {
        commands: commands.map((c) => ({ name: c.name, description: c.description || null, argumentHint: c.argumentHint || c["argument-hint"] || null })),
        skills: session.initInfo?.skills || [],
        live: true,
      });
    } catch { /* fall through */ }
  }
  if (session?.initInfo) {
    return json(res, 200, {
      commands: (session.initInfo.slashCommands || []).map((name) => ({ name, description: null, argumentHint: null })),
      skills: session.initInfo.skills || [],
      live: false,
    });
  }
  json(res, 404, { error: "no command data for this session yet" });
}

// ── /suggestions ─────────────────────────────────────────────────────────────
export function handleSuggestions(req, res, sessionId) {
  const found = findQuery(sessionId);
  if (!found) return json(res, 404, { error: "session not found" });
  json(res, 200, { suggestions: found.session.suggestions || [] });
}

// ── /doctor — diagnostics ────────────────────────────────────────────────────
export async function handleDoctor(req, res, sessionId) {
  const found = findQuery(sessionId);
  const m = loadManifest()[sessionId] || {};
  const s = found?.session;
  json(res, 200, {
    sessionId,
    found: !!found,
    status: s?.status || null,
    turnStatus: s?.turnStatus || null,
    mode: s?.mode || m.mode || null,
    researchBash: s?.researchBash ?? null,
    model: s?.model || m.model || null,
    ...(((s?.panel || m.panel) === "kimi") ? { servingMode: s?.servingMode || m.servingMode || null, servingModes: servingModes() } : {}),
    effort: s?.effort || null,
    cwd: s?.cwd || m.cwd || DEFAULT_CWD,
    additionalDirectories: ["/"],
    permissionMode: s ? sdkPermissionModeFor(s.mode || "execute") : null,
    sdkVersion: sdkVersion(),
    schemaVersion: 2,
    startedAt: s?.startedAt || m.createdAt || null,
    lastEventAt: s?.lastEventAt || null,
    eventCount: s?.events.length ?? null,
    lastError: s?.error || null,
    subscribers: s?.subscribers.size ?? 0,
    queueDepth: s?.inputQueue?.length ?? 0,
    inputClosed: s?.inputClosed ?? null,
    oneShot: s?.oneShot ?? null,
    pendingPlan: !!s?.pendingPlan,
    pendingQuestions: s?.pendingQuestions?.size ?? 0,
    pinned: !!m.pinned,
    title: m.title || null,
    researchAllowedTools: researchAllowedList(s),
    slashCommands: s?.initInfo?.slashCommands?.length ?? null,
    claudeCodeVersion: s?.initInfo?.claudeCodeVersion || null,
  });
}

// ── /serving — mode inventory, live probe, per-session swap ─────────────────
export function handleServingInfo(req, res) {
  json(res, 200, { modes: servingModes(), default: DEFAULT_SERVING });
}

// One tiny real request against the mode's endpoint — lets the panel verify a
// freshly configured key end-to-end without starting a session.
export async function handleServingProbe(req, res) {
  const body = await readBody(req);
  const mode = normalizeServingMode(body.mode);
  const m = resolveServing(mode);
  if (!m) return json(res, 409, { error: `Serving mode "${mode}" is not configured (missing API key)` });
  try {
    const r = await fetch(`${m.base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": m.key },
      body: JSON.stringify({ model: m.model, max_tokens: 64, messages: [{ role: "user", content: "Reply with exactly: OK" }] }),
    });
    const text = await r.text();
    if (r.status !== 200) return json(res, 200, { ok: false, mode, status: r.status, error: text.slice(0, 300) });
    let servedModel = null; try { servedModel = JSON.parse(text).model || null; } catch {}
    json(res, 200, { ok: true, mode, status: 200, servedModel });
  } catch (e) {
    json(res, 200, { ok: false, mode, status: 0, error: e.message });
  }
}

export async function handleServing(req, res, sessionId) {
  const body = await readBody(req);
  const mode = normalizeServingMode(body.mode);
  const m = resolveServing(mode);
  if (!m) return json(res, 409, { error: `Serving mode "${mode}" is not configured (missing API key)` });
  const found = findQuery(sessionId);
  const session = found?.session;
  if (!session && !loadManifest()[sessionId]) return json(res, 404, { error: "session not found" });
  if (session && session.status === "running" && (session.turnStatus === "running" || session.turnStatus === "background")) {
    return json(res, 409, { error: "A turn is in progress — interrupt it or wait before swapping serving" });
  }
  updateManifest(session?.resolvedSessionId || sessionId, { servingMode: mode });
  if (session) {
    session.servingMode = mode;
    session.model = m.model;
    session.pushEventRef?.("serving_change", { servingMode: mode, label: m.label, model: m.model });
    // A live idle process still carries the OLD env — end it now so the next
    // message resumes through a fresh subprocess against the new endpoint.
    if (session.status === "running") closeInput(session);
  }
  json(res, 200, { ok: true, servingMode: mode, model: m.model });
}
