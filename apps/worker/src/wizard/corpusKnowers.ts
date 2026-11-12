import { THREADS_TAG, characterBaseName, isNowEntry, type WizardAutoCorrection, type WizardLintFinding } from "@tracyhill-rp/contracts";
import { parseFirstJson } from "@tracyhill-rp/provider-runtime";

import { applyProposedMarks, markRefusal, unmarkedPrivateSentences, withInlineMarker } from "../../../api/src/domain/context/knowerMarkers";
import { rosterPeople, rosterPersonFor } from "../../../api/src/domain/context/knowers";
import { normalizeKnownBy } from "../../../api/src/domain/context/lorebookKnownBy";
import type { LorebookCorpusEntry } from "../../../api/src/domain/wizard/wizardRunRepository";

/**
 * Who knows what in a generated corpus. Approval stores each corpus entry as a lorebook entry, and an entry with no
 * knower list reaches the composer as known to every character present, so a corpus that states a secret in prose ("Who
 * knows: only the dean and the doctor") tells the room the secret. The corpus prompt asks for knower lists and markers;
 * this check reads what it wrote. The sentences of general entries that read as private (the scan the canon writers
 * use) go to batched calls, which mark each with the characters who know it, call it public, hand
 * back a sentence that lists secrets different characters know, or give a whole entry its knower list when it is
 * private throughout. Answers go in through the guarded insertion (only insertions, the names of the corpus's people);
 * what no answer settles is listed in the review as an advisory, never a reason to fail the run.
 */

/** Sentences one call answers. */
export const CORPUS_KNOWER_BATCH_ITEMS = 40;

export interface CorpusKnowerEntry { key: string; index: number; name: string; tag: string; content: string; items: Array<{ n: number; sentence: string }> }

/** The general entries of a generated corpus with the sentences that may need a marker. */
export function corpusKnowerCandidates(entries: readonly LorebookCorpusEntry[]): CorpusKnowerEntry[] {
  const out: CorpusKnowerEntry[] = [];
  entries.forEach((entry, index) => {
    if (entry.origin?.kind === "imported" || entry.tag === THREADS_TAG) return;
    if (Array.isArray(entry.knownBy) && entry.knownBy.length > 0) return;
    const items = unmarkedPrivateSentences(entry.content, { knowledge: true })
      .filter((s) => markRefusal(entry.content, s) === null)
      .map((sentence, i) => ({ n: i + 1, sentence }));
    if (items.length > 0) out.push({ key: `E${out.length + 1}`, index, name: entry.name, tag: entry.tag ?? "", content: entry.content, items });
  });
  return out;
}

/** The candidates in batches of at most `maxItems` sentences, an entry never split across two. */
export function corpusKnowerBatches(candidates: readonly CorpusKnowerEntry[], maxItems = CORPUS_KNOWER_BATCH_ITEMS): CorpusKnowerEntry[][] {
  const batches: CorpusKnowerEntry[][] = [];
  let current: CorpusKnowerEntry[] = [];
  let count = 0;
  for (const c of candidates) {
    if (current.length > 0 && count + c.items.length > maxItems) { batches.push(current); current = []; count = 0; }
    current.push(c);
    count += c.items.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** The people a corpus's markers may name: each character's name as its entries are filed, and the player character. */
export function corpusBookNames(entries: readonly LorebookCorpusEntry[], playerCharacterName: string | null): string[] {
  const names = new Set<string>();
  for (const e of entries) if (e.tag === "characters") names.add(characterBaseName(e.name));
  // The wizard's stand-in when the conversation names no player character is no one a marker can name.
  if (playerCharacterName?.trim() && !/^the player character$/iu.test(playerCharacterName.trim())) names.add(playerCharacterName.trim());
  return [...names];
}

/** Whether an entry may become private as a whole: never a character's own entry, which every character who meets them
 *  reads (its private sentences take markers instead), a constant, or an entry filed under the player character. */
function mayScopeWhole(entry: LorebookCorpusEntry, playerCharacterName: string | null): boolean {
  if (entry.tag === "characters" || entry.isConstant) return false;
  const pc = playerCharacterName?.trim();
  return !pc || characterBaseName(entry.name).toLocaleLowerCase() !== pc.toLocaleLowerCase();
}

export function corpusKnowerPrompt(batch: readonly CorpusKnowerEntry[], bookNames: readonly string[], campaignDocument: string | null): string {
  const entries = batch.map((e) => `<entry key="${e.key}" name="${e.name.replace(/"/g, "'")}" tag="${e.tag}">\n${e.content}\n<items>\n${e.items.map((item) => `${item.n}. ${item.sentence}`).join("\n")}\n</items>\n</entry>`).join("\n");
  return `KNOWER CHECK for a new campaign's lorebook. Every entry below has no knower list, so every character present in a scene will read it as common knowledge. Answer every numbered sentence with exactly one object:
{"entry": "E1", "item": 1, "knownBy": ["<name>"]} when only some characters know the fact it states: name every character the entries${campaignDocument ? " or the campaign document" : ""} show knowing it, by the names in <names>, and nobody else. The marker is added for you.
{"entry": "E1", "item": 1, "public": true} when the characters at large know it or could (a public event, something a crowd, a broadcast or a record shows, how the world works), or when the sentence only says what a character does not know and states no secret.
{"entry": "E1", "item": 1, "split": true} when the sentence states several private facts that different characters know: it is listed for a rewrite one fact at a time.
When an entry is private throughout (a secret event, a hidden place, an arrangement only some characters know), answer {"entry": "E1", "entryKnownBy": ["<name>"]} instead of its items: the whole entry becomes known only to those characters.
Naming someone who does not know is a leak, and a character left off acts as if they never learned it. Output ONLY a JSON array.

<names>
${bookNames.join("\n")}
</names>
${campaignDocument ? `\n<campaign_document>\n${campaignDocument}\n</campaign_document>\n` : ""}
<entries>
${entries}
</entries>`;
}

export type CorpusKnowerAnswer = { kind: "marked"; knownBy: string[] } | { kind: "public" } | { kind: "split" };

/** Per item (`E1#3`) and per entry (`E1`, a whole-entry knower list); the first answer counts. Null without a JSON
 *  array. */
export function parseCorpusKnowerAnswers(text: string): { items: Map<string, CorpusKnowerAnswer>; entries: Map<string, string[]> } | null {
  const parsed = parseFirstJson<unknown>(text, "[");
  if (!Array.isArray(parsed)) return null;
  const items = new Map<string, CorpusKnowerAnswer>();
  const entries = new Map<string, string[]>();
  const names = (value: unknown) => (Array.isArray(value) ? value.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map((n) => n.trim()) : []);
  for (const raw of parsed) {
    if (!raw || typeof raw !== "object") continue;
    const a = raw as Record<string, unknown>;
    if (typeof a.entry !== "string") continue;
    if (typeof a.item !== "number") {
      const list = names(a.entryKnownBy);
      if (list.length > 0 && !entries.has(a.entry)) entries.set(a.entry, list);
      continue;
    }
    const key = `${a.entry}#${a.item}`;
    if (items.has(key)) continue;
    const list = names(a.knownBy);
    const kinds = [a.public === true, a.split === true, list.length > 0].filter(Boolean).length;
    if (kinds !== 1) continue;
    items.set(key, a.public === true ? { kind: "public" } : a.split === true ? { kind: "split" } : { kind: "marked", knownBy: list });
  }
  return { items, entries };
}

/** The corpus's people a list names, in the book's spelling; anyone the book does not place is left out. */
function placedNames(raw: readonly string[], bookNames: readonly string[]): string[] {
  const people = rosterPeople(bookNames);
  const placed = raw.map((n) => rosterPersonFor(n, people)?.name).filter((n): n is string => typeof n === "string");
  return normalizeKnownBy(placed).knownBy ?? [];
}

export interface CorpusKnowerResult {
  entries: LorebookCorpusEntry[];
  corrections: WizardAutoCorrection[];
  residue: WizardLintFinding[];
  marked: number;
  scoped: number;
}

const advisory = (code: string, location: string, message: string, excerpt: string): WizardLintFinding => ({ code, scope: "corpus", location, message, excerpt, line: null });

/** One batch's answers applied to the corpus. `problem` (the call failed or its reply was unusable) leaves every
 *  sentence of the batch as written, each listed. */
export function applyCorpusKnowerAnswers(entries: LorebookCorpusEntry[], batch: readonly CorpusKnowerEntry[], answers: ReturnType<typeof parseCorpusKnowerAnswers>, bookNames: readonly string[], problem: string | null, playerCharacterName: string | null = null): CorpusKnowerResult {
  const out = [...entries];
  const result: CorpusKnowerResult = { entries: out, corrections: [], residue: [], marked: 0, scoped: 0 };
  for (const c of batch) {
    const entry = out[c.index]!;
    const unsettled = (sentence: string, why: string) => result.residue.push(advisory("knower_unmarked", c.name, `"${sentence}" reads as something only some characters know and has no knower marker (${why}), so every character present will read it as known to them. If it is a secret, add "(KNOWN ONLY TO …)" before its full stop in the Lorebook panel after approval.`, sentence));
    if (problem || !answers) { for (const item of c.items) unsettled(item.sentence, problem ?? "no usable answer"); continue; }
    const whole = answers.entries.get(c.key);
    if (whole) {
      const knownBy = placedNames(whole, bookNames);
      if (knownBy.length > 0 && !isNowEntry({ name: entry.name, tag: entry.tag }) && mayScopeWhole(entry, playerCharacterName)) {
        out[c.index] = { ...entry, knownBy };
        result.scoped++;
        result.corrections.push({ code: "knower_list", scope: "corpus", location: c.name, summary: `Set who knows this entry, which is private throughout: ${knownBy.join(", ")}.`, before: "known to everyone present", after: `known only to ${knownBy.join(", ")}`, verified: false });
        continue;
      }
    }
    let content = entry.content;
    const applied: Array<{ before: string; after: string }> = [];
    for (const item of c.items) {
      const answer = answers.items.get(`${c.key}#${item.n}`);
      if (!answer) { unsettled(item.sentence, "no answer"); continue; }
      if (answer.kind === "public") continue;
      if (answer.kind === "split") {
        result.residue.push(advisory("knower_split", c.name, `"${item.sentence}" states several private facts that different characters know, so no one marker can name them. Rewrite it one fact at a time, each with its own marker, in the Lorebook panel after approval.`, item.sentence));
        continue;
      }
      const marked = applyProposedMarks(content, [{ sentence: item.sentence, knownBy: answer.knownBy }], bookNames, undefined, { entryName: c.name, trustBookNames: true });
      if (marked.applied.length === 1) {
        content = marked.text;
        applied.push({ before: item.sentence, after: withInlineMarker(item.sentence, marked.applied[0]!.knownBy) });
      } else unsettled(item.sentence, marked.refused[0]?.reason ?? "the marker could not be placed");
    }
    if (applied.length > 0) {
      out[c.index] = { ...entry, content };
      result.marked += applied.length;
      result.corrections.push({ code: "knower_markers", scope: "corpus", location: c.name, summary: `Marked ${applied.length} sentence${applied.length === 1 ? "" : "s"} only some characters know.`, before: applied.map((a) => a.before).join("\n"), after: applied.map((a) => a.after).join("\n"), verified: false });
    }
  }
  return result;
}
