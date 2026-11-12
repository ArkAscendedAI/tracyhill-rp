// A generated corpus is planned first, then written a few entries at a time: on a large cast the whole corpus in one
// reply can outgrow the reply's output allowance, and the reply then holds thinking and no text.
import { characterBaseName, isNowEntry, normalizeWizardCorpusName, nowEntryName } from "@tracyhill-rp/contracts";
import { parseFirstJson } from "@tracyhill-rp/provider-runtime";

import type { WizardCorpusPlanEntry } from "../../../api/src/domain/wizard/wizardRunRepository";

/** The tags a corpus entry takes. `threads` and `archived` belong to the runtime and are never planned. */
export const CORPUS_TAGS = ["characters", "locations", "factions", "events", "lore", "rules"] as const;

/** At most this many entries in a plan; the corpus prompt's own target for a large cast tops out at 120. */
export const CORPUS_PLAN_MAX_ENTRIES = 150;

/** A batch's size in weight: a characters entry carries the most text (voice, attire, drive seeds), an antagonist a
 *  scheme as well, and any other entry is short. Twelve is about four characters or a dozen places and rules. */
export const CORPUS_BATCH_WEIGHT = 12;

/** Batches written at once, as the lorebook import writes its own. */
export const CORPUS_BATCH_CONCURRENCY = 3;

export function plannedEntryWeight(entry: WizardCorpusPlanEntry): number {
  if (entry.tag !== "characters" || isNowEntry(entry)) return 1;
  return entry.antagonist ? 4 : 3;
}

/** What a Now entry the plan adds covers. */
export function nowEntryAbout(coreName: string): string {
  return `${coreName}'s present at the campaign's opening: where they are and what they are doing, their condition, how things stand with the others, and what they know that the first scenes depend on.`;
}

/** A character's core: a "characters" entry named for the character alone (no annotation), not the player character's. */
function isPlannedCore(entry: WizardCorpusPlanEntry): boolean {
  return entry.tag === "characters" && !entry.playerCharacter && !isNowEntry(entry) && characterBaseName(entry.name) === entry.name.trim();
}

/**
 * The plan with each character's Now entry right after their core. A character is kept in a core and a Now entry
 * ("<Name> — Now", their present tense), so every core the plan holds gets one: the plan's own when it has it, else a
 * new one planned here. The player character gets none (the player writes their present), and a Now entry for them is
 * left out. A Now entry whose core the plan does not hold stays where it was.
 */
export function withNowEntries(plan: WizardCorpusPlanEntry[]): WizardCorpusPlanEntry[] {
  const baseKey = (name: string) => normalizeWizardCorpusName(characterBaseName(name));
  const cores = new Set(plan.filter(isPlannedCore).map((entry) => baseKey(entry.name)));
  const playerCharacters = new Set(plan.filter((entry) => entry.playerCharacter).map((entry) => baseKey(entry.name)));
  const plannedNow = new Map(plan.filter((entry) => isNowEntry(entry)).map((entry) => [baseKey(entry.name), entry] as const));
  const out: WizardCorpusPlanEntry[] = [];
  for (const entry of plan) {
    if (isNowEntry(entry)) {
      const key = baseKey(entry.name);
      if (!cores.has(key) && !playerCharacters.has(key)) out.push(entry);
      continue;
    }
    out.push(entry);
    if (!isPlannedCore(entry)) continue;
    const key = baseKey(entry.name);
    out.push(plannedNow.get(key) ?? { name: nowEntryName(entry.name), tag: "characters", isConstant: false, antagonist: false, about: nowEntryAbout(entry.name) });
    plannedNow.delete(key);
  }
  return out;
}

/**
 * The plan in a reply: every object with a name, under a known tag (an unknown or reserved one reads as `lore`), one
 * entry per name, at most CORPUS_PLAN_MAX_ENTRIES. Null when the reply holds no JSON array, so the caller can ask
 * again; an empty array is an empty plan.
 */
export function parseCorpusPlan(text: string): WizardCorpusPlanEntry[] | null {
  const parsed = parseFirstJson<unknown>(text, "[");
  if (!Array.isArray(parsed)) return null;
  const seen = new Set<string>();
  const plan: WizardCorpusPlanEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name.trim().replace(/\s+/g, " ") : "";
    if (!name) continue;
    const key = normalizeWizardCorpusName(name);
    if (seen.has(key)) continue;
    seen.add(key);
    const tagText = typeof raw.tag === "string" ? raw.tag.trim().toLowerCase() : "";
    const tag = (CORPUS_TAGS as readonly string[]).includes(tagText) ? tagText : "lore";
    plan.push({
      name,
      tag,
      isConstant: raw.isConstant === true,
      antagonist: tag === "characters" && raw.antagonist === true,
      about: typeof raw.about === "string" ? raw.about.trim().slice(0, 400) : "",
      ...(tag === "characters" && raw.playerCharacter === true ? { playerCharacter: true } : {}),
    });
    if (plan.length >= CORPUS_PLAN_MAX_ENTRIES) break;
  }
  return plan;
}

/** The entries to write, in plan order, grouped into batches of at most `maxWeight` (an entry heavier than that is a
 *  batch of its own). A Now entry stays in its core's batch, so the two are written together. */
export function batchPlannedEntries(entries: WizardCorpusPlanEntry[], maxWeight = CORPUS_BATCH_WEIGHT): WizardCorpusPlanEntry[][] {
  const batches: WizardCorpusPlanEntry[][] = [];
  let current: WizardCorpusPlanEntry[] = [];
  let weight = 0;
  for (const entry of entries) {
    const w = plannedEntryWeight(entry);
    const previous = current[current.length - 1];
    const followsItsCore = isNowEntry(entry) && previous !== undefined
      && normalizeWizardCorpusName(characterBaseName(previous.name)) === normalizeWizardCorpusName(characterBaseName(entry.name));
    if (current.length > 0 && weight + w > maxWeight && !followsItsCore) {
      batches.push(current);
      current = [];
      weight = 0;
    }
    current.push(entry);
    weight += w;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function planLine(entry: WizardCorpusPlanEntry): string {
  const marks = [entry.tag, entry.isConstant ? "constant" : null, entry.antagonist ? "antagonist" : null, entry.playerCharacter ? "player character" : null].filter(Boolean).join(", ");
  return `- ${entry.name} (${marks})${entry.about ? `: ${entry.about}` : ""}`;
}

/** The whole plan as the batch prompt shows it: one line per entry. */
export function formatCorpusPlan(plan: WizardCorpusPlanEntry[]): string {
  return plan.map(planLine).join("\n");
}

/** The entries one batch writes. */
export function formatBatchRequest(batch: WizardCorpusPlanEntry[]): string {
  return batch.map(planLine).join("\n");
}
