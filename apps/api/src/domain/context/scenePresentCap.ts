// The present-character guarantee's token cap (2026-10-09; the session dial scenePresentGuaranteeTokens, "Present-
// character guarantee" in the Engine dialog). The scene-present guarantee forces every present character's entries
// into context ahead of every scored entry, and in a crowded scene those entries can take most of the retrieval
// budget. With the dial above 0 and the present characters' entries over it, the characters are ranked by how much
// the next reply needs them (the researcher's order, or the mention order below), guaranteed in that order while they
// fit, and the others compete for the budget at PRESENT_COMPETING_SCORE. The dial at 0 keeps the guarantee whole.
import type { ScoredCandidate } from "./budgetPruner";
import { coresOfNowEntries } from "./characterNow";
import type { PresentPerson } from "./retrievalScoring";

/** The score a present character's entry competes at when the cap leaves it out of the guarantee (its own score when
 *  higher): the sticky carry's level, above a cold trigger (at most 800) and a keyword hit on one or two keys with no
 *  fresh mention, below every semantic hit (900 + cosine × 100), a keyword hit on two or more keys in the user's turn
 *  (910 and up), a constant (1,000, always included anyway) and the researcher's picks (1,100); any other keyword hit
 *  (800, plus 25 a key up to 100, plus 60 or 30 for a fresh mention, plus up to 50 for recency) falls either side. The present
 *  entries are placed first, so they keep a tie. The researcher's ranking has already guaranteed the characters the
 *  reply needs most; the others yield to entries with stronger evidence. At a score above every scored entry (1,050)
 *  the left-out cores of a crowded scene are all still delivered and the cap frees nothing; at 900 most of them give
 *  way to scored entries. */
export const PRESENT_COMPETING_SCORE = 900;

/** A present character as the cap ranks them: the scoring job's person, with the entries the guarantee would force
 *  (constants and present-unaware entries past their own cap left out), their tokens and their place in the list. */
export interface CapPerson extends PresentPerson {
  tokens: number;
  /** Position in the scene's list: the present names first, then the present-unaware ones. */
  index: number;
}

/** The order used without the researcher's: the characters the user's turn names, first mention first; then those
 *  the last reply names, most mentions first; then the rest in the scene's order. */
export function fallbackOrder<T extends Pick<CapPerson, "firstInUserTurn" | "mentionsInReply" | "index">>(people: readonly T[]): T[] {
  const named = people.filter((p) => p.firstInUserTurn >= 0).sort((a, b) => a.firstInUserTurn - b.firstInUserTurn || a.index - b.index);
  const inReply = people.filter((p) => p.firstInUserTurn < 0 && p.mentionsInReply > 0).sort((a, b) => b.mentionsInReply - a.mentionsInReply || a.index - b.index);
  const rest = people.filter((p) => p.firstInUserTurn < 0 && p.mentionsInReply <= 0).sort((a, b) => a.index - b.index);
  return [...named, ...inReply, ...rest];
}

/** The researcher's order: the characters it ranked, in its order, then the ones it left out in `fallback`'s order. */
export function orderByFocus<T extends { name: string }>(fallback: readonly T[], focus: readonly string[]): T[] {
  const ranked: T[] = [];
  for (const name of focus) {
    const person = fallback.find((p) => p.name === name);
    if (person && !ranked.includes(person)) ranked.push(person);
  }
  return [...ranked, ...fallback.filter((p) => !ranked.includes(p))];
}

/** Where the cap's order came from: the researcher's ranking, or the fallback order and why. */
export type PresentOrderSource =
  | { by: "researcher" }
  | { by: "fallback"; reason: "dry-run" | "no-network" | "researcher-off" | "researcher-unavailable" | "no-ranking" };

const FALLBACK_REASON: Record<Extract<PresentOrderSource, { by: "fallback" }>["reason"], string> = {
  "dry-run": "this is a preview",
  "no-network": "this preview makes no model calls",
  "researcher-off": "the researcher is off",
  "researcher-unavailable": "no researcher model is available",
  "no-ranking": "the researcher gave no usable ranking",
};

/** The turn's context note when the cap applied: how many present characters were guaranteed and in what order, and
 *  each one that was not, with whether the budget still delivered their entries. */
export function describePresentCap(input: {
  cap: number;
  /** Present characters the cap ranked. */
  ranked: number;
  guaranteed: number;
  /** Tokens of the guaranteed characters' entries. */
  tokens: number;
  competing: ReadonlyArray<{ name: string; delivered: "all" | "some" | "none" }>;
  order: PresentOrderSource;
}): string {
  const order = input.order.by === "researcher"
    ? "ranked by the researcher"
    : `ranked by who your turn names, then who the last reply names most, then the scene's list, because ${FALLBACK_REASON[input.order.reason]}`;
  const outcome = { all: "included", some: "partly included", none: "dropped" } as const;
  const others = input.competing.map((c) => `${c.name} (${outcome[c.delivered]})`).join(", ");
  return `Present-character guarantee capped at ${input.cap} tokens: ${input.guaranteed} of ${input.ranked} present characters guaranteed (${input.tokens} tokens), ${order}. Not guaranteed, so they competed for the retrieval budget: ${others}.`;
}

/** A left-out character's entries in the order they are offered to the budget, each competing on its own: a core
 *  before its Now entry. The Now entries go after the character's other entries, and a core competes at least at its
 *  Now entry's score, so a budget with room for only one of the two takes the core, the character's identity and
 *  voice, rather than a present tense with no one behind it. */
export function coreBeforeNow(candidates: readonly ScoredCandidate[]): ScoredCandidate[] {
  const coreOf = coresOfNowEntries(candidates.map((c) => c.entry));
  if (coreOf.size === 0) return [...candidates];
  const nowScore = new Map<ScoredCandidate["entry"], number>();
  for (const c of candidates) {
    const core = coreOf.get(c.entry);
    if (core) nowScore.set(core, Math.max(nowScore.get(core) ?? -Infinity, c.score));
  }
  const offered = candidates.map((c) => (nowScore.has(c.entry) ? { ...c, score: Math.max(c.score, nowScore.get(c.entry)!) } : c));
  return [...offered.filter((c) => !coreOf.has(c.entry)), ...offered.filter((c) => coreOf.has(c.entry))];
}

/** Guarantees the characters of `ordered` in turn while the guaranteed tokens stay within `cap`. One that would cross
 *  it is skipped and a smaller one after it can still fit, as in the thread guarantee. The first is always
 *  guaranteed, even when it alone is over the cap. `competing` keeps the ranked order. */
export function selectWithinCap<T extends { tokens: number }>(ordered: readonly T[], cap: number): { guaranteed: T[]; competing: T[]; tokens: number } {
  const guaranteed: T[] = [];
  const competing: T[] = [];
  let tokens = 0;
  for (const person of ordered) {
    if (guaranteed.length === 0 || tokens + person.tokens <= cap) {
      guaranteed.push(person);
      tokens += person.tokens;
    } else {
      competing.push(person);
    }
  }
  return { guaranteed, competing, tokens };
}
