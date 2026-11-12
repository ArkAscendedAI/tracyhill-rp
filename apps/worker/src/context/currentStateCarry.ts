import { parseFirstJson } from "@tracyhill-rp/provider-runtime";

import { isNowEntry } from "../../../api/src/domain/context/characterNow";
import { paragraphMarkerOf, paragraphsOf, sentencesOf, sentencesWithKnowers, withInlineMarker, withoutMarkers } from "../../../api/src/domain/context/knowerMarkers";
import { isHistoricalHeading } from "./characterNowWrites";
import type { DiffOp } from "./rollingDiffWorker";
import { SCENE_TIME_RULE } from "./sceneCalendar";

/**
 * The canon writer's CURRENT STATE carry check. A character entry keeps its standing state once, in its dated CURRENT
 * STATE section: when the writer rewrites it, only the details the new one no longer says go under HISTORICAL (rule 3
 * of its system prompt). A superseded CURRENT STATE kept whole as a HISTORICAL section, details the new one still
 * carries included, would move into the character's Records entries and make them repeat the same standing state.
 *
 * With no copy, nothing else keeps a detail the writer leaves out, so the server checks the carry. Every detail of the
 * previous CURRENT STATE has to be somewhere in the run's output: still in CURRENT STATE, on a HISTORICAL line, in
 * another section of the entry, or in an entry the run wrote. A detail counts as kept when most of its content words
 * appear in one sentence of the output or in two sentences that follow each other, which allows the rewording an
 * update in place needs and still catches a detail that is gone. One call per pass settles the details left out: the
 * writer points to the sentence that already says one, returns one to CURRENT STATE, records what changed, marks one
 * settled, which keeps it word for word under the HISTORICAL changes, or marks one passing: a moment of a scene that has
 * ended that nothing later depends on, which is let go by that answer and counted. A detail with no usable answer is
 * added to its entry word for word, so nothing leaves the lorebook without a decision.
 *
 * A character's Now entry (2026-10-09) holds nothing but the present tense: its CURRENT STATE and the paragraphs beside
 * it on what the character knows and how they stand with the others, which may carry bold labels of their own. Its
 * details are therefore everything outside its HISTORICAL sections. An entry still kept whole (the single form) keeps
 * the CURRENT STATE details above.
 */

/** A sentence or clause of a CURRENT STATE is a detail the check follows when it has at least this many content words. */
export const CARRY_MIN_WORDS = 5;
/** The share of a detail's content words that one sentence of the output, or two consecutive ones, must contain. */
export const CARRY_SHARE = 0.6;
/** Left-out details one carry call answers; the rest of a pass's are added word for word. */
export const CARRY_CALL_MAX_DETAILS = 100;
/** The longest sentence or line the carry call may add for one detail. */
const CARRY_ANSWER_MAX_CHARS = 1000;

const CURRENT_STATE_HEADING = /^\*\*\s*current state\b/i;
/** The bold label a section's first line opens with ("**CURRENT STATE — 15 October:** "), colon inside or after it. */
const BOLD_LABEL = /^\*\*[^*]*\*\*:?\s*/;
const CURRENT_STATE_DATE = /^\*\*\s*current state\s*[—–-]\s*([^*]+?)\s*:?\s*\*\*/i;

/** A line that opens a section: a bold heading, never a paragraph marker on a line of its own above a list item. */
const opensSection = (line: string) => line.startsWith("**") && !/^\*\*KNOWN ONLY TO\b/u.test(line);

/** An entry's CURRENT STATE sections (from each line that opens with the heading to the next bold heading, the heading
 *  label left out) and the rest of its text. */
export function splitCurrentState(content: string): { current: string; rest: string } {
  const current: string[] = [];
  const rest: string[] = [];
  let inCurrent = false;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (opensSection(line)) inCurrent = CURRENT_STATE_HEADING.test(line);
    if (!line) continue;
    if (inCurrent) {
      const body = CURRENT_STATE_HEADING.test(line) ? line.replace(BOLD_LABEL, "") : line;
      if (body) current.push(body);
    } else rest.push(line);
  }
  return { current: current.join("\n"), rest: rest.join("\n") };
}

/** The in-world date of an entry's CURRENT STATE heading ("15 October 40 ADP"), or null. */
export function currentStateDate(content: string): string | null {
  for (const raw of content.split("\n")) {
    const m = CURRENT_STATE_DATE.exec(raw.trim());
    if (m) return m[1]!.trim();
  }
  return null;
}

/** A semicolon between two clauses of one sentence. */
const CLAUSE_BREAK = /(?<=;)\s+/u;
/** Sentences (the shared splitter, `sentencesOf`, so a marker after a full stop stays with its sentence) and their
 *  semicolon clauses, line by line. */
export function splitSentences(text: string): string[] {
  return text.split("\n").flatMap((line) => sentencesOf(line)).flatMap((s) => s.split(CLAUSE_BREAK)).map((s) => s.trim()).filter(Boolean);
}

const STOPWORDS = new Set((
  "about above after again against all also and any are because been before being below between both but can could did does doing down during each either else even ever every few for from further had has have having her here hers herself him himself his how however into its itself just least less let like made make many may might mine more most much must myself neither nor not now off once one only onto other others our ours ourselves out over own per quite rather same shall she should since some still such than that the their theirs them themselves then there these they this those though through thus too under until upon very via was were what whatever when where whether which while who whom whose why will with within without would yet you your yours "
  // The writer's own bookkeeping words, on nearly every line of a CURRENT STATE, say nothing about which detail a line is.
  + "remain remains remained shown unshown established last earlier later new currently current previous previously superseded historical state"
).split(/\s+/).filter(Boolean));

/** A word as the check compares it: lower case, possessive and apostrophes dropped, a short plural's "s" dropped, a long
 *  word cut to its first five letters so tense and number do not count as rewording. Null for a stopword or a word
 *  shorter than three letters. */
function normalizeWord(raw: string): string | null {
  const word = raw.toLowerCase().replace(/['’]s$/u, "").replace(/['’]/gu, "");
  if (word.length < 3 || STOPWORDS.has(word)) return null;
  if (word.length > 5) return word.slice(0, 5);
  if (word.length >= 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** The distinct content words of `text`, normalized. */
export function contentWords(text: string): string[] {
  const out = new Set<string>();
  // A knowledge marker says who knows a detail, not what the detail is: a rewrite that keeps the detail and changes or
  // drops its marker keeps the detail (the knower check owns the marker).
  for (const m of withoutMarkers(text).matchAll(/[\p{L}\p{N}]+(?:['’]\p{L}+)?/gu)) {
    const word = normalizeWord(m[0]);
    if (word) out.add(word);
  }
  return [...out];
}

/** A detail the carry follows: its text without markers, its content words, and the names of the marker that covered
 *  it where it stood (its own, its line's or its paragraph's), or null when it was common knowledge. A detail that held
 *  several markers of its own keeps them in its text, with no names. */
export interface CarryDetail { text: string; words: string[]; names?: string[] | null }

/** A detail's text as the carry writes it back: with a marker naming who knew it, so a private detail stays private
 *  wherever it goes. */
export function carriedText(detail: CarryDetail): string {
  return detail.names && detail.names.length > 0 ? withInlineMarker(detail.text, detail.names) : detail.text;
}

/** A sentence the carry call wrote for `detail`, with the detail's marker when the detail was private and the sentence
 *  carries none of its own. */
function withKnowers(sentence: string, detail: CarryDetail): string {
  return detail.names && detail.names.length > 0 && withoutMarkers(sentence) === sentence ? withInlineMarker(sentence, detail.names) : sentence;
}

/** The details of the lines of `content` that are in scope: each section's opening line sets the scope (`scope`), and
 *  the text starts in `initial`. A line's leading bold label is left out, a paragraph marker included, and each
 *  sentence keeps the names of the marker that covered it: its own inline one, the label marker of its line, or its
 *  paragraph's. */
function detailsInScope(content: string, scope: (sectionLine: string) => boolean, initial: boolean): CarryDetail[] {
  const out: CarryDetail[] = [];
  let inScope = initial;
  for (const paragraph of paragraphsOf(content)) {
    const covering = paragraphMarkerOf(paragraph);
    for (const raw of paragraph.split("\n")) {
      const line = raw.trim();
      if (opensSection(line)) inScope = scope(line);
      if (!line || !inScope) continue;
      // A later line of a paragraph with labelled lines may carry a marker in its own label.
      const own = line.startsWith("**") ? paragraphMarkerOf(line) : null;
      const marker = own ?? covering;
      let body = marker?.own && line.includes(marker.own) ? line.replace(marker.own, "") : line;
      if (body.startsWith("**")) body = body.replace(BOLD_LABEL, "");
      if (/^\*\*KNOWN ONLY TO\b/u.test(body)) body = body.replace(BOLD_LABEL, "");
      for (const sentence of sentencesWithKnowers(body.trim(), marker?.names ?? null)) {
        const pieces = sentence.mixed ? [sentence.text] : sentence.bare.split(CLAUSE_BREAK).map((c) => c.trim()).filter(Boolean);
        for (const text of pieces) {
          const words = contentWords(text);
          if (words.length >= CARRY_MIN_WORDS) out.push({ text, words, names: sentence.mixed ? null : sentence.names });
        }
      }
    }
  }
  return out;
}

/** The details of an entry's CURRENT STATE: its sentences and clauses with at least CARRY_MIN_WORDS content words. */
export function currentStateDetails(content: string): CarryDetail[] {
  return detailsInScope(content, (line) => CURRENT_STATE_HEADING.test(line), false);
}

/** The details of a character's Now entry: the sentences and clauses with at least CARRY_MIN_WORDS content words of
 *  everything outside its HISTORICAL sections, each line's leading bold label left out. */
export function nowEntryDetails(content: string): CarryDetail[] {
  return detailsInScope(content, (line) => !isHistoricalHeading(line), true);
}

/** The details the carry check follows for a character entry: a Now entry's whole present tense, any other entry's
 *  CURRENT STATE. */
export function carryDetails(source: { name: string; tag: string | null; content: string }): CarryDetail[] {
  return isNowEntry(source) ? nowEntryDetails(source.content) : currentStateDetails(source.content);
}

/** The sentences of some texts, indexed by content word, for the question "is this detail still written down?". */
export class CarryIndex {
  private readonly postings = new Map<string, number[]>();
  /** The text each sentence came from, by sentence number: a window of two sentences never spans two texts. */
  private readonly textOf: number[] = [];

  constructor(texts: readonly string[]) {
    for (const [t, text] of texts.entries()) {
      for (const sentence of splitSentences(text)) {
        const id = this.textOf.length;
        this.textOf.push(t);
        for (const word of contentWords(sentence)) {
          const list = this.postings.get(word);
          if (list) list.push(id);
          else this.postings.set(word, [id]);
        }
      }
    }
  }

  /** Whether one sentence, or two consecutive sentences of one text, contain `share` of `words`. */
  holds(words: readonly string[], share = CARRY_SHARE): boolean {
    if (words.length === 0) return true;
    const need = Math.ceil(words.length * share);
    // A window is named by its first sentence and covers that sentence and the next one.
    const counts = new Map<number, number>();
    for (const word of words) {
      const ids = this.postings.get(word);
      if (!ids) continue;
      const windows = new Set<number>();
      for (const id of ids) {
        windows.add(id);
        if (id > 0 && this.textOf[id - 1] === this.textOf[id]) windows.add(id - 1);
      }
      for (const start of windows) {
        const n = (counts.get(start) ?? 0) + 1;
        if (n >= need) return true;
        counts.set(start, n);
      }
    }
    return false;
  }
}

export interface CarrySource { id: string; name: string; tag: string | null; content: string }

/** What the carry stage did over a run: the character UPDATEs it checked, the details of their previous CURRENT STATE,
 *  the details also written outside the new CURRENT STATE (the copies rule 3 retires), the details left out, how the
 *  carry call answered them (`settled` details are kept word for word under the HISTORICAL changes; `passing` ones, a
 *  passing moment of a scene that has ended, are let go by that explicit answer), the details added word for word for
 *  want of an answer, and the calls made. */
export interface CarryTallies {
  entries: number; details: number; copied: number; entriesWithDrops: number; dropped: number;
  restated: number; current: number; historical: number; settled: number; passing: number; appended: number; calls: number;
}
export const emptyCarryTallies = (): CarryTallies => ({ entries: 0, details: 0, copied: 0, entriesWithDrops: 0, dropped: 0, restated: 0, current: 0, historical: 0, settled: 0, passing: 0, appended: 0, calls: 0 });

/** The carry call's system prompt. */
export const CARRY_SYSTEM = `You are maintaining the canonical lorebook for an ongoing roleplay campaign. A character entry holds the story's present tense in its dated CURRENT STATE section, and a detail that stopped being true is kept as a dated HISTORICAL line that says what changed and why. You will read character entries as just revised, the details of their previous CURRENT STATE that the revision no longer says, and the recent turns, and answer for each detail. ${SCENE_TIME_RULE} Output ONLY a JSON array.`;

interface CarryItem { index: number; source: CarrySource; dropped: CarryDetail[] }

/** The carry call's request: each entry as revised, its left-out details numbered, and the turns. When a Now entry is
 *  among them, the opening says where its details came from. */
export function carryPrompt(items: ReadonlyArray<{ op: DiffOp; name: string; dropped: readonly CarryDetail[] }>, recentTurns: string): string {
  const entries = items.map(({ op, name, dropped }) => `<entry id="${op.entry_id}" name="${name}">\n<your_update>\n${op.content}\n</your_update>\n<left_out>\n${dropped.map((d, i) => `${i + 1}. ${carriedText(d)}`).join("\n")}\n</left_out>\n</entry>`).join("\n");
  const source = items.some((item) => isNowEntry({ name: item.name, tag: "characters" }))
    ? "the previous CURRENT STATE of each entry below (for a Now entry, everything it said outside its HISTORICAL sections)"
    : "the previous CURRENT STATE of each entry below";
  return `CURRENT STATE CARRY: ${source} held the numbered details, and your revision no longer says them anywhere. Answer every detail with exactly one object:
{"entry_id": "...", "detail": 1, "restated": "..."} when your revision already says it: copy the sentence that says it exactly.
{"entry_id": "...", "detail": 1, "current": "..."} when it is still true and shapes the next scene: one sentence for the entry's CURRENT STATE.
{"entry_id": "...", "detail": 1, "settled": true} when it is still true but settled: it is kept word for word under the entry's HISTORICAL changes.
{"entry_id": "...", "detail": 1, "historical": "..."} when it stopped being true: one dated sentence that names it and says what replaced it and why, for example "7 October: was wearing the Hound regalia to supper; changed into a sleeping shift after the bath".
{"entry_id": "...", "detail": 1, "passing": true} when it was a passing detail of a scene that has ended and nothing later depends on it (where someone stood, what they held for a moment): nothing is kept.
A detail you leave unanswered is added to its entry word for word under a HISTORICAL heading. Output ONLY a JSON array.

<entries>
${entries}
</entries>

<recent_turns>
${recentTurns}
</recent_turns>`;
}

export type CarryAnswer = { kind: "restated" | "current" | "historical" | "settled" | "passing"; text: string };

/** The carry call's answers by entry id and detail number (1-based); the first answer for a detail counts. Null when
 *  the reply holds no JSON array. */
export function parseCarryAnswers(text: string): Map<string, CarryAnswer> | null {
  const parsed = parseFirstJson<unknown>(text, "[");
  if (!Array.isArray(parsed)) return null;
  const out = new Map<string, CarryAnswer>();
  for (const raw of parsed) {
    if (!raw || typeof raw !== "object") continue;
    const a = raw as Record<string, unknown>;
    if (typeof a.entry_id !== "string" || typeof a.detail !== "number") continue;
    const kinds = [
      ...(["restated", "current", "historical"] as const).filter((k) => typeof a[k] === "string" && (a[k] as string).trim()),
      ...(a.settled === true ? (["settled"] as const) : []),
      ...(a.passing === true ? (["passing"] as const) : []),
    ];
    if (kinds.length !== 1) continue;
    const key = `${a.entry_id}#${a.detail}`;
    const kind = kinds[0]!;
    if (!out.has(key)) out.set(key, { kind, text: kind === "settled" || kind === "passing" ? "" : (a[kind] as string).trim() });
  }
  return out;
}

const normalizeQuote = (s: string) => s.replace(/[“”„]/gu, '"').replace(/[‘’]/gu, "'").replace(/\s+/gu, " ").trim().replace(/^["']+|["']+$/gu, "").toLowerCase();

/** Whether a "restated" answer quotes the revision: three or more content words, found in it with quotes and spacing
 *  normalized. */
export function quotesRevision(quote: string, content: string): boolean {
  return contentWords(quote).length >= 3 && normalizeQuote(content).includes(normalizeQuote(quote));
}

/** `content` with `sentences` added as a paragraph at the end of its first CURRENT STATE section, or as a new section
 *  at the end when it has none. */
export function addToCurrentState(content: string, sentences: readonly string[]): string {
  if (sentences.length === 0) return content;
  const lines = content.split("\n");
  const start = lines.findIndex((l) => CURRENT_STATE_HEADING.test(l.trim()));
  if (start < 0) return `${content.trimEnd()}\n\n**CURRENT STATE:** ${sentences.join(" ")}`;
  let end = start + 1;
  while (end < lines.length && !lines[end]!.trim().startsWith("**")) end++;
  let last = end - 1;
  while (last > start && !lines[last]!.trim()) last--;
  return [...lines.slice(0, last + 1), "", sentences.join(" "), ...lines.slice(last + 1)].join("\n");
}

const CHANGES_HEADING = /^\*\*\s*historical\s*[—–-]\s*changes\b/i;
/** `content` with `changeLines` at the end of its first "HISTORICAL — changes" section, or under a new one at the end. */
export function addHistoricalChanges(content: string, changeLines: readonly string[]): string {
  if (changeLines.length === 0) return content;
  const lines = content.split("\n");
  const start = lines.findIndex((l) => CHANGES_HEADING.test(l.trim()));
  if (start < 0) return `${content.trimEnd()}\n\n**HISTORICAL — changes:**\n${changeLines.join("\n")}`;
  let end = start + 1;
  while (end < lines.length && !lines[end]!.trim().startsWith("**")) end++;
  let last = end - 1;
  while (last > start && !lines[last]!.trim()) last--;
  return [...lines.slice(0, last + 1), ...changeLines, ...lines.slice(last + 1)].join("\n");
}

/** `content` with `details` added word for word under a HISTORICAL heading dated from the previous CURRENT STATE. */
export function appendCarriedDetails(content: string, details: readonly CarryDetail[], previousDate: string | null): string {
  if (details.length === 0) return content;
  const heading = `**HISTORICAL — from the CURRENT STATE of ${previousDate ?? "an earlier date"}, not yet confirmed or replaced:**`;
  return `${content.trimEnd()}\n\n${heading}\n${details.map(carriedText).join("\n")}`;
}

export interface CarryOutcome {
  ops: DiffOp[];
  /** The entries that had details added word for word, with those details and why each had no usable answer. */
  appended: Array<{ entryId: string; name: string; details: string[]; reasons: string[] }>;
  /** Why the carry call gave no usable answers (it failed, or its reply held no JSON array), else null. */
  callProblem: string | null;
}

/**
 * The carry stage over one pass's final operations. Each character UPDATE whose entry had a CURRENT STATE is checked
 * against everything the pass wrote; the details left out go to one call (`ask`), and its answers are applied to the
 * UPDATE: a "restated" answer must quote the revision, a "current" one joins CURRENT STATE, a "historical" line and a
 * "settled" detail (word for word) join the entry's HISTORICAL changes, and a "passing" detail is let go. Every detail
 * without a usable answer is added word for word. `companionsOf` names a source's Records CREATEs in the pass, for the
 * copy count. `ask` throws when the call fails.
 */
export async function carryCurrentState(input: {
  ops: readonly DiffOp[];
  sourceOf: (entryId: string) => CarrySource | undefined;
  companionsOf: (source: CarrySource) => DiffOp[];
  recentTurns: string;
  ask: (prompt: string) => Promise<string>;
  isAbort: (error: unknown) => boolean;
  tallies: CarryTallies;
}): Promise<CarryOutcome> {
  const { tallies } = input;
  const ops = [...input.ops];
  const written = new CarryIndex(ops.flatMap((op) => ((op.op === "CREATE" || op.op === "UPDATE") && typeof op.content === "string" ? [op.content] : [])));
  const items: CarryItem[] = [];
  ops.forEach((op, index) => {
    if (op.op !== "UPDATE" || !op.entry_id || typeof op.content !== "string") return;
    const source = input.sourceOf(op.entry_id);
    if (!source || source.tag !== "characters") return;
    const details = carryDetails(source);
    if (details.length === 0) return;
    tallies.entries++;
    tallies.details += details.length;
    const split = splitCurrentState(op.content);
    const inCurrent = new CarryIndex([split.current]);
    const outside = new CarryIndex([split.rest, ...input.companionsOf(source).flatMap((c) => (typeof c.content === "string" ? [c.content] : []))]);
    tallies.copied += details.filter((d) => inCurrent.holds(d.words) && outside.holds(d.words)).length;
    const dropped = details.filter((d) => !written.holds(d.words));
    if (dropped.length === 0) return;
    tallies.entriesWithDrops++;
    tallies.dropped += dropped.length;
    items.push({ index, source, dropped });
  });
  if (items.length === 0) return { ops, appended: [], callProblem: null };

  // The call answers the first CARRY_CALL_MAX_DETAILS details, in op order.
  let room = CARRY_CALL_MAX_DETAILS;
  const asked = items.map((item) => { const n = Math.max(0, Math.min(room, item.dropped.length)); room -= n; return item.dropped.slice(0, n); });
  const shown = items.flatMap((item, i) => (asked[i]!.length > 0 ? [{ op: ops[item.index]!, name: item.source.name, dropped: asked[i]! }] : []));
  let answers = new Map<string, CarryAnswer>();
  let callProblem: string | null = null;
  tallies.calls++;
  try {
    const parsed = parseCarryAnswers(await input.ask(carryPrompt(shown, input.recentTurns)));
    if (parsed) answers = parsed;
    else callProblem = "the reply held no JSON array";
  } catch (error) {
    if (input.isAbort(error)) throw error;
    callProblem = `the call failed: ${error instanceof Error ? error.message : String(error)}`;
  }

  const appended: CarryOutcome["appended"] = [];
  items.forEach((item, i) => {
    const op = ops[item.index]!;
    const content = op.content!;
    const current: string[] = [];
    const changes: string[] = [];
    const unresolved: CarryDetail[] = [];
    const reasons: string[] = [];
    item.dropped.forEach((detail, n) => {
      const answer = n < asked[i]!.length ? answers.get(`${op.entry_id}#${n + 1}`) : undefined;
      let reason: string;
      if (n >= asked[i]!.length) reason = `past the ${CARRY_CALL_MAX_DETAILS} details one call answers`;
      else if (callProblem) reason = callProblem;
      else if (!answer) reason = "no answer";
      else if (answer.text.length > CARRY_ANSWER_MAX_CHARS) reason = `a ${answer.kind} answer over ${CARRY_ANSWER_MAX_CHARS} characters`;
      else if (answer.kind === "restated" && quotesRevision(answer.text, content)) { tallies.restated++; return; }
      else if (answer.kind === "restated") reason = "a restated answer that does not quote the revision";
      else if (answer.kind === "current") { tallies.current++; current.push(withKnowers(answer.text, detail)); return; }
      else if (answer.kind === "historical") { tallies.historical++; changes.push(withKnowers(answer.text, detail)); return; }
      else if (answer.kind === "passing") { tallies.passing++; return; }
      else { tallies.settled++; changes.push(carriedText(detail)); return; }
      tallies.appended++;
      unresolved.push(detail);
      reasons.push(reason);
    });
    const next = appendCarriedDetails(addHistoricalChanges(addToCurrentState(content, current), changes), unresolved, currentStateDate(item.source.content));
    if (next !== content) ops[item.index] = { ...op, content: next };
    if (unresolved.length > 0) appended.push({ entryId: op.entry_id!, name: item.source.name, details: unresolved.map((d) => d.text), reasons });
  });
  return { ops, appended, callProblem };
}
