import { characterNameKey } from "../../../api/src/domain/chat/characterNames";
import { normalizePresentNames } from "../../../api/src/domain/chat/sceneParser";
import { markerChanges, markersOf, sentencePiecesOf, withoutMarkers } from "../../../api/src/domain/context/knowerMarkers";
import type { DiffOp, DiffTranscriptRow } from "./rollingDiffWorker";

/**
 * A core's section about the player character follows the story. The campaign wizard writes each core's
 * "**On <player character>:**" section as the character's stance at the first meeting ("a stranger", "no
 * recognition", "if they meet, …"), and the core holds the lasting shape of each relationship (characterNow.ts), but
 * the rolling diff almost never rewrites a core, so those sections stay as first written while the Now entries move
 * on and the campaign audit flags the cores as stale. The canon writer's pass asks about a
 * core whose section still reads as a first meeting when the turns it reads show the character in a scene with the
 * player character: one call for up to a run's budget of such cores, which rewrites that section or says why the first
 * meeting still holds. Only the section is taken from the reply and put in place of the stored one, so no other line of
 * the core can change; the guards refuse a section that changes the heading, has no text, still reads as a first
 * meeting, loses a marker or leaves the core over its cap. The test that picks a core and the guard are the same test,
 * so a section the stage rewrote is never asked about again. What it rewrites goes through the pass's later stages like
 * any core UPDATE (the size governor, the carry, the knower check); anything else is left as written and named in the
 * run's details.
 */

/** The player character's section of a core: from its bold heading "**On <name>:**" (a dash annotation or a
 *  parenthetical after the name allowed, a HISTORICAL one excepted) to the next line that opens a bold heading, as
 *  `entrySections` reads one. `text` ends at the section's last character, before the blank lines that follow. */
export interface PlayerSection { heading: string; start: number; end: number; text: string }

const ON_HEADING = /^\*\*On ([^*\n:]+?)(\s+[—–-][^*\n]*)?:\*\*/u;
const nameKey = (name: string) => characterNameKey(name.replace(/\s*\([^)]*\)/gu, " ").replace(/\s+/gu, " ").trim());

export function playerSectionOf(content: string, playerNames: readonly string[]): PlayerSection | null {
  const keys = new Set(playerNames.map(nameKey).filter(Boolean));
  if (keys.size === 0) return null;
  let offset = 0;
  let found: { heading: string; start: number } | null = null;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (found && trimmed.startsWith("**") && !/^\*\*KNOWN ONLY TO\b/u.test(trimmed)) {
      return { heading: found.heading, start: found.start, end: offset, text: content.slice(found.start, offset).replace(/\s+$/u, "") };
    }
    if (!found) {
      const m = ON_HEADING.exec(trimmed);
      if (m && keys.has(nameKey(m[1]!)) && !/historical/iu.test(m[2] ?? "")) found = { heading: m[0], start: offset + line.indexOf(m[0]) };
    }
    offset += line.length + 1;
  }
  return found ? { heading: found.heading, start: found.start, end: content.length, text: content.slice(found.start).replace(/\s+$/u, "") } : null;
}

/** Wording of a first meeting or of no meeting yet, as the wizard writes a core's section about the player character:
 *  in the present tense ("has never met", "is a stranger", "if they meet"). "A stranger" after a preposition or a past
 *  verb ("walks up to a stranger", "looks at him like a stranger", "was a stranger") is not the character's stance. */
const FIRST_MEETING = new RegExp([
  String.raw`(?<!\b(?:to|like|as|with|from|for|of|than|was|were)\s+)\b(?:a|an)\s+(?:(?:complete|total|utter|perfect)\s+)?stranger\b`,
  String.raw`^(?:complete|total|utter|perfect)\s+stranger\b`,
  String.raw`\bno\s+recognition\b`,
  String.raw`\b(?:has|have)\s+(?:never|not(?:\s+yet)?)\s+(?:met|seen|heard\s+(?:of|the\s+name)|encountered|spoken\s+(?:to|with)|registered)\b`,
  String.raw`\b(?:has|have)n['’]t\s+(?:yet\s+)?(?:met|seen|heard\s+(?:of|the\s+name)|encountered|registered)\b`,
  String.raw`\bhas\s+yet\s+to\s+meet\b`,
  String.raw`\bknows?\s+nothing\s+(?:about|of)\s+(?:him|her|them)\b`,
  String.raw`\b(?:does\s+not|doesn['’]t)\s+know\s+(?:that\s+)?(?:\S+\s+){1,2}exists\b`,
  String.raw`\bhas\s+no\s+idea\s+(?:that\s+)?(?:\S+\s+){1,2}exists\b`,
  String.raw`\bif\s+(?:they|he|she)\s+(?:ever\s+)?(?:meet|meets|cross|crosses|encounter|encounters)\b`,
  String.raw`\bif\s+(?:his|her|their|the)\s+name\s+(?:ever\s+)?(?:reaches|crosses)\b`,
  String.raw`\bif\s+encountered\b`,
].join("|"), "iu");
/** Words that put the meeting behind them: a sentence with one keeps the first meeting as history ("a stranger at
 *  first", "has not seen him since the pool", "if they meet again"). */
const MET_SINCE = /\b(?:at\s+first|since|again|no\s+longer|any\s*more|now|used\s+to)\b/iu;

const bare = (s: string) => withoutMarkers(s).replace(/\s+/gu, " ").trim();

/** The sentences of `text` that read as a first meeting or as no meeting yet, markers and a bold heading aside. Read
 *  piece by piece (`sentencePiecesOf`), so a clause inside a parenthesis is a sentence of its own here, as the wording
 *  test was written for. */
export function firstMeetingSentences(text: string): string[] {
  return sentencePiecesOf(text).map((s) => bare(s).replace(/^\*\*[^*\n]*\*\*:?\s*/u, "")).filter((s) => FIRST_MEETING.test(s) && !MET_SINCE.test(s));
}

/** Whether a section has a sentence that reads as a first meeting. */
export function readsAsFirstMeeting(text: string): boolean {
  return firstMeetingSentences(text).length > 0;
}

/** The assistant turns whose scene has the player character and one of `names` present, by name key (scene names
 *  normalized as the scene parser stores them: a note in parentheses, typographic apostrophes). */
export function sharedTurns(rows: readonly DiffTranscriptRow[], playerNames: readonly string[], names: readonly string[]): number {
  const players = new Set(playerNames.map(nameKey).filter(Boolean));
  const theirs = new Set(names.map(nameKey).filter(Boolean));
  let count = 0;
  for (const row of rows) {
    if (row.role !== "assistant" || !row.sceneData) continue;
    let present: string[] = [];
    try {
      const scene = JSON.parse(row.sceneData) as { present?: unknown };
      present = Array.isArray(scene?.present) ? normalizePresentNames(scene.present.filter((n): n is string => typeof n === "string")) : [];
    } catch { continue; }
    const keys = present.map(nameKey);
    if (keys.some((k) => players.has(k)) && keys.some((k) => theirs.has(k))) count++;
  }
  return count;
}

const clip = (s: string) => (s.length > 80 ? `${s.slice(0, 79)}…` : s);
const samePerson = (a: string, b: string) => {
  const x = a.trim().toLocaleLowerCase(); const y = b.trim().toLocaleLowerCase();
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return short.length > 0 && long.split(/\s+/u).includes(short);
};

/**
 * `before` with its player-character section replaced by `section` (heading included), or why not: the same heading,
 * text after it, a change, no sentence that reads as a first meeting (the first meeting may stay as history: "a
 * stranger at first"), every marker of the old section kept on its sentence or put on new words naming at least the
 * same people, and the core within `cap`. Every other line of `before` stays as stored.
 */
export function spliceRelationshipSection(before: string, section: string, playerNames: readonly string[], cap: number): { after: string } | { refusal: string } {
  const was = playerSectionOf(before, playerNames);
  if (!was) return { refusal: "the stored core has no section about the player character" };
  const next = section.replace(/\s+$/u, "").replace(/^\s+/u, "");
  if (!next.startsWith(was.heading)) return { refusal: `the rewrite changed the heading (from "${was.heading}")` };
  if (!next.slice(was.heading.length).trim()) return { refusal: "the rewrite has no text after the heading" };
  if (bare(next) === bare(was.text)) return { refusal: "the section is unchanged" };
  const still = firstMeetingSentences(next.slice(was.heading.length));
  if (still.length > 0) return { refusal: `the rewrite still reads as a first meeting ("${clip(still[0]!)}")` };
  const changes = markerChanges(was.text, next);
  if (changes.dropped.length > 0) return { refusal: "the rewrite kept a marked sentence and dropped its marker" };
  const marked = markersOf(next);
  const fresh = [...marked.sentences.map((m) => m.names), ...marked.paragraphs.map((m) => m.names)];
  for (const lost of changes.lost) {
    if (!fresh.some((names) => lost.names.every((w) => names.some((n) => samePerson(n, w))))) return { refusal: `the rewrite lost the marker of a private ${lost.kind} (${lost.names.join(", ")})` };
  }
  const after = `${before.slice(0, was.start)}${next}${before.slice(was.start + was.text.length)}`;
  if (after.length > cap) return { refusal: `the core would be ${after.length} characters, over its ${cap} cap` };
  return { after };
}

export interface CoreRelationshipTallies { candidates: number; rewritten: number; unchanged: number; refused: number; unanswered: number; calls: number }
export const emptyCoreRelationshipTallies = (): CoreRelationshipTallies => ({ candidates: 0, rewritten: 0, unchanged: 0, refused: 0, unanswered: 0, calls: 0 });

export interface CoreRelationshipOutcome { id: string; name: string; outcome: "rewritten" | "unchanged" | "refused" | "unanswered"; reason?: string }

/** The call's request: each core in full with the sentences of its section that read as a first meeting, the player
 *  character's name and the turns. */
export function coreRelationshipPrompt(cores: ReadonlyArray<{ id: string; name: string; content: string; heading: string; firstMeeting: readonly string[] }>, playerName: string, recentTurns: string): string {
  const body = cores.map((c) => `- id=${c.id} | name=${c.name} | section ${c.heading}\nfirst meeting: ${c.firstMeeting.map((s) => `"${s}"`).join(" ")}\n<content>\n${c.content}\n</content>`).join("\n");
  return `CORE RELATIONSHIP CHECK: each core below still describes its character's first meeting with ${playerName} in its section about him or her, and the turns show the two in a scene together. A core holds what rarely changes, including the lasting shape of each relationship; how things stand today belongs to the character's Now entry.
For each core give exactly one operation:
{"op": "UPDATE", "entry_id": "<id>", "content": "<the whole core>"} when the turns changed how the character regards ${playerName} for good (they met, and a bond, a debt, a rivalry, a secret or a betrayal now shapes it). Rewrite only that section, from the turns and the rest of the core: keep its heading as written and every other line word for word, say what lasts rather than today's events, rewrite each sentence listed as the first meeting (the meeting may stay as history in a clause, such as "a stranger at first"), keep every "(KNOWN ONLY TO …)" marker of the section on the fact it covers, and end a new sentence that only some characters know with "(KNOWN ONLY TO <full names>)". Only the section is taken from your text.
{"op": "CHARACTER_UNCHANGED", "entry_id": "<id>", "reason": "<one sentence>"} when the first meeting still holds (they shared a scene without meeting, or nothing between them has lasted).
Output ONLY a JSON array.

<cores>
${body}
</cores>

<recent_turns>
${recentTurns}
</recent_turns>`;
}

/**
 * The stage over one pass's operations. `cores` are the stored cores of the characters the turns touched (the core
 * filed under the bare name), each with the names a scene may list them by and the cap of its role and form; a core the
 * batch already rewrites is read as the batch leaves it, and one it disables or deletes, or one already over its cap,
 * is left alone. At most `limit` cores are asked about, in the order given; `ask` makes the one call.
 */
export async function checkCoreRelationships(input: {
  ops: readonly DiffOp[];
  cores: ReadonlyArray<{ id: string; name: string; content: string; names: readonly string[]; cap: number }>;
  rows: readonly DiffTranscriptRow[];
  playerNames: readonly string[];
  recentTurns: string;
  limit: number;
  ask: (prompt: string) => Promise<string>;
  parseOps: (text: string) => DiffOp[] | null;
  isAbort: (error: unknown) => boolean;
  tallies: CoreRelationshipTallies;
}): Promise<{ ops: DiffOp[]; outcomes: CoreRelationshipOutcome[] }> {
  const ops = [...input.ops];
  const outcomes: CoreRelationshipOutcome[] = [];
  const playerName = input.playerNames[0] ?? "the player character";
  const updateAt = (id: string) => ops.findIndex((o) => o.op === "UPDATE" && o.entry_id === id && typeof o.content === "string");
  const asWritten = (id: string, stored: string) => {
    const at = updateAt(id);
    return at >= 0 ? ops[at]!.content! : stored;
  };
  const candidates = input.cores.flatMap((core) => {
    if (ops.some((o) => (o.op === "DISABLE" || o.op === "DELETE") && o.entry_id === core.id)) return [];
    const content = asWritten(core.id, core.content);
    if (content.length > core.cap) return [];
    const section = playerSectionOf(content, input.playerNames);
    const firstMeeting = section ? firstMeetingSentences(section.text) : [];
    if (!section || firstMeeting.length === 0) return [];
    if (sharedTurns(input.rows, input.playerNames, core.names) === 0) return [];
    return [{ ...core, content, heading: section.heading, firstMeeting }];
  }).slice(0, Math.max(0, input.limit));
  if (candidates.length === 0) return { ops, outcomes };
  input.tallies.candidates += candidates.length;
  input.tallies.calls++;
  let answers: DiffOp[] = [];
  let problem: string | null = null;
  try {
    const parsed = input.parseOps(await input.ask(coreRelationshipPrompt(candidates, playerName, input.recentTurns)));
    if (parsed) answers = parsed;
    else problem = "the reply held no operations";
  } catch (error) {
    if (input.isAbort(error)) throw error;
    problem = `the call failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  for (const core of candidates) {
    const update = answers.find((a) => a.op === "UPDATE" && a.entry_id === core.id && typeof a.content === "string" && a.content.trim());
    const kept = answers.find((a) => a.op === "CHARACTER_UNCHANGED" && a.entry_id === core.id) as (DiffOp & { reason?: unknown }) | undefined;
    if (update) {
      const section = playerSectionOf(update.content!, input.playerNames);
      const spliced = section ? spliceRelationshipSection(core.content, section.text, input.playerNames, core.cap) : { refusal: "the reply has no section about the player character" };
      if ("refusal" in spliced) { input.tallies.refused++; outcomes.push({ id: core.id, name: core.name, outcome: "refused", reason: spliced.refusal }); continue; }
      const written = updateAt(core.id);
      const at = written >= 0 ? written : ops.findIndex((o) => o.op === "CHARACTER_UNCHANGED" && o.entry_id === core.id);
      const next: DiffOp = { ...(written >= 0 ? ops[written]! : {}), op: "UPDATE", entry_id: core.id, content: spliced.after };
      if (at >= 0) ops[at] = next; else ops.push(next);
      input.tallies.rewritten++;
      outcomes.push({ id: core.id, name: core.name, outcome: "rewritten" });
    } else if (kept) {
      input.tallies.unchanged++;
      outcomes.push({ id: core.id, name: core.name, outcome: "unchanged", reason: typeof kept.reason === "string" && kept.reason.trim() ? kept.reason.trim() : "no reason given" });
    } else {
      input.tallies.unanswered++;
      outcomes.push({ id: core.id, name: core.name, outcome: "unanswered", reason: problem ?? "no answer for this core" });
    }
  }
  return { ops, outcomes };
}
