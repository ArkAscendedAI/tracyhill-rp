import type { LorebookEntry } from "@tracyhill-rp/contracts";
import { openaiFastModeFor } from "@tracyhill-rp/model-catalog";
import type { ChatRuntime } from "@tracyhill-rp/provider-runtime";
import { parseFirstJson } from "@tracyhill-rp/provider-runtime";

import { recordSystemEvent } from "../system/systemEvents";

export interface ResearcherUsage {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
}

/** One present character for the researcher to rank: the name as the scene gives it, the other names the answer may
 *  use for them (matched, never shown), and whether they are present but unaware of the scene. */
export interface ResearcherPresentCharacter {
  name: string;
  aliases?: string[];
  unaware?: boolean;
}

/** What the scene-present cap sends with the call when the present characters' entries are over it: who is present,
 *  in the scene's order, and the closing part of the last reply, which shows where the scene stands. */
export interface ResearcherPresentRanking {
  characters: ResearcherPresentCharacter[];
  lastReplyEnd: string;
}

export interface ResearcherResult {
  entryIds: string[];
  usage: ResearcherUsage | null;
  /** The present characters (their `name`s as sent) by how much the next reply needs them, most first. Null when no
   *  present list was sent, or when the answer named none of them. */
  focus: string[] | null;
}

/** How much of the last reply's end the ranking call carries: enough to show where the scene stands. */
export const RESEARCHER_REPLY_END_CHARS = 1500;

/** The last `RESEARCHER_REPLY_END_CHARS` characters of a reply, marked with "…" when cut. */
export function replyEnd(text: string, chars = RESEARCHER_REPLY_END_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length > chars ? `…${trimmed.slice(-chars)}` : trimmed;
}

/** How many entries the researcher is shown: this turn's strongest candidates (researcherShortlist). */
export const RESEARCHER_SHORTLIST_SIZE = 100;

/** The researcher's shortlist: entries taken from `lists` in turn, one from each, best first, each entry once, leaving
 *  out those `eligible` refuses, up to `size`. A list that runs out leaves the rest to the others. */
export function researcherShortlist(input: {
  lists: ReadonlyArray<readonly string[]>;
  eligible: (entryId: string) => boolean;
  size: number;
}): string[] {
  const next = input.lists.map(() => 0);
  const out: string[] = [];
  const taken = new Set<string>();
  const takeFrom = (which: number): boolean => {
    const list = input.lists[which]!;
    while (next[which]! < list.length) {
      const id = list[next[which]!++]!;
      if (taken.has(id) || !input.eligible(id)) continue;
      taken.add(id);
      out.push(id);
      return true;
    }
    return false;
  };
  while (out.length < input.size) {
    let took = false;
    for (let which = 0; which < input.lists.length && out.length < input.size; which++) {
      if (takeFrom(which)) took = true;
    }
    if (!took) break;
  }
  return out;
}

/** The instruction every researcher call starts with. Followed by IDS_ONLY_OUTPUT this is the prompt of a call with no
 *  present list. */
const librarianBrief = (maxPicks: number) => `You are a librarian. Given the user's last turn and a list of available lorebook entries (with titles, tags, keys, and short content excerpts), return up to ${maxPicks} entry IDs whose content is likely needed for the assistant's reply. Use the excerpts to judge actual relevance — don't rely on titles alone, since a vague title may hide highly-relevant content and vice versa.`;
const IDS_ONLY_OUTPUT = `Output JSON only: {"ids": ["...", "..."]}.`;
/** What a call with a present list asks for after the brief (exported for the language-law test). */
export const PRESENT_RANKING = `The characters present in the scene are listed in <present_characters>, and <last_reply_end> holds the end of the last reply, where the scene stands now. A character marked (unaware) is in the scene but cannot perceive it. Rank the present characters by how much the assistant's next reply needs them, most needed first, and return them as "focus", each name exactly as listed. Output JSON only: {"ids": ["...", "..."], "focus": ["...", "..."]}.`;

/** The system prompt: today's librarian prompt, or with a present list the same brief and the ranking request. */
export function researcherSystemPrompt(maxPicks: number, ranking: boolean): string {
  return `${librarianBrief(maxPicks)} ${ranking ? PRESENT_RANKING : IDS_ONLY_OUTPUT}`;
}

/** A name from the answer or the present list, compared without list markers, quotes, a trailing note such as
 *  "(unaware)", curly apostrophes, spacing or case. */
function focusKey(text: string): string {
  return text.trim()
    .replace(/^(?:[-*•]|\d+[.)])\s+/u, "")
    .replace(/^["'“”‘’]+|["'“”‘’]+$/gu, "")
    .replace(/\s*\([^()]*\)\s*$/u, "")
    .replace(/[‘’]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase();
}

/** The answer's "focus" as present characters' names, in its order: strings, or objects with a string `name`, matched
 *  to a character's name or one of its aliases; unknown names and repeats are skipped. Null when nothing matched. */
export function mapResearcherFocus(raw: unknown, characters: readonly ResearcherPresentCharacter[]): string[] | null {
  if (!Array.isArray(raw)) return null;
  const byKey = new Map<string, string>();
  for (const c of characters) {
    for (const n of [c.name, ...(c.aliases ?? [])]) {
      const key = focusKey(n);
      if (key && !byKey.has(key)) byKey.set(key, c.name);
    }
  }
  const out: string[] = [];
  for (const item of raw) {
    const text = typeof item === "string" ? item
      : item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string" ? (item as { name: string }).name
      : null;
    if (!text) continue;
    const name = byKey.get(focusKey(text));
    if (name !== undefined && !out.includes(name)) out.push(name);
  }
  return out.length > 0 ? out : null;
}

export async function runResearcherActivation(
  runtime: ChatRuntime | null,
  modelId: string,
  // The entries to show, in order: the turn's shortlist (researcherShortlist).
  entries: LorebookEntry[],
  userTurnText: string,
  maxPicks = 12,
  userId?: string,
  // The chat turn's abort signal (2026-09-04): a user Stop pressed during
  // context assembly ends this call at once instead of after it completes.
  signal?: AbortSignal,
  // Session dial `openaiFastModeEnabled` (2026-09-09), resolved per model.
  openaiFastMode?: boolean | null,
  // The scene-present cap (2026-10-09): with a present list the call also ranks the present characters ("focus").
  // Without one it asks for entry ids only.
  present?: ResearcherPresentRanking | null,
): Promise<ResearcherResult> {
  const ranking = present && present.characters.length > 0 ? present : null;
  if (!runtime) return { entryIds: [], usage: null, focus: null };
  if (signal?.aborted) return { entryIds: [], usage: null, focus: null };

  // The entries the call is shown, and so the only ones a pick may name.
  const shown = entries.filter(e => e.isEnabled && !e.isConstant);
  const available = shown
    .map(e => {
      const keys = Array.isArray(e.keys) && e.keys.length > 0 ? ` | keys=${e.keys.join(",")}` : "";
      const excerpt = (e.content || "").slice(0, 140).replace(/\s+/g, " ").trim();
      const excerptStr = excerpt ? ` | excerpt="${excerpt}${(e.content || "").length > 140 ? "..." : ""}"` : "";
      return `- id=${e.id} | name=${e.name}${e.tag ? ` | tag=${e.tag}` : ""}${keys}${excerptStr}`;
    })
    .join("\n");

  // Nothing left to pick: no call, unless the present characters still need ranking.
  if (!available && !ranking) return { entryIds: [], usage: null, focus: null };

  const systemPrompt = researcherSystemPrompt(maxPicks, ranking !== null);

  const userMessage = ranking
    ? `<last_user_turn>${userTurnText}</last_user_turn>\n<last_reply_end>${ranking.lastReplyEnd}</last_reply_end>\n<present_characters>\n${ranking.characters.map((c) => `- ${c.name}${c.unaware ? " (unaware)" : ""}`).join("\n")}\n</present_characters>\n<available_entries>\n${available}\n</available_entries>`
    : `<last_user_turn>${userTurnText}</last_user_turn>\n<available_entries>\n${available}\n</available_entries>`;

  try {
    let responseText = "";
    let capturedUsage: ResearcherUsage | null = null;
    await runtime.streamChat({
      modelId,
      systemPrompt,
      messages: [{ role: "user", content: userMessage, attachments: [] }],
      temperature: 0,
      thinkingMode: "off",
      thinkingBudget: null,
      effort: null,
      cacheTtl: "off",
      speed: openaiFastModeFor(modelId, openaiFastMode),
      requestId: `researcher-${Date.now()}`,
      signal,
    }, {
      onStart: () => {},
      onDelta: (delta) => { responseText += delta; },
      onReset: () => { responseText = ""; },
      onThinkingDelta: () => {},
      onComplete: (result) => {
        capturedUsage = {
          modelId,
          inputTokens: result.usage.inputTokens ?? 0,
          outputTokens: result.usage.outputTokens ?? 0,
        };
      },
    });

    // Robust parse: extract the first balanced {…} object, tolerating any
    // preamble/trailing content the model (esp. -bridge variants) emits around it
    // — the old greedy /\{[\s\S]*\}/ ran past the object and threw on trailing text.
    const parsed = parseFirstJson<{ ids?: unknown; focus?: unknown }>(responseText, "{");
    const ids = parsed && Array.isArray(parsed.ids) ? parsed.ids : null;
    const focus = ranking && parsed ? mapResearcherFocus(parsed.focus, ranking.characters) : null;
    if (!parsed || (ids === null && focus === null)) {
      // No-silent-failures: BOTH unparseable and EMPTY completions are recorded.
      // The old `length > 0` gate meant a bridge hiccup that completed with zero
      // text skipped activation with no event at all.
      if (userId) {
        const empty = responseText.trim().length === 0;
        recordSystemEvent({
          userId, source: "researcher", severity: "warn",
          message: empty
            ? `researcher returned empty output (${modelId}) — activation skipped this turn`
            : `researcher returned unparseable output (${modelId}) — activation skipped this turn`,
          details: { responseLen: responseText.length, head: responseText.slice(0, 200), tail: responseText.slice(-160) },
        });
      }
      return { entryIds: [], usage: capturedUsage, focus: null };
    }
    // Asked for a ranking and given none that names a present character: the engine falls back to its own order, and
    // the event says why.
    if (ranking && focus === null && userId) {
      recordSystemEvent({
        userId, source: "researcher", severity: "warn",
        message: `researcher returned no usable ranking of the present characters (${modelId}); the present-character guarantee used its fallback order this turn`,
        details: { characters: ranking.characters.length, head: responseText.slice(0, 200) },
      });
    }
    const validIds = new Set(shown.map(e => e.id));
    const entryIds = (ids ?? []).filter((id): id is string => typeof id === "string" && validIds.has(id)).slice(0, maxPicks);
    return { entryIds, usage: capturedUsage, focus };
  } catch (err) {
    // A user Stop mid-assembly aborts this call through the turn's signal —
    // not a researcher failure, nothing to record.
    if (signal?.aborted) return { entryIds: [], usage: null, focus: null };
    // No-silent-failures: a dead researcher quietly weakens retrieval — record it.
    if (userId) {
      recordSystemEvent({
        userId,
        source: "researcher",
        message: `researcher activation failed (${modelId}): ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return { entryIds: [], usage: null, focus: null };
  }
}
