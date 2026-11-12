import { parseFirstJson } from "@tracyhill-rp/provider-runtime";

import {
  applyParagraphMarks, applyProposedMarks, hasInlineMarkerAfter, hasMarker, markRefusal, markerChanges, markerNames, markersOf, paragraphMarked, paragraphMarkerOf, paragraphsOf,
  putParagraphMarker, putSentenceMarker, sentencesOf, unmarkedPrivateSentences, withoutMarkers, type MarkerChange,
} from "../../../api/src/domain/context/knowerMarkers";
import type { DiffOp } from "./rollingDiffWorker";

/**
 * The canon writer's knower check. The renderer reads an entry with no knower list as known to everyone present, so a
 * sentence in it that only some characters know carries a "(KNOWN ONLY TO …)" marker, and the writer's prompt says so
 * (knowerRule.ts). The writer still left private sentences unmarked, and a rewrite could drop a marker the old text
 * carried, with nothing checking its output, so the composer read those sentences as known to everyone present.
 *
 * The stage reads only what the pass wrote, in entries that end up with no knower list, after the size governor and
 * the carry check, so it judges what will be saved. One call per pass reads the turns and answers for three kinds of
 * sentence: a new one that reads as private (by knowerMarkers.ts's scan, or, in an entry whose writer proposed a
 * knower list the character rule replaced, every new unmarked sentence, which with no answer takes the writer's list
 * as its marker, since the entry would otherwise lose it unmarked); one the old text marked and the rewrite
 * keeps word for word without its marker, since the writer may have made it public on purpose; and one the old text
 * marked and the rewrite reworded. Each is marked with the characters who know it, called public, or handed back when
 * it lists secrets different characters know. A marked sentence the pass moved word for word into the entry's own
 * record keeps its marker there with no call, since moving history is no decision about who knows it; one the pass
 * carried with its marker into another entry, or marked again in new words for the same characters, needs no call
 * either. For the same reason a sentence the pass moved word for word out of an entry with a knower list into one of
 * that entry's own records (a Now entry on its own list whose old state goes to a Records companion with its core's
 * list) takes the names that covered it there as its marker, with no call: the scene it tells may lie outside the turns
 * in front of the call, which would then name only the people the sentence mentions. The answers go in through the
 * guarded insertion (only insertions, the names of placed people). With no answer, a dropped marker goes back (the old
 * text's state) and anything else stays as written; every such item is named in the run's details. The stage never
 * holds a write.
 */

/** Items one call answers; the rest of a pass's are treated as unanswered. */
export const KNOWER_CHECK_CALL_MAX_ITEMS = 60;

export interface KnowerCheckSource { id: string; name: string; tag: string | null; content: string; knownBy: string | null }

export interface KnowerCheckTallies {
  /** General entries the stage read, and the items it asked about by kind (`listed`: new sentences of an entry whose
   *  writer proposed a knower list the character rule replaced). */
  entries: number; flagged: number; listed: number; dropped: number; reworded: number;
  /** Markers put back with no answer needed (a sentence moved into the entry's own record) or for want of one. */
  restored: number;
  /** Markers the rewrite kept with no call needed: carried with their sentence into another entry, or put again on the
   *  new words of a reworded sentence for the same characters or more. */
  kept: number;
  /** Sentences moved word for word out of an entry with a knower list, marked with no call with the names that covered
   *  them there. */
  moved: number;
  /** The answers: marked, public, split, and the items left with no usable answer. */
  marked: number; public: number; split: number; unanswered: number; calls: number;
}
export const emptyKnowerCheckTallies = (): KnowerCheckTallies => ({ entries: 0, flagged: 0, listed: 0, dropped: 0, reworded: 0, restored: 0, kept: 0, moved: 0, marked: 0, public: 0, split: 0, unanswered: 0, calls: 0 });

export const KNOWER_CHECK_SYSTEM = "You are maintaining the canonical lorebook for an ongoing roleplay campaign. An entry with no knower list is read as known to every character present in a scene, so a sentence in it that only some characters know carries a marker naming them. You will read entries as just written, the sentences in them that may need a marker, the characters' names and the recent turns, and answer for each sentence. Output ONLY a JSON array.";

type ItemKind = "flagged" | "listed" | "dropped" | "dropped-paragraph" | "reworded" | "reworded-paragraph";
/** `inParagraph`: the old marker was a sentence's inside a paragraph a marker covers, so its answer goes back there. */
interface CheckItem { n: number; kind: ItemKind; text: string; oldNames?: string[]; inParagraph?: true }
interface CheckEntry { key: string; index: number; name: string; items: CheckItem[] }

function itemLine(item: CheckItem): string {
  const old = item.oldNames ? `KNOWN ONLY TO ${item.oldNames.join(", ")}` : "";
  switch (item.kind) {
    case "flagged": return `${item.n}. ${item.text}`;
    case "listed": return `${item.n}. (the writer proposed KNOWN ONLY TO ${item.oldNames?.join(", ") ?? ""} for the whole entry, which keeps its own list) ${item.text}`;
    case "dropped": return `${item.n}. (marked before, ${old}; your text keeps it word for word without the marker) ${item.text}`;
    case "dropped-paragraph": return `${item.n}. (a paragraph marked before, ${old}; your text keeps it word for word without the marker) ${item.text}`;
    case "reworded": return `${item.n}. (marked before, ${old}; your text no longer has it word for word) ${item.text}`;
    case "reworded-paragraph": return `${item.n}. (a paragraph marked before, ${old}; your text no longer has it word for word) ${item.text}`;
  }
}

/** The check call's request: each entry as written, its numbered items, the names and the turns. */
export function knowerCheckPrompt(entries: ReadonlyArray<{ key: string; name: string; content: string; items: readonly CheckItem[] }>, recentTurns: string, bookNames: readonly string[]): string {
  const body = entries.map((e) => `<entry key="${e.key}" name="${e.name.replace(/"/g, "'")}">\n${e.content}\n<items>\n${e.items.map(itemLine).join("\n")}\n</items>\n</entry>`).join("\n");
  return `KNOWER CHECK: every entry below has no knower list, so every character present reads it as common knowledge. Answer every item with exactly one object:
{"entry": "E1", "item": 1, "knownBy": ["<name>"]} when only some characters know the fact it states: name every character the turns or the entry show knowing it, by the names in <names>, and nobody else. In a character's own entry, a sentence about what that character knows names them too. The marker is added for you.
{"entry": "E1", "item": 1, "public": true} when the characters at large know it or could (it happened in public, a crowd, a broadcast or a record shows it, it is how the world works), or when the sentence only says what a character does not know and states no secret.
{"entry": "E1", "item": 1, "split": true} when the sentence states several private facts that different characters know: it stays as written for a rewrite one fact at a time.
An item marked "marked before" carried that marker in the entry's previous text. When your text keeps it word for word, answer "knownBy" with who knows it now (widen the list when the turns show more characters learning it) or "public": true when the turns made it public; with no answer the old marker goes back. When your text says it in other words, also give "sentence", your text's sentence that now says it (for a paragraph, "paragraph", that paragraph's first words), copied exactly.
Naming someone who does not know is a leak, and a character left off acts as if they never learned it. Output ONLY a JSON array.

<names>
${bookNames.join("\n")}
</names>

<entries>
${body}
</entries>

<recent_turns>
${recentTurns}
</recent_turns>`;
}

export type KnowerAnswer = { kind: "marked"; knownBy: string[]; sentence?: string; paragraph?: string } | { kind: "public" } | { kind: "split" };

/** The answers by entry key and item number (a number, or a string of digits); the first answer for an item counts.
 *  Null when the reply holds no JSON array. */
export function parseKnowerAnswers(text: string): Map<string, KnowerAnswer> | null {
  const parsed = parseFirstJson<unknown>(text, "[");
  if (!Array.isArray(parsed)) return null;
  const out = new Map<string, KnowerAnswer>();
  for (const raw of parsed) {
    if (!raw || typeof raw !== "object") continue;
    const a = raw as Record<string, unknown>;
    const item = typeof a.item === "number" ? a.item : typeof a.item === "string" && /^\d+$/u.test(a.item.trim()) ? Number(a.item.trim()) : null;
    if (typeof a.entry !== "string" || item === null) continue;
    const key = `${a.entry}#${item}`;
    if (out.has(key)) continue;
    const names = Array.isArray(a.knownBy) ? a.knownBy.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map((n) => n.trim()) : [];
    const kinds = [a.public === true, a.split === true, names.length > 0].filter(Boolean).length;
    if (kinds !== 1) continue;
    if (a.public === true) out.set(key, { kind: "public" });
    else if (a.split === true) out.set(key, { kind: "split" });
    else out.set(key, {
      kind: "marked", knownBy: names,
      ...(typeof a.sentence === "string" && a.sentence.trim() ? { sentence: a.sentence.trim() } : {}),
      ...(typeof a.paragraph === "string" && a.paragraph.trim() ? { paragraph: a.paragraph.trim() } : {}),
    });
  }
  return out;
}

const normalize = (s: string) => s.replace(/\s+/gu, " ").trim();
/** A sentence as the stage compares it: no marker, no leading bold label (a re-dated CURRENT STATE heading changes no
 *  sentence), spacing normalized. */
const bareOf = (s: string) => normalize(withoutMarkers(s).replace(/^\*\*[^*\n]*:\*\*\s*|^\*\*[^*\n]*\*\*:\s*/u, ""));

/** Every sentence of `texts`, as the stage compares them. */
function sentenceSet(texts: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const text of texts) for (const p of paragraphsOf(text)) for (const s of sentencesOf(p)) out.add(bareOf(s));
  return out;
}

const SKIPPED_TAGS = new Set(["threads", "archived"]);

/** Every sentence of `content` with no marker of its own, outside the paragraphs a marker covers. */
function unmarkedSentences(content: string): string[] {
  const out: string[] = [];
  for (const p of paragraphsOf(content)) {
    if (paragraphMarked(p)) continue;
    for (const s of sentencesOf(p)) if (!/\((?:KNOWN ONLY TO|Known only to|known only to) [^)]*\)/u.test(s) && withoutMarkers(s).trim()) out.push(s);
  }
  return out;
}

/** Whether the op leaves its entry with no knower list: its own `known_by` when it gives one, else the stored entry's. */
function writesGeneral(op: DiffOp, source: KnowerCheckSource | undefined): boolean {
  if (Array.isArray(op.known_by)) return op.known_by.filter((n) => typeof n === "string" && n.trim()).length === 0;
  if (op.known_by === null) return true;
  return !hasStoredKnowers(source?.knownBy ?? null);
}

function hasStoredKnowers(stored: string | null): boolean {
  return storedKnowers(stored).length > 0;
}

/** A stored `known_by` as its names; none when it holds no list. */
function storedKnowers(stored: string | null): string[] {
  if (!stored) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string" && n.trim().length > 0) : [];
  } catch {
    return [];
  }
}

/** Every sentence of a stored entry with a knower list, as the stage compares them, with the names that covered it
 *  there: its own marker's, else its paragraph's, else the list, a marker's names kept only where the list names them
 *  too (only the people on the list read the entry). A sentence whose marker names nobody on the list is left out. */
function coveredSentences(source: KnowerCheckSource): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const list = storedKnowers(source.knownBy);
  if (list.length === 0) return out;
  const onList = (names: readonly string[]) => names.filter((n) => list.some((l) => samePerson(l, n)));
  for (const p of paragraphsOf(source.content)) {
    const paragraph = paragraphMarkerOf(p)?.names ?? null;
    for (const s of sentencesOf(p)) {
      const own = /\((?:KNOWN ONLY TO|Known only to|known only to) ([^()\n]+)\)/u.exec(s)?.[1];
      const names = onList(own ? markerNames(own) : paragraph ?? list);
      const bare = bareOf(s);
      if (bare && names.length > 0 && !out.has(bare)) out.set(bare, names);
    }
  }
  return out;
}

/** The markers `after` carries on sentences and paragraphs that `before` did not mark: what a rewrite marked anew. */
function freshMarkers(before: string, after: string): { sentences: string[][]; paragraphs: string[][] } {
  const old = markersOf(before);
  const was = new Set([...old.sentences.map((x) => normalize(x.sentence)), ...old.paragraphs.map((x) => normalize(x.paragraph))]);
  const now = markersOf(after);
  return {
    sentences: now.sentences.filter((x) => !was.has(normalize(x.sentence))).map((x) => x.names),
    paragraphs: now.paragraphs.filter((x) => !was.has(normalize(x.paragraph))).map((x) => x.names),
  };
}

/** Whether two names are one person as a writer may write them: the same name, or one a whole word of the other ("Mara"
 *  and "Mara Venn"). */
function samePerson(a: string, b: string): boolean {
  const x = a.trim().toLocaleLowerCase();
  const y = b.trim().toLocaleLowerCase();
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return short.length > 0 && long.split(/\s+/u).includes(short);
}

/** Whether `names` names everyone `wanted` names. */
const namesAll = (names: readonly string[], wanted: readonly string[]) => wanted.length > 0 && wanted.every((w) => names.some((n) => samePerson(n, w)));

/** Whether the rewrite marked a lost marker's fact again in new words: one of its new markers names everyone the lost
 *  one named. A new sentence marker settles one lost marker; a new paragraph marker settles one lost paragraph and any
 *  number of lost sentences, since a marked paragraph may take in several. */
function markedAgain(change: MarkerChange, fresh: { sentences: string[][]; paragraphs: string[][] }): boolean {
  const covers = (names: readonly string[]) => namesAll(names, change.names);
  const j = fresh.sentences.findIndex(covers);
  if (change.kind === "sentence") {
    if (j >= 0) { fresh.sentences.splice(j, 1); return true; }
    return fresh.paragraphs.some(covers);
  }
  const k = fresh.paragraphs.findIndex(covers);
  if (k >= 0) { fresh.paragraphs.splice(k, 1); return true; }
  if (j >= 0) { fresh.sentences.splice(j, 1); return true; }
  return false;
}

export interface KnowerCheckOutcome {
  ops: DiffOp[];
  /** The items left as written or put back for want of an answer, with the entry, the text and why. */
  unanswered: Array<{ name: string; text: string; reason: string }>;
  /** Why the call gave no usable answers (it failed, or its reply held no JSON array), else null. */
  callProblem: string | null;
}

/**
 * The knower stage over one pass's final operations. `sourceOf` gives an UPDATE's stored entry; `companionsOf` the ops
 * that are a source's own Records companions or split parts in the pass; `ask` makes the one call and throws when it
 * fails.
 */
export async function checkKnowers(input: {
  ops: readonly DiffOp[];
  sourceOf: (entryId: string) => KnowerCheckSource | undefined;
  companionsOf: (source: KnowerCheckSource) => readonly DiffOp[];
  recentTurns: string;
  bookNames: readonly string[];
  ask: (prompt: string) => Promise<string>;
  isAbort: (error: unknown) => boolean;
  tallies: KnowerCheckTallies;
  /** Knower lists a writer proposed for a character entry that the character rule replaced (characterNowWrites.ts),
   *  by entry id (an UPDATE) or name (a CREATE): every new unmarked sentence of such an entry is asked about. */
  writerLists?: ReadonlyArray<{ entryId?: string; name: string; proposed: readonly string[] }>;
}): Promise<KnowerCheckOutcome> {
  const { tallies } = input;
  const ops = [...input.ops];
  const sourceAt = (i: number) => { const op = ops[i]!; return op.op === "UPDATE" && op.entry_id ? input.sourceOf(op.entry_id) : undefined; };
  const indices = ops.map((_, i) => i).filter((i) => {
    const op = ops[i]!;
    if ((op.op !== "CREATE" && op.op !== "UPDATE") || typeof op.content !== "string") return false;
    return !SKIPPED_TAGS.has(((op.op === "UPDATE" ? sourceAt(i)?.tag : op.tag) ?? "").toLowerCase());
  });
  const general = new Set(indices.filter((i) => writesGeneral(ops[i]!, sourceAt(i))));
  const nameOf = (i: number) => (ops[i]!.op === "UPDATE" ? sourceAt(i)?.name : ops[i]!.name) ?? "(unnamed)";
  // What the general entries already said: this pass leaves those sentences as they are.
  const oldSentences = sentenceSet([...general].flatMap((i) => { const source = sourceAt(i); return source ? [source.content] : []; }));

  const entries: CheckEntry[] = [];
  let n = 0;
  const entryFor = (i: number): CheckEntry => {
    let e = entries.find((x) => x.index === i);
    if (!e) { e = { key: `E${entries.length + 1}`, index: i, name: nameOf(i), items: [] }; entries.push(e); }
    return e;
  };
  const indexOfOp = new Map(ops.map((op, i) => [op, i]));
  // Every sentence and paragraph the pass writes with a marker, in any entry.
  const carried = new Set(ops.flatMap((op) => {
    if (typeof op.content !== "string") return [];
    const m = markersOf(op.content);
    return [...m.sentences.map((x) => normalize(x.sentence)), ...m.paragraphs.map((x) => normalize(x.paragraph))];
  }));

  // 1. The markers each general UPDATE's old text carried.
  for (const i of indices) {
    const source = sourceAt(i);
    if (!source || !general.has(i) || !(hasMarker(source.content) || /KNOWN ONLY TO/u.test(source.content))) continue;
    const changes = markerChanges(source.content, ops[i]!.content!);
    for (const change of changes.dropped) {
      entryFor(i).items.push({ n: ++n, kind: change.kind === "sentence" ? "dropped" : "dropped-paragraph", text: change.text, oldNames: change.names, ...(change.inParagraph ? { inParagraph: true as const } : {}) });
      tallies.dropped++;
    }
    const fresh = freshMarkers(source.content, ops[i]!.content!);
    for (const change of changes.lost) {
      if (movedIntoOwnRecord(change, input.companionsOf(source).map((c) => indexOfOp.get(c)).filter((x): x is number => x !== undefined))) continue;
      // Carried word for word with a marker into another entry, or marked again in new words for the same characters.
      if (carried.has(normalize(change.text)) || markedAgain(change, fresh)) { tallies.kept++; continue; }
      entryFor(i).items.push({ n: ++n, kind: change.kind === "sentence" ? "reworded" : "reworded-paragraph", text: change.text, oldNames: change.names, ...(change.inParagraph ? { inParagraph: true as const } : {}) });
      tallies.reworded++;
    }
  }
  /** A marked sentence or paragraph moved word for word into one of the source's own records keeps its marker there. */
  function movedIntoOwnRecord(change: MarkerChange, companions: readonly number[]): boolean {
    const body = change.text.replace(/[.!?]["”’]?\)?$/u, "");
    for (const c of companions) {
      const content = ops[c]!.content ?? "";
      if (change.kind === "sentence") {
        if (hasInlineMarkerAfter(content, body)) return true;
        const next = putSentenceMarker(content, change.text, change.names, { allowMarkedParagraph: change.inParagraph === true });
        if (next !== null) { ops[c] = { ...ops[c]!, content: next }; tallies.restored++; return true; }
      } else {
        if (paragraphsOf(content).some((p) => paragraphMarked(p) && normalize(withoutMarkers(p)) === normalize(change.text))) return true;
        const next = putParagraphMarker(content, change.text, change.names);
        if (next !== null) { ops[c] = { ...ops[c]!, content: next }; tallies.restored++; return true; }
      }
    }
    return false;
  }

  // 2. The new sentences of general entries that read as private; in an entry whose writer proposed a knower list the
  // character rule replaced, every new unmarked sentence.
  const unanswered: KnowerCheckOutcome["unanswered"] = [];
  const listFor = (i: number): readonly string[] | null => {
    const op = ops[i]!;
    const hit = (input.writerLists ?? []).find((w) => (op.op === "UPDATE" ? w.entryId !== undefined && w.entryId === op.entry_id : w.entryId === undefined && w.name === op.name));
    return hit ? hit.proposed : null;
  };
  // A sentence moved word for word out of an entry with a knower list into one of that entry's own records keeps the
  // names that covered it there, with no call; when two such entries held it (a core and its Now entry), the people both
  // named. Only the source's records take it, since a copy in another entry may be a fact the new turns made public, and
  // only from a source this pass leaves listed: one the writer made public takes its sentences with it.
  const covers = new Map<number, Array<Map<string, string[]>>>();
  for (const i of indices) {
    const source = sourceAt(i);
    if (!source || general.has(i) || !hasStoredKnowers(source.knownBy)) continue;
    const cover = coveredSentences(source);
    for (const companion of input.companionsOf(source)) {
      const c = indexOfOp.get(companion);
      if (c !== undefined && general.has(c)) covers.set(c, [...(covers.get(c) ?? []), cover]);
    }
  }
  for (const [c, sourceCovers] of covers) {
    if (typeof ops[c]!.content !== "string") continue;
    let content = ops[c]!.content!;
    for (const s of unmarkedSentences(content)) {
      const held = sourceCovers.map((cover) => cover.get(bareOf(s))).filter((names): names is string[] => names !== undefined);
      if (held.length === 0) continue;
      const names = held.reduce((acc, names) => acc.filter((n) => names.some((m) => samePerson(m, n))));
      if (names.length === 0) { unanswered.push({ name: nameOf(c), text: s, reason: "moved from entries with knower lists that name nobody in common, so it is left to the other checks" }); continue; }
      const next = putSentenceMarker(content, s, names);
      if (next !== null) { content = next; tallies.moved++; continue; }
      const refusal = markRefusal(content, s) ?? "the marker could not be placed";
      if (refusal !== "already marked" && refusal !== "a heading") unanswered.push({ name: nameOf(c), text: s, reason: `moved from an entry with a knower list, and it cannot take a marker (${refusal})` });
    }
    if (content !== ops[c]!.content) ops[c] = { ...ops[c]!, content };
  }
  for (const i of [...general]) {
    tallies.entries++;
    const content = ops[i]!.content!;
    const asked = new Set((entries.find((e) => e.index === i)?.items ?? []).map((item) => bareOf(item.text)));
    const proposed = listFor(i);
    const candidates = proposed ? unmarkedSentences(content) : unmarkedPrivateSentences(content, { knowledge: true });
    for (const s of candidates) {
      if (oldSentences.has(bareOf(s)) || asked.has(bareOf(s))) continue;
      const refusal = markRefusal(content, s);
      if (refusal !== null) {
        // A sentence its writer judged private that cannot take a marker is named, never passed over in silence.
        if (proposed && refusal !== "already marked" && refusal !== "a heading" && !unanswered.some((u) => u.name === nameOf(i) && u.text === s)) unanswered.push({ name: nameOf(i), text: s, reason: `the writer proposed a knower list for the entry, and this sentence cannot take a marker (${refusal})` });
        continue;
      }
      asked.add(bareOf(s));
      if (proposed) { entryFor(i).items.push({ n: ++n, kind: "listed", text: s, oldNames: [...proposed] }); tallies.listed++; }
      else { entryFor(i).items.push({ n: ++n, kind: "flagged", text: s }); tallies.flagged++; }
    }
  }
  const allItems = entries.flatMap((e) => e.items);
  if (allItems.length === 0) return { ops, unanswered, callProblem: null };

  // 3. One call answers the first KNOWER_CHECK_CALL_MAX_ITEMS items, in op order.
  const asked = new Set(allItems.slice(0, KNOWER_CHECK_CALL_MAX_ITEMS).map((item) => item.n));
  const shown = entries.map((e) => ({ key: e.key, name: e.name, content: ops[e.index]!.content!, items: e.items.filter((item) => asked.has(item.n)) })).filter((e) => e.items.length > 0);
  let answers = new Map<string, KnowerAnswer>();
  let callProblem: string | null = null;
  tallies.calls++;
  try {
    const parsed = parseKnowerAnswers(await input.ask(knowerCheckPrompt(shown, input.recentTurns, input.bookNames)));
    if (parsed) answers = parsed;
    else callProblem = "the reply held no JSON array";
  } catch (error) {
    if (input.isAbort(error)) throw error;
    callProblem = `the call failed: ${error instanceof Error ? error.message : String(error)}`;
  }

  // 4. The answers go in through the guards.
  for (const e of entries) {
    const op = ops[e.index]!;
    let content = op.content!;
    const note = (item: CheckItem, reason: string) => unanswered.push({ name: e.name, text: item.text, reason });
    const mark = (sentence: string, names: string[], item: CheckItem) => {
      const result = applyProposedMarks(content, [{ sentence, knownBy: names }], input.bookNames, undefined, { entryName: e.name, trustBookNames: true, allowMarkedParagraph: item.inParagraph === true });
      if (result.applied.length === 1) { content = result.text; tallies.marked++; return true; }
      note(item, result.refused[0]?.reason ?? "the marker could not be placed");
      return false;
    };
    const markParagraph = (opening: string, names: string[], item: CheckItem) => {
      const result = applyParagraphMarks(content, [{ opening, knownBy: names }], input.bookNames, undefined, { entryName: e.name, trustBookNames: true });
      if (result.applied.length === 1) { content = result.text; tallies.marked++; return true; }
      note(item, result.refused[0]?.reason ?? "the marker could not be placed");
      return false;
    };
    /** A reworded item whose answer names words the revision already marks: settled when that marker names everyone the
     *  answer names, else listed, since the stage only inserts markers. */
    const markedInRevision = (kind: "sentence" | "paragraph", text: string, names: string[], item: CheckItem): boolean => {
      const m = markersOf(content);
      const target = normalize(kind === "sentence" ? bareOf(text) : withoutMarkers(text));
      const found = kind === "sentence"
        ? m.sentences.find((x) => normalize(x.sentence) === target)?.names
        : target.length > 0 ? m.paragraphs.find((x) => normalize(x.paragraph).startsWith(target))?.names : undefined;
      if (!found) return false;
      if (namesAll(found, names)) tallies.kept++;
      else note(item, `the revision already marks it for ${found.join(", ")}, and the answer names ${names.join(", ")}`);
      return true;
    };
    for (const item of e.items) {
      const answer = asked.has(item.n) && !callProblem ? answers.get(`${e.key}#${item.n}`) : undefined;
      const why = !asked.has(item.n) ? `past the ${KNOWER_CHECK_CALL_MAX_ITEMS} items one call answers` : callProblem ?? "no answer";
      if (!answer) {
        tallies.unanswered++;
        // A dropped marker goes back: the old text's state, kept until an answer says otherwise.
        if (item.kind === "dropped") { const next = putSentenceMarker(content, item.text, item.oldNames!, { allowMarkedParagraph: item.inParagraph === true }); if (next !== null) { content = next; tallies.restored++; note(item, `${why}: the old marker was put back`); continue; } }
        if (item.kind === "dropped-paragraph") { const next = putParagraphMarker(content, item.text, item.oldNames!); if (next !== null) { content = next; tallies.restored++; note(item, `${why}: the old marker was put back`); continue; } }
        // A sentence of an entry whose writer proposed a list keeps that list as its marker: unmarked, the rule that
        // dropped the list would publish it to everyone present.
        if (item.kind === "listed") { const next = putSentenceMarker(content, item.text, item.oldNames!); if (next !== null) { content = next; tallies.restored++; note(item, `${why}: marked with the writer's proposed list`); continue; } }
        note(item, why);
        continue;
      }
      if (answer.kind === "public") { tallies.public++; continue; }
      if (answer.kind === "split") { tallies.split++; note(item, "lists private facts different characters know: rewrite it one fact at a time"); continue; }
      switch (item.kind) {
        case "flagged": case "listed": case "dropped": mark(item.text, answer.knownBy, item); break;
        case "dropped-paragraph": markParagraph(item.text.slice(0, 120), answer.knownBy, item); break;
        case "reworded":
          if (!answer.sentence) note(item, "the answer named no sentence of the revision");
          else if (!markedInRevision("sentence", answer.sentence, answer.knownBy, item)) mark(answer.sentence, answer.knownBy, item);
          break;
        case "reworded-paragraph":
          if (!answer.paragraph) note(item, "the answer named no paragraph of the revision");
          else if (!markedInRevision("paragraph", answer.paragraph, answer.knownBy, item)) markParagraph(answer.paragraph, answer.knownBy, item);
          break;
      }
    }
    if (content !== op.content) ops[e.index] = { ...op, content };
  }
  return { ops, unanswered, callProblem };
}
