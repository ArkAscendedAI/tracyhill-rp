import { appendFileSync, copyFileSync, readFileSync, renameSync, unlinkSync, existsSync, writeFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { EVENTS_DIR, RETENTION_DAYS, EVENTS_MAX_MB } from "./config.js";

// Per-token deltas + transport noise: needed only for the LIVE preview, never for
// reconstructing the transcript (consolidated events carry the full content).
// Skipped on replay (handleStream) and stripped from finished files (compaction).
export const REPLAY_SKIP = new Set(["text_delta", "thinking_delta", "input_delta", "block_stop", "tool_progress", "keepalive"]);

// Event schema v2. Persistence format per line is unchanged from v1
// ({idx, event, data, ts}); v2 files open with a `schema {version:2}` event.
// All consumers ignore unknown event names, so v1 files replay fine here and
// v2 files would not break v1 consumers.
export const EVENT_SCHEMA_VERSION = 2;

export function eventsPathFor(key) { return join(EVENTS_DIR, `${key}.jsonl`); }

export function appendEventToFile(queryKey, idx, event, data, ts) {
  try { appendFileSync(eventsPathFor(queryKey), JSON.stringify({ idx, event, data, ts }) + "\n"); }
  catch (e) { console.error(`[events] append ${queryKey}: ${e.message}`); }
}

export function renameEventsFile(oldKey, newKey) {
  if (oldKey === newKey) return;
  try { const o = eventsPathFor(oldKey), n = eventsPathFor(newKey); if (existsSync(o)) renameSync(o, n); }
  catch (e) { console.error(`[events] rename ${oldKey}→${newKey}: ${e.message}`); }
}

export function deleteEventsFile(key) { try { unlinkSync(eventsPathFor(key)); } catch {} }

// Every event of a session file carries a number assigned once, from one counter
// per file, and never rewritten: the numbers increase in file order (compaction
// may leave gaps). Clients resume a stream from the last number they saw.
export function maxEventIdx(rows) {
  let max = -1;
  for (const r of rows) if (Number.isInteger(r?.idx) && r.idx > max) max = r.idx;
  return max;
}

function increasingInFileOrder(rows) {
  let prev = -1;
  for (const r of rows) {
    if (!Number.isInteger(r?.idx) || r.idx <= prev) return false;
    prev = r.idx;
  }
  return true;
}

function parseEventLines(raw) {
  const out = [];
  for (const line of raw.split("\n")) { if (!line.trim()) continue; try { out.push(JSON.parse(line)); } catch {} }
  return out;
}

const RENUMBER_BACKUP = ".pre-renumber";

// A file written before the one-counter rule can hold overlapping runs of
// numbers. It is renumbered once, in file order: the new file is written beside
// it and renamed over it, and the original is kept beside it until the new one
// reads back whole.
function renumberEventsFile(path, rows) {
  const renumbered = rows.map((r, i) => ({ ...r, idx: i }));
  const backup = path + RENUMBER_BACKUP;
  const tmp = path + ".renumber.tmp";
  try {
    copyFileSync(path, backup);
    writeFileSync(tmp, renumbered.map((r) => JSON.stringify(r)).join("\n") + "\n");
    renameSync(tmp, path);
    const check = parseEventLines(readFileSync(path, "utf8"));
    if (check.length !== renumbered.length || !increasingInFileOrder(check)) throw new Error("the renumbered file did not read back");
    unlinkSync(backup);
    console.log(`[events] renumbered ${path} in file order (${renumbered.length} events)`);
  } catch (e) {
    console.error(`[events] renumber ${path}: ${e.message}`);
    try { if (existsSync(backup)) renameSync(backup, path); } catch {}
    try { unlinkSync(tmp); } catch {}
  }
  return renumbered;
}

export function readEventsFromFile(key) {
  const path = eventsPathFor(key);
  let raw;
  try { raw = readFileSync(path, "utf8"); } catch { return []; }
  const rows = parseEventLines(raw);
  if (!increasingInFileOrder(rows)) return renumberEventsFile(path, rows);
  if (existsSync(path + RENUMBER_BACKUP)) { try { unlinkSync(path + RENUMBER_BACKUP); } catch {} }
  return rows;
}

// Loads a resumed session's earlier turns into its in-memory log, each with its
// own number, and continues the file's counter. A replayed `done` would end the
// client's live view mid-history and a second `schema` is redundant, so both
// stay on disk only.
export function preloadPriorEvents(session, key) {
  const rows = readEventsFromFile(key);
  session.events = rows.filter((r) => r.event !== "done" && r.event !== "schema").map((r) => ({ idx: r.idx, event: r.event, data: r.data }));
  session.nextIdx = maxEventIdx(rows) + 1;
}

// ── Retention ────────────────────────────────────────────────────────────────

// Rewrite a FINISHED session's event file with the delta/noise events stripped.
// Lossless for the panel: replay already skips REPLAY_SKIP, so the compacted file
// reproduces the exact same transcript at a fraction of the size (deltas are
// most of a long session's file). Atomic (temp + rename). Best-effort.
export function compactEventsFile(key) {
  const path = eventsPathFor(key);
  let raw;
  try { raw = readFileSync(path, "utf8"); } catch { return null; }
  const kept = [];
  let dropped = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { kept.push(line); continue; }
    if (REPLAY_SKIP.has(ev.event)) { dropped++; continue; }
    kept.push(line);
  }
  if (dropped === 0) return null; // nothing to gain
  try {
    const tmp = path + ".tmp";
    writeFileSync(tmp, kept.join("\n") + (kept.length ? "\n" : ""));
    renameSync(tmp, path);
    return { dropped, kept: kept.length };
  } catch (e) { console.error(`[events] compact ${key}: ${e.message}`); return null; }
}

// Delete event files older than RETENTION_DAYS, then (if the dir still exceeds
// EVENTS_MAX_MB) the oldest files until under the cap. `isActive(base)` guards
// in-flight/recent sessions from deletion. The SDK store remains authoritative,
// so a deleted replay file degrades gracefully to /messages on reopen.
export function pruneEventsDir(isActive = () => false) {
  let files;
  try { files = readdirSync(EVENTS_DIR).filter((f) => f.endsWith(".jsonl")); } catch { return; }
  const now = Date.now();
  const maxAge = RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const maxBytes = EVENTS_MAX_MB * 1024 * 1024;
  const entries = [];
  for (const f of files) {
    const base = f.replace(/\.jsonl$/, "");
    if (isActive(base)) continue; // never touch active/recent sessions
    let st; try { st = statSync(join(EVENTS_DIR, f)); } catch { continue; }
    entries.push({ f, base, mtime: st.mtimeMs, size: st.size });
  }
  let deletedAge = 0, deletedCap = 0, freed = 0;
  // 1) age-based
  const survivors = [];
  for (const e of entries) {
    if (now - e.mtime > maxAge) { try { unlinkSync(join(EVENTS_DIR, e.f)); deletedAge++; freed += e.size; } catch {} }
    else survivors.push(e);
  }
  // 2) size-cap: drop oldest survivors until under the cap
  let total = survivors.reduce((s, e) => s + e.size, 0);
  if (total > maxBytes) {
    survivors.sort((a, b) => a.mtime - b.mtime); // oldest first
    for (const e of survivors) {
      if (total <= maxBytes) break;
      try { unlinkSync(join(EVENTS_DIR, e.f)); deletedCap++; freed += e.size; total -= e.size; } catch {}
    }
  }
  if (deletedAge || deletedCap) {
    console.log(`[events] prune: deleted ${deletedAge} aged + ${deletedCap} over-cap file(s), freed ${(freed / 1048576).toFixed(1)}MB; ${survivors.length - deletedCap} remain`);
  }
}
