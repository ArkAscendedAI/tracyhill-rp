import { readdirSync } from "fs";
import { EVENTS_DIR } from "./config.js";
import { appendEventToFile, maxEventIdx, readEventsFromFile } from "./events.js";
import { loadManifest } from "./manifest.js";
import { cacheHydrated } from "./state.js";

export function hydrateSessionFromEvents(key, diskEvents, interrupted) {
  let resolvedSessionId = null;
  let lastTs = 0;
  let mode = null;
  let initInfo = null;
  let lastContextUsage = null;
  let schemaPanel = null;
  const tasks = new Map();
  for (const row of diskEvents) {
    if (row.event === "schema" && row.data?.panel) schemaPanel = row.data.panel;
    if (row.ts && row.ts > lastTs) lastTs = row.ts;
    if (row.data?.sessionId) resolvedSessionId = row.data.sessionId;
    if (row.event === "system") {
      mode = row.data?.mode ?? mode;
      initInfo = {
        cwd: row.data?.cwd, model: row.data?.model, tools: row.data?.tools,
        slashCommands: row.data?.slashCommands || [], skills: row.data?.skills || [],
        outputStyle: row.data?.outputStyle || null, claudeCodeVersion: row.data?.claudeCodeVersion || null,
        mcpServers: [], fastModeState: row.data?.fastModeState || null,
      };
    }
    if (row.event === "mode_change" && row.data?.mode) mode = row.data.mode;
    if (row.event === "context_usage") lastContextUsage = row.data;
    if (row.event === "task_started" || row.event === "task_progress" || row.event === "task_updated") {
      tasks.set(row.data?.taskId, { ...row.data, status: "running" });
    }
    if (row.event === "task_notification" && tasks.has(row.data?.taskId)) {
      tasks.get(row.data.taskId).status = row.data.status;
    }
  }
  const events = diskEvents.map((r) => ({ idx: r.idx, event: r.event, data: r.data }));
  let nextIdx = maxEventIdx(diskEvents) + 1;
  let status = "complete";
  let error = null;
  const last = diskEvents[diskEvents.length - 1];
  if (interrupted) {
    status = "error";
    error = "Bridge restarted — query interrupted";
    const errIdx = nextIdx++;
    const errData = { message: error };
    events.push({ idx: errIdx, event: "error", data: errData });
    appendEventToFile(key, errIdx, "error", errData, Date.now());
    const doneIdx = nextIdx++;
    const doneData = { status: "error", sessionId: resolvedSessionId };
    events.push({ idx: doneIdx, event: "done", data: doneData });
    appendEventToFile(key, doneIdx, "done", doneData, Date.now());
  } else if (last?.event === "done") {
    status = last.data?.status || "complete";
    if (status === "error") error = "Query ended with error";
  }
  // The panel and Kimi's serving mode: the schema event names a Kimi session,
  // and the manifest carries both for any session that got an SDK id.
  const sessionKey = resolvedSessionId || (key.startsWith("pending-") ? null : key);
  const entry = sessionKey ? loadManifest()[sessionKey] : null;
  const panel = (schemaPanel || entry?.panel) === "kimi" ? "kimi" : "claude-code";
  return {
    panel,
    servingMode: panel === "kimi" ? entry?.servingMode || "api" : null,
    events, nextIdx, status, error,
    turnStatus: "idle",
    subscribers: new Set(), queryHandle: null,
    originalQueryKey: key,
    resolvedSessionId: resolvedSessionId || (key.startsWith("pending-") ? null : key),
    prompt: "", cwd: "", filePaths: [],
    mode, researchBash: false, model: null, effort: null, source: null, oneShot: false,
    startedAt: lastTs ? new Date(lastTs).toISOString() : new Date().toISOString(),
    lastEventAt: lastTs || Date.now(),
    pendingQuestions: new Map(), pendingPlan: null, pushEventRef: null, lastUserMessageId: null,
    currentTurnText: "",
    inputQueue: [], inputWaiter: null, inputClosed: true,
    initInfo, lastContextUsage, suggestions: [], tasks,
  };
}

export function recoverFromDisk() {
  try {
    const files = readdirSync(EVENTS_DIR).filter((f) => f.endsWith(".jsonl"));
    const now = Date.now();
    let recovered = 0, interruptedCount = 0;
    for (const file of files) {
      const key = file.replace(/\.jsonl$/, "");
      const disk = readEventsFromFile(key);
      if (disk.length === 0) continue;
      const last = disk[disk.length - 1];
      const isDone = last?.event === "done";
      const lastTs = last?.ts || 0;
      if (isDone && (now - lastTs) > 2 * 3600 * 1000) continue;
      const s = hydrateSessionFromEvents(key, disk, !isDone);
      if (!isDone) interruptedCount++;
      cacheHydrated(s.resolvedSessionId || key, s);
      recovered++;
    }
    console.log(`[recovery] loaded ${recovered} session(s) from disk (${interruptedCount} marked interrupted)`);
  } catch (e) {
    console.error(`[recovery] failed: ${e.message}`);
  }
}
