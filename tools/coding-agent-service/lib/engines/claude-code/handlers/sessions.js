import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";

import { existsSync } from "fs";
import { basename, resolve } from "path";

import { DEFAULT_CWD, UPLOAD_DIRS } from "../config.js";
import { UPLOAD_UNSENT_TTL_HOURS } from "./misc.js";
import { readBody, json, sseWrite } from "../guards.js";
import { activeQueries, cacheHydrated, findQuery, touchFinished } from "../state.js";
import { loadManifest, saveManifest, patchManifest } from "../manifest.js";
import { readEventsFromFile, deleteEventsFile, preloadPriorEvents, REPLAY_SKIP } from "../events.js";
import { findTranscriptPath, healEmptyAssistant, healStaleThinking, transcriptSessionIds } from "../heal.js";
import { DEFAULT_SERVING, normalizeServingMode, resolveServing } from "../kimi.js";
import { isSessionId, sessionPanel } from "../ownership.js";
import { normalizeMode } from "../modes.js";
import {
  buildSessionOpts, closeInput, createSession, deriveDisplayPrompt, enqueueUserMessage,
  makeUserMessage, normalizeBridgeMessages, runQuery,
} from "../runQuery.js";
import { hydrateSessionFromEvents } from "../recovery.js";

// REPLAY_SKIP (delta/noise events not needed to rebuild the transcript) is
// defined in events.js and shared with the compaction path.

// ── POST /sessions — start, resume, or queue into a live session ────────────
export async function handlePost(req, res, panel = "claude-code") {
  const body = await readBody(req);
  const { prompt, sessionId, workingDir, files, model, effort } = body;
  if (sessionId && !isSessionId(sessionId)) return json(res, 400, { error: "Bad session id" });
  if (sessionId && sessionPanel(sessionId) !== panel) return json(res, 404, { error: "session not found" });
  const kimi = panel === "kimi";
  const messages = Array.isArray(body.messages) ? body.messages : null;
  const systemPromptOverride = typeof body.systemPromptOverride === "string" || Array.isArray(body.systemPromptOverride) ? body.systemPromptOverride : null;
  const allowedTools = Array.isArray(body.allowedTools) ? body.allowedTools : null;
  const thinkingOverrideSet = body && Object.prototype.hasOwnProperty.call(body, "thinking");
  const thinkingOverride = thinkingOverrideSet ? body.thinking : undefined;
  const mode = normalizeMode(body.mode);
  const researchBash = !!body.researchBash;

  // Kimi: the serving mode is the request's, else the session's sticky manifest
  // value, else the service default. A mode without a key is a hard stop, never a
  // silent fallback. Effort defaults to max (the dial stays visible).
  let serving = null;
  let servingMode = null;
  if (kimi) {
    const manifestServing = sessionId ? loadManifest()[sessionId]?.servingMode : null;
    servingMode = normalizeServingMode(body.servingMode || manifestServing || DEFAULT_SERVING);
    serving = resolveServing(servingMode);
    if (!serving) return json(res, 409, { error: `Serving mode "${servingMode}" is not configured on this service (missing API key)` });
  }
  const effortResolved = kimi ? effort || "max" : effort;

  if (!prompt && !messages) return json(res, 400, { error: "prompt or messages required" });

  // An attachment whose upload is gone is refused before anything starts, with
  // the file named, so the client can keep the draft and ask for it again.
  const missing = missingUploads(files);
  if (missing.length) {
    const names = missing.map((f) => `"${f.name}"`).join(", ");
    return json(res, 400, {
      error: `${missing.length === 1 ? "Attachment" : "Attachments"} ${names} ${missing.length === 1 ? "is" : "are"} no longer available (uploads not sent within ${UPLOAD_UNSENT_TTL_HOURS} hours are removed). Attach ${missing.length === 1 ? "it" : "them"} again.`,
      code: "attachment_expired",
      paths: missing.map((f) => f.path),
    });
  }

  const filePaths = (files || []).map((f) => f.path).filter(Boolean);
  const fileNote = filePaths.length > 0 ? `\n\nAttached files (use the Read tool to view them):\n${filePaths.map((p) => `- ${p}`).join("\n")}` : "";
  const fullPrompt = prompt ? prompt + fileNote : "";
  const source = (req.headers["x-session-source"] || "").toString().trim() || null;
  const oneShot = !!messages || !!source; // bridge-contract requests stay single-turn

  if (sessionId) {
    const existing = findQuery(sessionId);
    if (existing && existing.session.status === "running" && existing.session.queryHandle) {
      const live = existing.session;
      if (oneShot || live.oneShot || live.inputClosed) {
        return json(res, 409, { error: "Session already has an active query", sessionId });
      }
      // Persistent session is alive: the message queues behind a running turn,
      // or starts the next turn at once between turns.
      const queued = live.turnStatus === "running";
      live.pushEventRef?.("user", { content: fullPrompt, queued });
      live.turnStatus = "running";
      live.prompt = prompt || live.prompt;
      if (filePaths.length) live.filePaths.push(...filePaths);
      enqueueUserMessage(live, makeUserMessage(fullPrompt, live.resolvedSessionId));
      return json(res, 200, { queryKey: existing.mapKey, status: queued ? "queued" : "started", queued });
    }
  }

  // A panel session whose transcript is gone cannot be resumed: the CLI has no
  // conversation to continue. Refused before anything starts.
  if (sessionId && !oneShot && !findTranscriptPath(sessionId)) {
    return json(res, 410, {
      error: "This conversation's history is no longer on this machine, so it cannot be continued. Start a new session.",
      code: "conversation_gone",
      sessionId,
    });
  }

  const cwd = workingDir || DEFAULT_CWD;

  // Resuming under a (possibly) different model: strip stale cross-model
  // thinking blocks so the API accepts the replayed history. Panel-only.
  // Kimi then neutralizes any assistant message that would serialize empty on
  // Moonshot's wire (thinking-only turns); the stale-thinking strip can itself
  // leave a message empty, so that repair runs second.
  if (sessionId && !source) {
    if (model) healStaleThinking(sessionId, model);
    if (kimi) healEmptyAssistant(sessionId);
  }

  const displayPrompt = prompt || deriveDisplayPrompt(messages) || "";
  const queryKey = sessionId || `pending-${Date.now()}`;
  const session = createSession({ queryKey, sessionId, displayPrompt, cwd, filePaths, mode, researchBash, model: kimi ? serving.model : model, effort: effortResolved, source, oneShot, panel, servingMode });

  // Resuming a PANEL session: preload the prior turns' events from disk into
  // the in-memory log so the stream replay (after=-1) carries the FULL history,
  // not just this new run. The prior events keep their own numbers and new ones
  // continue the file's counter, so memory and file agree. Bridge (oneShot)
  // sessions are never preloaded: they send full messages[] per call.
  if (sessionId && !oneShot) preloadPriorEvents(session, queryKey);

  activeQueries.set(queryKey, session);

  const opts = buildSessionOpts({
    cwd, model: kimi ? null : model, effort: effortResolved, mode, sessionId, session, serving,
    systemPromptOverride, allowedTools, thinkingOverrideSet, thinkingOverride,
  });

  json(res, 200, { queryKey, status: "started", queued: false, mode, ...(kimi ? { servingMode } : {}) });

  const initialMessages = messages
    ? normalizeBridgeMessages(messages)
    : [makeUserMessage(fullPrompt, sessionId || "")];
  // Panel sessions persist the user turn so stream replay shows it.
  if (!messages) {
    // pushEventRef binds inside runQuery; emit the user event right after via microtask.
    queueMicrotask(() => session.pushEventRef?.("user", { content: fullPrompt, queued: false }));
  }
  runQuery(queryKey, session, initialMessages, opts);
}

function missingUploads(files) {
  if (!Array.isArray(files)) return [];
  const dirs = Object.values(UPLOAD_DIRS);
  return files.filter((f) => typeof f?.path === "string" && f.path)
    .filter((f) => { const p = resolve(f.path); return dirs.some((dir) => p.startsWith(dir + "/")) && !existsSync(p); })
    .map((f) => ({ path: f.path, name: typeof f.name === "string" && f.name ? f.name : basename(f.path) }));
}

// ── GET /sessions/:id/stream?after=N ─────────────────────────────────────────
export function handleStream(req, res, queryKey) {
  const url = new URL(req.url, "https://localhost");
  const after = parseInt(url.searchParams.get("after") || "-1", 10);
  let found = findQuery(queryKey);

  if (!found) {
    const disk = readEventsFromFile(queryKey);
    if (disk.length > 0) {
      const lastEvt = disk[disk.length - 1];
      const s = hydrateSessionFromEvents(queryKey, disk, lastEvt?.event !== "done");
      cacheHydrated(s.resolvedSessionId || queryKey, s);
      found = findQuery(queryKey);
    }
  }

  if (!found) return json(res, 404, { error: "No query for this session" });
  touchFinished(found);

  const session = found.session;
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-store", "X-Accel-Buffering": "no", "Transfer-Encoding": "chunked" });

  // Replay (catch-up) sends history from disk. The transcript is fully
  // reconstructed from the CONSOLIDATED events (text/thinking/tool_use/
  // tool_result/result/…); the per-token deltas only drive the LIVE preview and
  // are discarded on consolidation. A long session's log is mostly deltas, so
  // replaying them would mean downloading tens of megabytes and parsing hundreds
  // of thousands of SSE frames on reopen. Skip deltas on catch-up — LIVE deltas still
  // flow to subscribers below, so an in-flight turn streams normally.
  for (const evt of session.events) if (evt.idx > after && !REPLAY_SKIP.has(evt.event)) sseWrite(res, evt.event, { ...evt.data, _idx: evt.idx });

  if (session.status !== "running") {
    sseWrite(res, "stream_end", { status: session.status, sessionId: session.resolvedSessionId });
    res.end();
    return;
  }

  session.subscribers.add(res);
  const hb = setInterval(() => { try { res.write(": heartbeat\n\n"); } catch { clearInterval(hb); session.subscribers.delete(res); } }, 15000);
  req.on("close", () => { clearInterval(hb); session.subscribers.delete(res); });
}

// ── GET /sessions/:id/status ─────────────────────────────────────────────────
export function handleStatus(req, res, queryKey) {
  let found = findQuery(queryKey);
  if (!found) {
    const disk = readEventsFromFile(queryKey);
    if (disk.length > 0) {
      const lastEvt = disk[disk.length - 1];
      const s = hydrateSessionFromEvents(queryKey, disk, lastEvt?.event !== "done");
      cacheHydrated(s.resolvedSessionId || queryKey, s);
      found = findQuery(queryKey);
    }
  }
  if (!found) return json(res, 200, { active: false, eventCount: 0 });
  touchFinished(found);
  const s = found.session;
  json(res, 200, {
    active: s.status === "running",
    status: s.status,
    turnStatus: s.turnStatus || null,
    eventCount: s.events.length,
    lastEventIdx: (s.nextIdx ?? s.events.length) - 1,
    lastEventAt: s.lastEventAt || null,
    sessionId: s.resolvedSessionId,
    queryKey: found.mapKey,
    error: s.error,
    mode: s.mode || "execute",
    researchBash: !!s.researchBash,
    queueDepth: s.inputQueue?.length ?? 0,
    ...(s.panel === "kimi" ? { servingMode: s.servingMode || null } : {}),
  });
}

export function handleInterrupt(req, res, queryKey) {
  const found = findQuery(queryKey);
  if (!found || found.session.status !== "running") return json(res, 404, { error: "No running query" });
  try { found.session.queryHandle?.interrupt(); } catch {}
  json(res, 200, { ok: true });
}

// ── GET /sessions (list) ─────────────────────────────────────────────────────
export async function handleList(req, res, panel = "claude-code") {
  try {
    const url = new URL(req.url, "https://localhost");
    const sourceFilter = (url.searchParams.get("source") || "").trim();
    const manifest = loadManifest();
    const onDisk = transcriptSessionIds();
    const sessions = Object.entries(manifest).filter(([, m]) => {
      if ((m.panel === "kimi" ? "kimi" : "claude-code") !== panel) return false;
      const entrySource = m.source || null;
      if (sourceFilter === "all") return true;
      if (sourceFilter === "") return !entrySource;
      return entrySource === sourceFilter;
    }).map(([id, m]) => {
      const found = findQuery(id);
      return {
        sessionId: id,
        title: m.title || m.lastPrompt || "Untitled",
        lastPrompt: m.lastPrompt,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        cwd: m.cwd,
        source: m.source || null,
        pinned: !!m.pinned,
        active: found ? found.session.status === "running" : false,
        resumable: (found ? found.session.status === "running" : false) || onDisk.has(id),
        status: found ? found.session.status : null,
        turnStatus: found ? found.session.turnStatus || null : null,
        lastEventAt: found ? found.session.lastEventAt : null,
        mode: found ? found.session.mode || m.mode || null : m.mode || null,
        ...(panel === "kimi" ? { servingMode: found ? found.session.servingMode || m.servingMode || null : m.servingMode || null } : {}),
      };
    }).sort((a, b) => {
      if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
      return (b.updatedAt || b.createdAt || "").localeCompare(a.updatedAt || a.createdAt || "");
    });
    json(res, 200, sessions);
  } catch (e) {
    json(res, 500, { error: e.message });
  }
}

export function handleDelete(req, res, sessionId) {
  const found = findQuery(sessionId);
  if (found) {
    // A running query is stopped, not just forgotten: marked deleted, it writes
    // no more events or manifest rows, and its closed input lets it end.
    const live = found.session;
    live.deleted = true;
    if (live.status === "running") {
      closeInput(live);
      try { Promise.resolve(live.queryHandle?.interrupt()).catch(() => {}); } catch {}
    }
    for (const sub of live.subscribers) { try { sub.end(); } catch {} }
    live.subscribers.clear();
    activeQueries.delete(found.mapKey);
    deleteEventsFile(found.mapKey);
    if (live.resolvedSessionId) deleteEventsFile(live.resolvedSessionId);
  }
  deleteEventsFile(sessionId);
  const m = loadManifest(); delete m[sessionId]; saveManifest(m);
  json(res, 200, { ok: true });
}

// ── GET /sessions/:id/messages — project the SDK transcript ─────────────────
export async function handleMessages(req, res, sessionId) {
  try {
    const msgs = await getSessionMessages(sessionId);
    const formatted = [];
    for (const msg of msgs) {
      const pt = msg.parent_tool_use_id ? { parentToolUseId: msg.parent_tool_use_id } : {};
      if (msg.type === "user") {
        const blocks = Array.isArray(msg.message?.content) ? msg.message.content : null;
        if (blocks) {
          let textContent = "";
          for (const block of blocks) {
            if (block.type === "text") textContent += block.text;
            else if (block.type === "tool_result") {
              const output = Array.isArray(block.content) ? block.content.map((c) => (c.type === "text" ? c.text : "")).join("") : (typeof block.content === "string" ? block.content : "");
              formatted.push({ type: "tool_result", id: block.tool_use_id, output, ...pt });
            }
          }
          if (textContent) formatted.push({ type: "user", content: textContent, uuid: msg.uuid });
        } else if (typeof msg.message?.content === "string" && msg.message.content) {
          formatted.push({ type: "user", content: msg.message.content, uuid: msg.uuid });
        }
      } else if (msg.type === "assistant" && msg.message?.content) {
        const model = msg.message?.model || null;
        const blocks = Array.isArray(msg.message.content) ? msg.message.content : [];
        for (const block of blocks) {
          if (block.type === "text") formatted.push({ type: "text", content: block.text, ...(model ? { model } : {}), ...pt });
          else if (block.type === "thinking") formatted.push({ type: "thinking", content: block.thinking, ...(model ? { model } : {}), ...pt });
          else if (block.type === "tool_use") formatted.push({ type: "tool_use", tool: block.name, input: block.input, id: block.id, ...pt });
          else if (block.type === "tool_result") {
            const output = Array.isArray(block.content) ? block.content.map((c) => (c.type === "text" ? c.text : "")).join("") : (typeof block.content === "string" ? block.content : "");
            formatted.push({ type: "tool_result", id: block.tool_use_id, output, ...pt });
          }
        }
      } else if (msg.type === "result") {
        formatted.push({
          type: "result",
          turns: msg.num_turns ?? null,
          duration: typeof msg.duration_ms === "number" ? msg.duration_ms / 1000 : null,
          cost: msg.total_cost_usd ?? null,
          usage: msg.usage ?? null,
          stopReason: msg.stop_reason ?? null,
          status: msg.subtype === "success" ? "success" : "error",
        });
      }
    }
    json(res, 200, formatted);
  } catch (e) {
    json(res, 500, { error: e.message });
  }
}

export async function handlePatchSession(req, res, sessionId) {
  const body = await readBody(req);
  const patch = {};
  if (typeof body.title === "string") patch.title = body.title.slice(0, 200);
  if (typeof body.pinned === "boolean") patch.pinned = body.pinned;
  if (Object.keys(patch).length === 0) return json(res, 400, { error: "nothing to patch" });
  const ok = patchManifest(sessionId, patch);
  if (!ok) return json(res, 404, { error: "session not found" });
  json(res, 200, { ok: true, ...patch });
}

export async function handleExport(req, res, sessionId) {
  try {
    const msgs = await getSessionMessages(sessionId).catch(() => []);
    const manifest = loadManifest(); const meta = manifest[sessionId] || {};
    const lines = [];
    lines.push(`# ${meta.title || meta.lastPrompt || "Claude Code Session"}`); lines.push("");
    if (meta.createdAt) lines.push(`_Started: ${meta.createdAt}_`);
    if (meta.cwd) lines.push(`_cwd: \`${meta.cwd}\`_`);
    lines.push("");
    for (const msg of msgs) {
      if (msg.type === "user") {
        const content = Array.isArray(msg.message?.content) ? msg.message.content.map((b) => (b.type === "text" ? b.text : "")).join("") : (typeof msg.message?.content === "string" ? msg.message.content : "");
        if (content) { lines.push(`## User`); lines.push(""); lines.push(content); lines.push(""); }
      } else if (msg.type === "assistant" && msg.message?.content) {
        lines.push(`## Assistant`); lines.push("");
        for (const block of msg.message.content) {
          if (block.type === "thinking") { lines.push("<details><summary>🧠 Thinking</summary>"); lines.push(""); lines.push(block.thinking); lines.push(""); lines.push("</details>"); lines.push(""); }
          else if (block.type === "text") { lines.push(block.text); lines.push(""); }
          else if (block.type === "tool_use") { lines.push(`**Tool:** \`${block.name}\``); lines.push("```json"); lines.push(JSON.stringify(block.input, null, 2)); lines.push("```"); lines.push(""); }
          else if (block.type === "tool_result") {
            const output = Array.isArray(block.content) ? block.content.map((c) => (c.type === "text" ? c.text : "")).join("") : (typeof block.content === "string" ? block.content : "");
            lines.push("**Result:**"); lines.push("```"); lines.push(output); lines.push("```"); lines.push("");
          }
        }
      }
    }
    res.writeHead(200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="claude-code-${sessionId.slice(0, 8)}.md"`,
    });
    res.end(lines.join("\n"));
  } catch (e) {
    json(res, 500, { error: e.message });
  }
}
