import { randomUUID } from "crypto";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { unlinkSync } from "fs";

import { CLI_WRAPPER, UPLOAD_DIRS } from "./config.js";
import { isKimi, servingEnvFor } from "./kimi.js";
import { appendEventToFile, renameEventsFile, compactEventsFile, maxEventIdx, EVENT_SCHEMA_VERSION } from "./events.js";
import { activeQueries, armEviction } from "./state.js";
import { loadManifest, updateManifest } from "./manifest.js";
import { sseWrite } from "./guards.js";
import { isToolAllowedInResearch, researchDenyReason, sdkPermissionModeFor } from "./modes.js";

// ── Session input queue ──────────────────────────────────────────────────────
// v2 runs every panel query in STREAMING-INPUT mode backed by a per-session
// queue. After each `result` the query stays alive ("idle-live"): new user
// messages are pushed to the queue with no resume round-trip, and control
// methods (setPermissionMode/setModel/getContextUsage/compact) keep working.
// Bridge-contract requests (messages[] / X-Session-Source) stay one-shot.

export function makeUserMessage(content, sessionId) {
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: sessionId || "" };
}

export function enqueueUserMessage(session, sdkMessage) {
  cancelTurnEndClose(session);
  session.inputQueue.push(sdkMessage);
  if (session.inputWaiter) { const w = session.inputWaiter; session.inputWaiter = null; w(); }
}

export function closeInput(session) {
  session.inputClosed = true;
  if (session.inputWaiter) { const w = session.inputWaiter; session.inputWaiter = null; w(); }
}

// Stamp each owner message (the session user's) as it goes to the CLI, for owed
// turns: the CLI still owes that message a turn, whatever `result`s arrive
// before it runs.
export function noteOwnerDelivered(session, m) {
  if (m?.type !== "user") return;
  cancelTurnEndClose(session);
  // A slash command may run locally with no turn start (/compact): it is not
  // counted as an owed turn; the debounced close still covers it.
  const content = m.message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? (content.find((b) => b?.type === "text")?.text ?? "") : "";
  if (text.trimStart().startsWith("/")) return;
  session.lastOwnerYieldSeq = ++session.turnSeq;
  session.ownerAwaitingTurn = true;
  session.notificationSinceOwner = false;
}

async function* sessionInput(session, initialMessages) {
  for (const m of initialMessages) { noteOwnerDelivered(session, m); yield m; }
  if (session.oneShot) return;
  while (true) {
    if (session.inputQueue.length > 0) { const m = session.inputQueue.shift(); noteOwnerDelivered(session, m); yield m; continue; }
    if (session.inputClosed) return;
    await new Promise((resolve) => { session.inputWaiter = resolve; });
  }
}

// ── Session factory ──────────────────────────────────────────────────────────
export function createSession({ queryKey, sessionId, displayPrompt, cwd, filePaths, mode, researchBash, model, effort, source, oneShot, panel, servingMode }) {
  return {
    panel: panel === "kimi" ? "kimi" : "claude-code",
    servingMode: panel === "kimi" ? servingMode || "api" : null, // Kimi: "api" | "subscription"
    events: [],
    nextIdx: 0,              // the number the next event takes; one counter per event file
    status: "running",
    // "running": the CLI is mid-turn. "idle": the turn ended and the input is
    // held open for a short while. "background": the turn ended and the input is
    // held open for running background tasks.
    turnStatus: "running",
    error: null,
    subscribers: new Set(),
    queryHandle: null,
    originalQueryKey: queryKey,
    resolvedSessionId: sessionId || null,
    prompt: displayPrompt,
    cwd,
    filePaths,
    mode,                    // "research" | "execute"
    researchBash: !!researchBash,
    model: model || null,
    effort: effort || null,
    source,
    oneShot: !!oneShot,
    startedAt: new Date().toISOString(),
    lastEventAt: Date.now(),
    pendingQuestions: new Map(),
    pendingPlan: null,       // { id, input, resolve } while an ExitPlanMode awaits approval
    pushEventRef: null,      // late-bound by runQuery
    lastUserMessageId: null, // most recent user-message uuid for rewind
    currentTurnText: "",     // accumulated text this turn (plan capture)
    inputQueue: [],
    inputWaiter: null,
    inputClosed: false,
    initInfo: null,          // cached system:init payload (slash commands, skills…)
    lastContextUsage: null,
    suggestions: [],
    tasks: new Map(),        // background tasks by task_id
    awaitingFollowUp: false, // true after a `result` that left input open for running background tasks
    bgCloseTimer: null,      // safety timer: close input if no follow-up turn arrives after the last task
    // Owed turns: see the `result` handler in runQuery.
    turnSeq: 0,              // monotonic stamp for owner deliveries and turn starts
    lastOwnerYieldSeq: 0,    // when the latest owner message went to the CLI
    lastTurnInitSeq: 0,      // when the CLI's current turn began (system init)
    ownerAwaitingTurn: false, // an owner message went to the CLI and no turn has answered it yet
    notificationSinceOwner: false, // a task_notification arrived after that owner message
    modelOutputThisTurn: false,    // the current turn produced model output
    turnEndCloseTimer: null, // debounced close after a `result`
  };
}

// ── SDK options ──────────────────────────────────────────────────────────────
export function buildSessionOpts({ cwd, model, effort, mode, sessionId, session, serving = null, systemPromptOverride, allowedTools, thinkingOverrideSet, thinkingOverride }) {
  const opts = {
    cwd,
    // Unrestricted READ everywhere on the box (both modes; execute bypasses
    // permissions anyway, research relies on this for filesystem-wide reads).
    additionalDirectories: ["/"],
    includePartialMessages: true,
    enableFileCheckpointing: true,
    promptSuggestions: true,
    stderr: (line) => { try { console.error(`[sdk:stderr] ${line.trim()}`); } catch {} },
    // Workaround for SDK+CLI bug on large stdin writes (≥~146KB) — direct
    // pipe causes "Error parsing streaming input line" + exit 1. Verified
    // still present on 0.3.173. bin/claude-cli-wrapper.sh re-chunks through cat.
    pathToClaudeCodeExecutable: CLI_WRAPPER,
    executable: CLI_WRAPPER,
  };

  // A Kimi session: the serving mode owns the wire identity (endpoint, key and
  // every model slot come from the resolved serving config, never from the
  // caller), and the web tools are off because Kimi's endpoints do not support
  // them (kimi.js).
  if (serving) {
    opts.env = servingEnvFor(serving);
    opts.disallowedTools = ["WebFetch", "WebSearch"];
  }

  // Tool gating: when caller passes allowedTools (even []), they take full
  // control (bridge chat sessions). Otherwise the full default toolset is
  // available — including EnterPlanMode/ExitPlanMode, which v2 uses natively
  // for the plan-approval flow (the v1 SetMode MCP server is gone).
  if (allowedTools !== null) opts.allowedTools = allowedTools;

  if (systemPromptOverride !== null) {
    opts.systemPrompt = systemPromptOverride;
  } else {
    opts.systemPrompt = { type: "preset", preset: "claude_code" };
  }

  opts.permissionMode = sdkPermissionModeFor(mode);
  // Always launch WITH the skip-permissions capability so a research session
  // can be promoted to Full Execution on plan approval — setPermissionMode to
  // "bypassPermissions" requires the process to have been launched with it.
  // This does NOT loosen research mode: read-only enforcement comes from the
  // PreToolUse hook (live-evaluated on session.mode), not the permission mode.
  opts.allowDangerouslySkipPermissions = true;

  if (allowedTools === null || allowedTools.length > 0) {
    opts.hooks = {
      // Research-mode enforcement, evaluated LIVE so mode/researchBash flips
      // mid-session apply on the very next tool call.
      PreToolUse: [{
        hooks: [async (input) => {
          if (session.mode === "research") {
            const name = input?.tool_name;
            if (name && !isToolAllowedInResearch(name, session)) {
              return { permissionDecision: "deny", permissionDecisionReason: researchDenyReason(name, session) };
            }
          }
          return { continue: true };
        }],
      }],
      SubagentStart: [{
        hooks: [async (input) => {
          session.pushEventRef?.("subagent_start", { agentId: input?.agent_id, agentType: input?.agent_type });
          return { continue: true };
        }],
      }],
      SubagentStop: [{
        hooks: [async (input) => {
          session.pushEventRef?.("subagent_stop", { agentId: input?.agent_id, agentType: input?.agent_type });
          return { continue: true };
        }],
      }],
    };
    opts.canUseTool = async (toolName, input) => {
      // Questions are elicitations, not permissions — round-trip to the UI.
      if (toolName === "AskUserQuestion") {
        const qid = randomUUID();
        session.pushEventRef?.("question", { id: qid, questions: input.questions });
        const answers = await new Promise((resolvePromise) => { session.pendingQuestions.set(qid, resolvePromise); });
        return { behavior: "allow", updatedInput: { questions: input.questions, answers } };
      }
      // Native plan approval: hold the ExitPlanMode call until the user
      // approves (switches to Full Execution) or rejects (stays in research).
      if (toolName === "ExitPlanMode" && session.mode === "research") {
        const planId = randomUUID();
        session.pushEventRef?.("plan_ready", {
          id: planId,
          plan: session.currentTurnText || null,
          allowedPrompts: input?.allowedPrompts ?? null,
        });
        const decision = await new Promise((resolvePromise) => {
          session.pendingPlan = { id: planId, input, resolve: resolvePromise };
        });
        session.pendingPlan = null;
        return decision;
      }
      // Model re-entered plan mode on its own — mirror it as research.
      if (toolName === "EnterPlanMode") {
        if (session.mode !== "research") {
          session.mode = "research";
          session.pushEventRef?.("mode_change", { mode: "research", reason: "Claude entered plan mode", model_initiated: true });
        }
        return { behavior: "allow", updatedInput: input };
      }
      // Binary model: never prompt. Research denials happen in PreToolUse;
      // everything that reaches here is allowed.
      if (session.mode === "research" && !isToolAllowedInResearch(toolName, session)) {
        return { behavior: "deny", message: researchDenyReason(toolName, session) };
      }
      return { behavior: "allow", updatedInput: input };
    };
  }

  const wireModel = serving ? serving.model : model;
  if (wireModel) opts.model = wireModel;
  if (effort) opts.effort = effort;
  // Thinking: when caller speaks the field at all, take their value verbatim.
  // When absent, default adaptive+summarized for 4.7/4.8/Opus 5/Sonnet 5/Haiku 5/Fable.
  // Opus 5 thinks by default server-side when the param is omitted, so this pins the
  // display to summarized for the panel to render it. Sonnet 5, Sonnet 5.5 and Haiku 5.5
  // think by default too, and Sonnet 5.5's display default is "omitted".
  if (thinkingOverrideSet) {
    if (thinkingOverride && typeof thinkingOverride === "object") opts.thinking = thinkingOverride;
  } else if (model && (model.startsWith("claude-opus-4-7") || model.startsWith("claude-opus-4-8") || model.startsWith("claude-opus-5") || model.startsWith("claude-sonnet-5") || model.startsWith("claude-haiku-5") || model.startsWith("claude-fable"))) {
    opts.thinking = { type: "adaptive", display: "summarized" };
  }
  if (sessionId) opts.resume = sessionId;

  return opts;
}

function cleanupFiles(paths) { for (const p of paths) { try { if (Object.values(UPLOAD_DIRS).some((dir) => p.startsWith(dir + "/"))) unlinkSync(p); } catch {} } }

// Background tasks (Agent / Bash `run_in_background`) outlive the turn that
// spawned them — see the `result` handler in runQuery for why the input must
// stay open while any are running.
export function hasRunningTasks(session) {
  const tasks = session?.tasks;
  if (!tasks || typeof tasks.values !== "function") return false;
  for (const t of tasks.values()) if (t?.status === "running") return true;
  return false;
}
// If the last background task reports and the CLI does NOT re-invoke the model
// within this window, close the input ourselves so an open query cannot leak.
const BG_TASK_CLOSE_GRACE_MS = 180000;

// Owed turns. After a `result` the CLI may still owe turns it will
// start on its own: an owner message that went to it mid-turn (the input
// generator hands a queued message over at once, so `inputQueue` is already
// empty at `result`), a follow-up that delivers a task notification received
// mid-turn, and, on a resumed session, the owner's turn behind a zero-turn
// `result` the CLI emits for a replayed "stopped" background task. Closing the
// input then ends the CLI's stdin before that turn runs, and every tool call in
// it comes back as the CLI's user-rejection text. So a
// `result` closes the input only after the CLI has stayed between turns for
// TURN_END_CLOSE_DEBOUNCE_MS (any turn start or owner message cancels it; an
// owed turn starts within about a second). The replayed-task turn is the one
// case known for certain to be followed by the owner's turn, so it holds the
// input for up to OWED_TURN_GRACE_MS. A message sent mid-turn is not held for:
// the CLI may fold it into the running turn, and then no turn follows.
const TURN_END_CLOSE_DEBOUNCE_MS = 3000;
const CONTEXT_USAGE_WAIT_MS = parseInt(process.env.CONTEXT_USAGE_WAIT_MS || "5000");

// The promise's value, or null once `ms` has passed without it settling.
export function settleWithin(promise, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([Promise.resolve(promise).catch(() => null), late]).finally(() => clearTimeout(timer));
}
const OWED_TURN_GRACE_MS = 60000;

export function cancelTurnEndClose(session) {
  if (session?.turnEndCloseTimer) { clearTimeout(session.turnEndCloseTimer); session.turnEndCloseTimer = null; }
}

// Owed-turn bookkeeping for one CLI message (called for every message, before
// the event handling).
export function trackTurnMessage(session, msg) {
  if (msg.type === "system" && msg.subtype === "init") {
    session.lastTurnInitSeq = ++session.turnSeq;
    session.modelOutputThisTurn = false;
    session.turnStatus = "running";
    cancelTurnEndClose(session);
  } else if (msg.type === "assistant" || msg.type === "stream_event") {
    session.modelOutputThisTurn = true;
    if (!msg.parent_tool_use_id) session.turnStatus = "running"; // a background agent's output is not a turn
    cancelTurnEndClose(session);
  } else if (msg.type === "system" && msg.subtype === "task_notification") {
    if (session.ownerAwaitingTurn) session.notificationSinceOwner = true;
  } else if (msg.type === "system" && msg.subtype === "compact_boundary") {
    session.modelOutputThisTurn = true; // /compact answers the owner's turn without assistant output
  }
}

// What a `result` does with the input. "close": now (one-shot bridge requests);
// "keep-queue"/"keep-bg": the queue drains or background tasks run (unchanged);
// "keep-owed": the owner's turn is still behind a replayed task, so the input
// stays open under OWED_TURN_GRACE_MS; "debounce": close once the CLI has stayed
// between turns for TURN_END_CLOSE_DEBOUNCE_MS.
export function turnEndAction(session, msg, bgRunning) {
  // The replayed-task turn on a resume: zero turns, no model output, a task
  // notification since the owner's message, which is still unanswered. A message
  // that reached the CLI after this turn began keeps `ownerAwaitingTurn` set: the
  // CLI either folds it into this turn or runs it next (the debounce covers both).
  const replayTurn = session.ownerAwaitingTurn && !session.modelOutputThisTurn && session.notificationSinceOwner
    && msg.subtype === "success" && (msg.num_turns ?? 0) === 0;
  const queuedOwner = session.lastOwnerYieldSeq > session.lastTurnInitSeq;
  if (!replayTurn && !queuedOwner) session.ownerAwaitingTurn = false;
  if (session.oneShot) return { action: "close" };
  if (session.inputQueue.length > 0) return { action: "keep-queue" };
  if (bgRunning) return { action: "keep-bg" };
  if (replayTurn) return { action: "keep-owed", why: "the owner's turn still behind a replayed task" };
  return { action: "debounce" };
}

export function scheduleTurnEndClose(session, key, ms, why) {
  cancelTurnEndClose(session);
  session.turnEndCloseTimer = setTimeout(() => {
    session.turnEndCloseTimer = null;
    if (session.inputClosed || session.inputQueue.length > 0 || hasRunningTasks(session)) return;
    if (why) console.log(`[agent] ${key}: ${why} — closing input`);
    closeInput(session);
  }, ms);
}

// ── Main loop ────────────────────────────────────────────────────────────────
export async function runQuery(key, session, initialMessages, opts, queryImpl = query) {
  let resultSessionId = session.resolvedSessionId;
  // Owed-turn bookkeeping for sessions built outside createSession (recovery).
  session.turnSeq ??= 0; session.lastOwnerYieldSeq ??= 0; session.lastTurnInitSeq ??= 0;
  session.ownerAwaitingTurn ??= false; session.notificationSinceOwner ??= false;
  session.modelOutputThisTurn ??= false; session.turnEndCloseTimer ??= null;
  session.nextIdx ??= maxEventIdx(session.events) + 1;

  function pushEvent(event, data) {
    if (session.deleted) return; // a deleted session's file and row stay gone
    const ts = Date.now();
    const indexed = { idx: session.nextIdx++, event, data };
    session.events.push(indexed);
    session.lastEventAt = ts;
    appendEventToFile(key, indexed.idx, event, data, ts);
    for (const sub of session.subscribers) {
      try { sseWrite(sub, event, { ...data, _idx: indexed.idx }); } catch { session.subscribers.delete(sub); }
    }
  }
  session.pushEventRef = pushEvent;

  if (session.nextIdx === 0) pushEvent("schema", { version: EVENT_SCHEMA_VERSION, ...(isKimi(session) ? { panel: "kimi" } : {}) });
  const kimiManifest = () => (isKimi(session) ? { panel: "kimi", servingMode: session.servingMode } : {});

  function rekeyIfNeeded(newId) {
    if (!resultSessionId && newId && !session.deleted) {
      resultSessionId = newId;
      session.resolvedSessionId = newId;
      if (key !== newId && activeQueries.has(key)) {
        activeQueries.delete(key);
        activeQueries.set(newId, session);
        renameEventsFile(key, newId);
        key = newId;
      }
      updateManifest(newId, { lastPrompt: session.prompt.slice(0, 200), cwd: session.cwd, source: session.source || null, mode: session.mode, ...kimiManifest(), createdAt: new Date().toISOString() });
    }
  }

  // Transport heartbeat (NOT persisted, does not bump lastEventAt): keeps a
  // client's inactivity timer fresh during silent large-prompt ingestion.
  const keepaliveTimer = setInterval(() => {
    for (const sub of session.subscribers) {
      try { sseWrite(sub, "keepalive", { ts: Date.now() }); }
      catch { session.subscribers.delete(sub); }
    }
  }, 10000);

  // ── Stall watchdog (Kimi sessions) ──
  // A foreground tool call that blocks with no output (a hung ssh, scp or
  // PowerShell session, an interactive prompt, a wedged background poll) emits
  // no real events, and keepalives do not bump lastEventAt, so the turn would
  // spin forever. If a running turn emits nothing for KIMI_STALL_MS, interrupt it
  // with an actionable error; the model receives it as a turn result and can
  // retry a bounded command. It never fires while a person is being asked (a
  // pending question or plan approval) or between turns (a finished turn waiting
  // on background tasks is not hung), and streamed thinking and text keep long
  // reasoning alive.
  const STALL_MS = parseInt(process.env.KIMI_STALL_MS || String(6 * 60 * 1000));
  let stallFired = false;
  const stallTimer = isKimi(session) ? setInterval(() => {
    if (session.turnStatus !== "running" || session.pendingQuestions.size > 0 || session.pendingPlan) { stallFired = false; return; }
    const idleMs = Date.now() - session.lastEventAt;
    if (idleMs < STALL_MS) { stallFired = false; return; }
    if (stallFired) return;
    stallFired = true;
    pushEvent("error", { message: `Stall watchdog: no output for ${Math.round(idleMs / 1000)}s — a tool call appears hung (a blocking ssh/scp/pwsh, an interactive prompt, or a wedged background command). Interrupted to free the turn. Re-run with a bounded command: give the remote job a HARD timeout (not a between-steps clock check), and never pipe a long run through 'Select-Object -Last N' — it buffers until the process exits, so nothing streams back.` });
    try { session.queryHandle?.interrupt(); } catch {}
  }, 30000) : null;
  stallTimer?.unref?.();

  const tagParent = (msg) => (msg.parent_tool_use_id ? { parentToolUseId: msg.parent_tool_use_id } : {});

  try {
    const q = queryImpl({ prompt: sessionInput(session, initialMessages), options: opts });
    session.queryHandle = q;

    for await (const msg of q) {
      if (session.awaitingFollowUp && (msg.type === "assistant" || msg.type === "stream_event")) session.awaitingFollowUp = false;
      trackTurnMessage(session, msg);
      if (msg.type === "stream_event" && msg.event) {
        const evt = msg.event;
        const pt = tagParent(msg);
        if (evt.type === "content_block_start" && evt.content_block) {
          if (evt.content_block.type === "thinking") pushEvent("thinking_start", { ...pt });
          else if (evt.content_block.type === "tool_use") pushEvent("tool_start", { tool: evt.content_block.name, id: evt.content_block.id, ...pt });
        } else if (evt.type === "content_block_delta" && evt.delta) {
          if (evt.delta.type === "thinking_delta") pushEvent("thinking_delta", { text: evt.delta.thinking, ...pt });
          else if (evt.delta.type === "text_delta") {
            // Reply text streamed since the last complete message: a retried request answers again from the start.
            if (!msg.parent_tool_use_id) session.streamedTextPending = true;
            pushEvent("text_delta", { text: evt.delta.text, ...pt });
          }
          else if (evt.delta.type === "input_json_delta") pushEvent("input_delta", { text: evt.delta.partial_json, ...pt });
        } else if (evt.type === "content_block_stop") {
          pushEvent("block_stop", { ...pt });
        }
        if (msg.session_id) rekeyIfNeeded(msg.session_id);
      } else if (msg.type === "assistant" && msg.message?.content) {
        if (!msg.parent_tool_use_id) session.streamedTextPending = false;
        const servedModel = msg.message.model || null;
        session.lastServedModel = servedModel;
        const pt = tagParent(msg);
        for (const block of msg.message.content) {
          if (block.type === "text") {
            if (!msg.parent_tool_use_id) session.currentTurnText += (session.currentTurnText ? "\n\n" : "") + block.text;
            pushEvent("text", { content: block.text, model: servedModel, ...pt });
          } else if (block.type === "thinking") {
            pushEvent("thinking", { content: block.thinking, model: servedModel, ...pt });
          } else if (block.type === "tool_use") {
            pushEvent("tool_use", { tool: block.name, input: block.input, id: block.id, userMessageId: session.lastUserMessageId, ...pt });
            // ── Frozen-id loop brake (Kimi sessions) ──
            // Moonshot's gateway uses the model's own positional counter as the
            // tool id, so a healthy session never repeats an id on consecutive
            // calls. Four consecutive tool calls with the same (id, tool, input)
            // mean the model has lost sync with its own calls and will loop
            // forever: interrupt instead of spending tokens. Legitimate polling
            // repeats the input but never the id.
            if (isKimi(session) && !msg.parent_tool_use_id) {
              const sig = `${block.id}|${block.name}|${JSON.stringify(block.input)}`;
              if (sig === session.lastToolSig) session.toolRepeatCount = (session.toolRepeatCount || 1) + 1;
              else { session.lastToolSig = sig; session.toolRepeatCount = 1; }
              if (session.toolRepeatCount >= 4 && !session.loopBrakeFired) {
                session.loopBrakeFired = true;
                pushEvent("error", { message: `Loop brake: the model repeated the identical tool call (${block.name}, id ${block.id}) ${session.toolRepeatCount}× consecutively — the endpoint has lost tool-call/result sync (history desync). Query interrupted to stop token burn. Start a NEW session; do not /compact on this backend.` });
                try { q.interrupt(); } catch {}
              }
            }
          }
        }
        if (msg.session_id) rekeyIfNeeded(msg.session_id);
      } else if (msg.type === "user") {
        if (msg.uuid && !msg.parent_tool_use_id) session.lastUserMessageId = msg.uuid;
        if (msg.tool_use_result != null || Array.isArray(msg.message?.content)) {
          const content = msg.message?.content;
          const pt = tagParent(msg);
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === "tool_result") {
                const output = Array.isArray(block.content) ? block.content.map((c) => (c.type === "text" ? c.text : "")).join("") : (typeof block.content === "string" ? block.content : "");
                pushEvent("tool_result", { id: block.tool_use_id, output, ...pt });
              }
            }
          }
        }
      } else if (msg.type === "tool_progress") {
        pushEvent("tool_progress", { tool: msg.tool_name, id: msg.tool_use_id, elapsed: msg.elapsed_time_seconds });
      } else if (msg.type === "prompt_suggestion") {
        session.suggestions.push(msg.suggestion);
        pushEvent("suggestion", { text: msg.suggestion });
      } else if (msg.type === "result") {
        rekeyIfNeeded(msg.session_id);
        session.currentTurnText = "";
        session.suggestions = [];
        pushEvent("result", {
          sessionId: resultSessionId,
          subtype: msg.subtype,
          result: msg.result,
          cost: msg.total_cost_usd,
          duration: msg.duration_ms,
          turns: msg.num_turns,
          usage: msg.usage,
          modelUsage: msg.modelUsage,
          stopReason: msg.stop_reason ?? null,
          servedModel: session.lastServedModel || null,
          mode: session.mode,
        });
        // Post-turn context snapshot for the meter (best effort). A turn that
        // never ran has none, and a CLI that has exited never answers, so the
        // wait is bounded.
        try {
          const ranTurn = msg.subtype === "success" || (msg.num_turns ?? 0) > 0;
          const usage = ranTurn ? await settleWithin(q.getContextUsage(), CONTEXT_USAGE_WAIT_MS) : null;
          if (usage) {
            session.lastContextUsage = {
              totalTokens: usage.totalTokens, maxTokens: usage.maxTokens, percentage: usage.percentage,
              model: usage.model,
              categories: (usage.categories || []).map((c) => ({ name: c.name, tokens: c.tokens, color: c.color })),
              memoryFiles: (usage.memoryFiles || []).slice(0, 50),
              mcpTools: (usage.mcpTools || []).slice(0, 50),
            };
            pushEvent("context_usage", session.lastContextUsage);
          }
        } catch {}
        // Turn ended. The input closes (so the query ends and `done` fires)
        // only once the CLI has stayed between turns for
        // TURN_END_CLOSE_DEBOUNCE_MS; a turn start, model output or owner
        // message cancels the close (turnEndAction / scheduleTurnEndClose;
        // closing at once refused the owner's own turn after a resume replay
        // or a message sent mid-turn). One-shot requests
        // close at once; a queued message keeps draining (queue-while-running);
        // a replayed-task turn holds the input up to OWED_TURN_GRACE_MS. The
        // next idle send resumes via `resume`.
        //
        // EXCEPTION: background tasks.
        // The CLI keeps `run_in_background` agents/shells running after
        // `result`, re-invokes the model with a <task-notification> turn as each
        // finishes, and routes every tool call they (and that turn) make through
        // our PreToolUse hook. Hook and permission replies travel over the CLI's
        // STDIN, and closeInput() → SDK Query.streamInput → transport.endInput()
        // ends exactly that stream. Closing while tasks run therefore turned
        // every later tool call into a CLI-side denial ("The user doesn't want
        // to take this action right now…"). Keep the input open until the last background task has
        // reported; the notification-driven `result` (or the grace timer armed
        // in the task_notification handler) closes it.
        if (session.bgCloseTimer) { clearTimeout(session.bgCloseTimer); session.bgCloseTimer = null; }
        const bgRunning = hasRunningTasks(session);
        const end = turnEndAction(session, msg, bgRunning);
        if (end.action === "close") {
          closeInput(session);
        } else if (end.action === "keep-queue") {
          session.turnStatus = "running";
        } else if (end.action === "keep-bg") {
          session.turnStatus = "background";
          session.awaitingFollowUp = true;
          console.log(`[agent] ${key}: turn ended with background task(s) still running — keeping input open`);
        } else if (end.action === "keep-owed") {
          session.turnStatus = "idle";
          console.log(`[agent] ${key}: turn ended with ${end.why} — keeping input open`);
          scheduleTurnEndClose(session, key, OWED_TURN_GRACE_MS, "an owed turn never started");
        } else {
          session.turnStatus = "idle";
          scheduleTurnEndClose(session, key, TURN_END_CLOSE_DEBOUNCE_MS, null);
        }
      } else if (msg.type === "system") {
        if (msg.subtype === "init") {
          rekeyIfNeeded(msg.session_id);
          session.initInfo = {
            cwd: msg.cwd, model: msg.model, tools: msg.tools,
            slashCommands: msg.slash_commands || [], skills: msg.skills || [],
            outputStyle: msg.output_style || null, permissionMode: msg.permissionMode || null,
            claudeCodeVersion: msg.claude_code_version || null,
            mcpServers: msg.mcp_servers || [], fastModeState: msg.fast_mode_state || null,
          };
          pushEvent("system", {
            cwd: msg.cwd, model: msg.model, tools: msg.tools, sessionId: resultSessionId, mode: session.mode,
            slashCommands: session.initInfo.slashCommands, skills: session.initInfo.skills,
            outputStyle: session.initInfo.outputStyle, claudeCodeVersion: session.initInfo.claudeCodeVersion,
            fastModeState: session.initInfo.fastModeState,
          });
        } else if (msg.subtype === "compact_boundary") {
          const cm = msg.compact_metadata || {};
          pushEvent("compact_boundary", { trigger: cm.trigger, preTokens: cm.pre_tokens, postTokens: cm.post_tokens, durationMs: cm.duration_ms });
        } else if (msg.subtype === "task_started" || msg.subtype === "task_progress" || msg.subtype === "task_updated") {
          session.tasks.set(msg.task_id, { taskId: msg.task_id, toolUseId: msg.tool_use_id, description: msg.description, subagentType: msg.subagent_type, usage: msg.usage || null, status: "running" });
          pushEvent(msg.subtype, { taskId: msg.task_id, toolUseId: msg.tool_use_id, description: msg.description, subagentType: msg.subagent_type, usage: msg.usage || null });
        } else if (msg.subtype === "task_notification") {
          const t = session.tasks.get(msg.task_id);
          if (t) t.status = msg.status;
          pushEvent("task_notification", { taskId: msg.task_id, toolUseId: msg.tool_use_id, status: msg.status, outputFile: msg.output_file, summary: msg.summary });
          // Last background task reported while we were holding the input open:
          // the CLI normally re-invokes the model now and that turn's `result`
          // closes the input. If no follow-up turn starts within the grace
          // window, close it here so the query cannot stay open forever.
          if (session.awaitingFollowUp && !hasRunningTasks(session) && !session.inputClosed) {
            if (session.bgCloseTimer) clearTimeout(session.bgCloseTimer);
            session.bgCloseTimer = setTimeout(() => {
              session.bgCloseTimer = null;
              if (session.awaitingFollowUp && !hasRunningTasks(session) && session.inputQueue.length === 0 && !session.inputClosed) {
                console.log(`[agent] ${key}: no follow-up turn after the last background task — closing input`);
                closeInput(session);
              }
            }, BG_TASK_CLOSE_GRACE_MS);
          }
        } else if (msg.subtype === "api_retry") {
          // The CLI sends the request again and the model answers from the start: the clients drop the reply text
          // streamed by the failed attempt instead of showing it before the new one.
          if (session.streamedTextPending) {
            session.streamedTextPending = false;
            pushEvent("text_reset", {});
          }
        } else if (msg.subtype === "model_refusal_fallback") {
          pushEvent("model_fallback", { category: msg.api_refusal_category ?? null, explanation: msg.api_refusal_explanation ?? null });
        }
      }
    }
    session.status = "complete";
  } catch (e) {
    session.status = "error";
    session.error = e.message || "Unknown error";
    pushEvent("error", { message: session.error });
  } finally {
    clearInterval(keepaliveTimer);
    if (stallTimer) clearInterval(stallTimer);
    if (session.bgCloseTimer) { clearTimeout(session.bgCloseTimer); session.bgCloseTimer = null; }
    cancelTurnEndClose(session);
    closeInput(session);
  }

  session.turnStatus = "idle";
  pushEvent("done", { status: session.status, sessionId: resultSessionId });

  if (resultSessionId && !session.deleted) updateManifest(resultSessionId, { lastPrompt: session.prompt.slice(0, 200), cwd: session.cwd, source: session.source || null, mode: session.mode, ...kimiManifest(), model: session.model || loadManifest()[resultSessionId]?.model || null, createdAt: loadManifest()[resultSessionId]?.createdAt || new Date().toISOString() });
  if (session.filePaths.length > 0) cleanupFiles(session.filePaths);
  for (const sub of session.subscribers) { try { sub.end(); } catch {} }
  session.subscribers.clear();

  // Resolve danglers so nothing deadlocks: unanswered questions resolve empty
  // (and the answered-state is persisted so replay shows them closed), a
  // pending plan resolves as deny.
  for (const [qid, resolvePromise] of session.pendingQuestions) {
    try { resolvePromise({}); } catch {}
    pushEvent("question_answered", { id: qid, answers: null, reason: "session_ended" });
  }
  session.pendingQuestions.clear();
  if (session.pendingPlan) {
    try { session.pendingPlan.resolve({ behavior: "deny", message: "Session ended before the plan was reviewed." }); } catch {}
    pushEvent("plan_rejected", { id: session.pendingPlan.id, feedback: "session_ended" });
    session.pendingPlan = null;
  }

  // Turn finished: strip deltas from the on-disk log (lossless for replay, which
  // already skips them). Keeps long-session files from ballooning — the in-memory
  // session.events keep the full set for the reopen window (armEviction).
  if (!session.deleted) try { const r = compactEventsFile(key); if (r) console.log(`[events] compacted ${key}: dropped ${r.dropped} delta events`); } catch {}

  if (activeQueries.get(key) === session) armEviction(key, session);
}

export function deriveDisplayPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const last = messages[messages.length - 1];
  const content = last?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content.find((b) => b?.type === "text");
    if (text?.text) return text.text;
  }
  return "";
}

export function normalizeBridgeMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (!m || m.type !== "user" || !m.message || m.message.role !== "user") continue;
    out.push({
      type: "user",
      message: m.message,
      parent_tool_use_id: m.parent_tool_use_id ?? null,
      ...(m.session_id ? { session_id: m.session_id } : {}),
    });
  }
  return out;
}
