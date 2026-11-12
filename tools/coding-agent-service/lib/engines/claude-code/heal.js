import { readFileSync, writeFileSync, renameSync, existsSync, readdirSync } from "fs";
import { join } from "path";
import { SDK_PROJECTS_ROOT } from "./config.js";

// ── Auto-heal: strip stale cross-model thinking blocks before resume ──
// Extended-thinking blocks carry model-specific signatures that Anthropic
// requires be replayed byte-identical. If a session's transcript holds thinking
// blocks authored by a model other than the one now being resumed (e.g. the
// user switched Opus 4.7 <-> 4.8 mid-session via the model picker), the API
// rejects the resume with "thinking blocks cannot be modified". Thinking from
// prior completed turns is optional to resend, so we transparently strip it and
// re-stitch the uuid/parentUuid chain. Idempotent, logged, integrity-gated.
const THINKING_TYPES = new Set(["thinking", "redacted_thinking"]);

export function findTranscriptPath(sessionId) {
  try {
    for (const dir of readdirSync(SDK_PROJECTS_ROOT)) {
      const fp = join(SDK_PROJECTS_ROOT, dir, `${sessionId}.jsonl`);
      if (existsSync(fp)) return fp;
    }
  } catch {}
  return null;
}

// The ids of every conversation that still has a transcript on disk.
export function transcriptSessionIds() {
  const ids = new Set();
  try {
    for (const dir of readdirSync(SDK_PROJECTS_ROOT)) {
      let names; try { names = readdirSync(join(SDK_PROJECTS_ROOT, dir)); } catch { continue; }
      for (const name of names) if (name.endsWith(".jsonl")) ids.add(name.slice(0, -6));
    }
  } catch {}
  return ids;
}

// Set of models that authored any thinking block in the transcript.
function thinkingAuthorModels(lines) {
  const models = new Set();
  for (const ln of lines) {
    let o; try { o = JSON.parse(ln); } catch { continue; }
    const m = o && o.message;
    if (o.type === "assistant" && m && Array.isArray(m.content) && m.content.some(b => THINKING_TYPES.has(b && b.type)))
      models.add(m.model || "<unknown>");
  }
  return models;
}

// Drop thinking blocks; delete now-empty assistant entries and re-point the
// parentUuid of every orphaned child to the deleted entry's parent.
function stripThinkingAndRestitch(lines) {
  const deletedMap = new Map(); // uuid -> parentUuid
  let removed = 0;
  const parsed = lines.map(raw => { let o = null; try { o = JSON.parse(raw); } catch {} return { raw, o, drop: false, edited: false }; });
  for (const e of parsed) {
    const o = e.o; if (!o) continue;
    const m = o.message;
    if (o.type === "assistant" && m && Array.isArray(m.content)) {
      const kept = m.content.filter(b => !THINKING_TYPES.has(b && b.type));
      const cut = m.content.length - kept.length;
      if (cut > 0) {
        removed += cut;
        if (kept.length === 0) { e.drop = true; deletedMap.set(o.uuid, o.parentUuid ?? null); }
        else { m.content = kept; e.edited = true; }
      }
    }
  }
  const resolveParent = p => { const seen = new Set(); while (p != null && deletedMap.has(p)) { if (seen.has(p)) break; seen.add(p); p = deletedMap.get(p); } return p; };
  const out = [];
  for (const e of parsed) {
    if (e.drop) continue;
    const o = e.o;
    if (o && Object.prototype.hasOwnProperty.call(o, "parentUuid")) {
      const np = resolveParent(o.parentUuid ?? null);
      if (np !== (o.parentUuid ?? null)) { o.parentUuid = np; e.edited = true; }
    }
    out.push(e.edited ? JSON.stringify(o) : e.raw);
  }
  return { out, removed };
}

// Heal a session's transcript when it carries thinking blocks from a model
// other than requestedModel. No-op when model unknown or no stale thinking.
// Never throws — a heal failure logs and lets the (possibly failing) resume run.
export function healStaleThinking(sessionId, requestedModel) {
  if (!requestedModel) return { healed: false };
  try {
    const path = findTranscriptPath(sessionId);
    if (!path) return { healed: false };
    const lines = readFileSync(path, "utf8").replace(/\n$/, "").split("\n");
    const models = thinkingAuthorModels(lines);
    if (models.size === 0) return { healed: false };
    if (!(models.size > 1 || !models.has(requestedModel))) return { healed: false };
    const { out, removed } = stripThinkingAndRestitch(lines);
    // integrity gate: no residual thinking, no dangling parentUuid
    const uuids = new Set();
    for (const s of out) { try { const o = JSON.parse(s); if (o.uuid) uuids.add(o.uuid); } catch {} }
    for (const s of out) {
      let o; try { o = JSON.parse(s); } catch { return { healed: false, error: "parse" }; }
      if (o.parentUuid != null && !uuids.has(o.parentUuid)) return { healed: false, error: "dangling" };
    }
    writeFileSync(`${path}.prethinkheal`, lines.join("\n") + "\n", "utf8"); // rolling backup
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, out.join("\n") + "\n", "utf8");
    renameSync(tmp, path);
    console.log(`[thinkheal] ${sessionId}: stripped ${removed} stale thinking block(s); models=[${[...models].join(",")}] -> ${requestedModel}`);
    return { healed: true, removed, modelsBefore: [...models] };
  } catch (e) {
    console.error(`[thinkheal] ${sessionId}: heal failed (continuing): ${e && e.message}`);
    return { healed: false, error: e && e.message };
  }
}

// ── Auto-heal: neutralize assistant messages that serialize empty on the wire ─
// Kimi K3 is thinking-always-on, so many turns are a thinking block with no
// text and no tool_use. The CLI/Moonshot gateway drops prior-turn thinking when
// building the request, and a thinking-only assistant message then serializes to
// EMPTY content — Moonshot rejects the whole request with "the message at
// position N with role 'assistant' must not be empty". Compaction is disabled on
// this endpoint, so the poisoned history replays verbatim on every send and the
// 400 repeats: the session is stuck. healStaleThinking does NOT cover
// this: it only fires on a cross-model mismatch and, when it does, strips ALL
// thinking (which K3's preserved-thinking-history training needs kept).
//
// Fix is surgical and additive: append a minimal non-whitespace text block to
// any assistant message that would be empty once thinking is dropped. Thinking
// blocks stay byte-identical (signatures intact); message count, ordering, and
// parentUuid chains are untouched, so this is structurally the safest possible
// transform. Idempotent (a backfilled message is no longer empty) and runs on
// every panel resume regardless of model.
const EMPTY_BACKFILL_TEXT = ".";

// A block that survives as real content on the wire (thinking is dropped, so it
// does not count; text must be non-whitespace or the gateway trims it to empty).
function isSubstantiveBlock(b) {
  if (!b || typeof b !== "object") return false;
  if (THINKING_TYPES.has(b.type)) return false;
  if (b.type === "text") return typeof b.text === "string" && b.text.trim().length > 0;
  return true; // tool_use, tool_result-in-assistant (unusual), images, etc.
}

// Would this assistant message reach Moonshot as empty content?
function assistantSerializesEmpty(message) {
  if (!message || message.role !== "assistant") return false;
  const c = message.content;
  if (typeof c === "string") return c.trim().length === 0;
  if (!Array.isArray(c)) return c == null;
  return !c.some(isSubstantiveBlock);
}

export function healEmptyAssistant(sessionId) {
  try {
    const path = findTranscriptPath(sessionId);
    if (!path) return { healed: false };
    const lines = readFileSync(path, "utf8").replace(/\n$/, "").split("\n");
    let patched = 0;
    const out = lines.map((raw) => {
      let o; try { o = JSON.parse(raw); } catch { return raw; }
      if (o && o.type === "assistant" && o.message && assistantSerializesEmpty(o.message)) {
        const content = Array.isArray(o.message.content) ? o.message.content.slice() : [];
        content.push({ type: "text", text: EMPTY_BACKFILL_TEXT });
        o.message.content = content;
        patched += 1;
        return JSON.stringify(o);
      }
      return raw;
    });
    if (patched === 0) return { healed: false };
    // integrity gate: every emitted line must still parse
    for (const s of out) { try { JSON.parse(s); } catch { return { healed: false, error: "parse" }; } }
    writeFileSync(`${path}.preemptyheal`, lines.join("\n") + "\n", "utf8"); // rolling backup
    const tmp = `${path}.tmp-empty`;
    writeFileSync(tmp, out.join("\n") + "\n", "utf8");
    renameSync(tmp, path);
    console.log(`[emptyheal] ${sessionId}: backfilled ${patched} empty assistant message(s)`);
    return { healed: true, patched };
  } catch (e) {
    console.error(`[emptyheal] ${sessionId}: heal failed (continuing): ${e && e.message}`);
    return { healed: false, error: e && e.message };
  }
}
