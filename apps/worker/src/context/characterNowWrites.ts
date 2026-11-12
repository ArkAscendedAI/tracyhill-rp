import { splitBroadRetrievalKeys } from "@tracyhill-rp/contracts";

import { characterNameKey } from "../../../api/src/domain/chat/characterNames";
import { characterBaseName, characterEntryCap, characterForm, hasCurrentStateSection, isNowEntry, nowEntryName, recordsOwner, type CharacterForm } from "../../../api/src/domain/context/characterNow";
import { entryIdentityNames } from "../../../api/src/domain/context/characterPresence";
import { normalizeKeyList, parseStoredKeys } from "../../../api/src/domain/context/lorebookKeys";
import { normalizeKnownBy } from "../../../api/src/domain/context/lorebookKnownBy";
import { canonicalKnowerNames, knowerNameKey } from "../../../api/src/domain/context/knowers";
import { sanitizeCreateTag } from "../../../api/src/domain/context/lorebookTags";

// A character's core and Now entry on the machine writers' output path (2026-10-09). A character is kept in a core
// ("<Name>": what rarely changes) and a Now entry ("<Name> — Now": the present tense under a dated CURRENT STATE
// heading); characterNow.ts names the forms and the caps. The writers' prompts say so, and this module holds a batch of
// operations to it before anything is written, so the rolling diff, the campaign audit and any other writer apply one
// rule:
//   a. a CREATE named as a Now entry in any spelling ("Mara — now", "Mara – Now (22 Oct)") is named
//      `nowEntryName(<the core's name>)` and tagged "characters";
//   b. a core CREATE carrying a CURRENT STATE section keeps the rest, and the section goes to the person's Now entry: a
//      new CREATE of it word for word (the core's keys and known_by) when the batch writes no Now entry, else it is
//      taken out and noted. A core UPDATE of a character with no Now entry yet is split the same way;
//   c. a core UPDATE of a character with a Now entry carrying a CURRENT STATE section keeps the rest, and the section
//      replaces the Now entry's CURRENT STATE in an UPDATE of it (its other lines kept), unless the batch already
//      updates the Now entry, when it is taken out and noted;
//   d. a Now CREATE for a person who already has a Now entry becomes an UPDATE of it when the batch has no other
//      UPDATE of it (the stored HISTORICAL sections it leaves out are kept), else it is held;
//   e. a Now CREATE for a person with no core, stored or created in the batch, is held;
//   f. a character still kept in one entry (the single form, written before a campaign's split) and the player
//      character are left exactly as they are, and a Now CREATE for either is held.
// A Now entry is keyed on its core's keys and its keys never grow (an UPDATE of it merges none), so it fires where its
// core fires and never on the words of its present tense. They never include "now" or another broad word: a dash
// annotation that an entry is keyed on becomes one of the person's names (characterPresence.ts, entryIdentityNames), so
// "now" would match the person everywhere.
// A Now entry's knower list is its core's and no writer changes it (2026-11-02): a Now CREATE takes its core's list, an
// UPDATE of a Now entry keeps the stored one, unless the same batch changes the core's list, when the Now entry follows
// it; a character's Records companion takes its core's list on CREATE and keeps its stored one on UPDATE. Lists are
// compared by person, in the campaign's scene names (`roster`). A writer that proposes another list is noted and its
// proposal returned (`listProposals`), and so is a stored Now entry's list when its history goes into a companion on
// the core's list, so the canon writer can ask who knows each new sentence instead: the writers had set and cleared
// whole Now entries' lists from run to run, so the entry's public lines went Narrator-Only in mixed scenes, then its
// unmarked private lines read as known to everyone. A secret in a Now entry or a companion is an inline marker.
// Nothing is dropped silently: every change carries a note, and the text a change takes out of the batch (a section
// the Now entry already has, a held operation's content) is kept in it word for word.

/** The fields of a machine writer's lorebook operation this module reads and writes. The rolling diff's and the
 *  campaign audit's operations both have them; their other fields are optional. */
export interface CharacterWriteOp {
  op: string;
  entry_id?: string;
  name?: string;
  tag?: string;
  content?: string;
  keys?: string[];
  known_by?: string[] | null;
  basis?: string;
}

/** A stored lorebook entry as the normalization reads it. Entries of every tag may be passed; only "characters"
 *  entries count. */
export interface CharacterNowStoredEntry {
  id: string;
  name: string;
  tag: string | null;
  content: string;
  /** The stored JSON key list. */
  keys: string;
  /** The stored JSON knownBy list, null for common knowledge. */
  knownBy?: string | null;
}

export type CharacterNowRule = "now-name" | "split" | "moved" | "dropped" | "now-update" | "held" | "keys" | "knowers";
export type CharacterNowHeldReason = "now-exists" | "duplicate" | "no-core" | "single" | "player-character";

export interface CharacterNowNote {
  rule: CharacterNowRule;
  /** The operation as the writer proposed it: `CREATE "<name>"` or `UPDATE <id> ("<name>")`. */
  op: string;
  /** What the server did with it. */
  action: string;
  /** Text the change took out of the batch, word for word: a section the batch's Now entry already carries, or a
   *  held operation's content. */
  removed?: string;
}

export interface CharacterNowTallies {
  /** Now CREATEs given the canonical name or the "characters" tag. */
  renamed: number;
  /** CURRENT STATE sections that became a new Now entry. */
  split: number;
  /** CURRENT STATE sections that became an UPDATE of the stored Now entry. */
  moved: number;
  /** CURRENT STATE sections taken out of a core because the batch already writes the Now entry. */
  dropped: number;
  /** Now CREATEs that became an UPDATE of the stored Now entry. */
  toUpdate: number;
  held: number;
  /** Keys left off a Now entry. */
  keysDropped: number;
  /** Knower lists a writer proposed for a Now entry or a character's Records companion that the rule replaced: the
   *  stored list kept on an UPDATE, the core's (or the history's entry's) list given to a CREATE. */
  knowersKept: number;
}

/** A knower list a writer proposed and the rule replaced, for the canon writer's knower check: every new sentence of
 *  such an entry is asked about, since the writer judged its text private. `entryId` for an UPDATE, `name` for a
 *  CREATE. */
export interface CharacterNowListProposal { entryId?: string; name: string; proposed: string[]; /** The batch operation it came from. */ source?: number }

export interface CharacterNowResult<T extends CharacterWriteOp> {
  ops: T[];
  /** For each of `ops`, the index of the batch operation it came from: a writer that holds an operation back (a
   *  compare-and-swap conflict) holds what came from it too, and re-normalizes the original later. */
  sources: number[];
  /** The tallies by the batch operation they are about, and the batch operation each note is about: a writer that
   *  holds an operation back accounts only for the rest. */
  sourceTallies: ReadonlyMap<number, CharacterNowTallies>;
  noteSources: number[];
  notes: CharacterNowNote[];
  /** The operations held, as the writer proposed them (after any rename), with why. */
  held: Array<{ op: T; reason: CharacterNowHeldReason }>;
  tallies: CharacterNowTallies;
  /** The non-empty knower lists the rule replaced, by the entry they were proposed for. */
  listProposals: CharacterNowListProposal[];
}

export const emptyCharacterNowTallies = (): CharacterNowTallies => ({ renamed: 0, split: 0, moved: 0, dropped: 0, toUpdate: 0, held: 0, keysDropped: 0, knowersKept: 0 });

/** Whether any tally is above zero: the batch was changed. */
export function characterNowChanged(tallies: CharacterNowTallies): boolean {
  return Object.values(tallies).some((n) => n > 0);
}

/** Adds `from` into `into`, for a writer that normalizes more than once in a run. */
export function addCharacterNowTallies(into: CharacterNowTallies, from: CharacterNowTallies): void {
  for (const key of Object.keys(into) as Array<keyof CharacterNowTallies>) into[key] += from[key];
}

const ANNOTATION_SPLIT = /\s+[—–-]\s+/;
/** An annotation that names the present tense: "Now", "now", "Now (22 Oct)", "Now, 22 October". */
const NOW_PART = /^now(?:\s*(?:\(.*\)|[,:;].*))?$/i;
/** A Records companion or a split part is never a Now entry, whatever its annotation says. */
const RECORD_OR_PART = /\bRecords\b|\bpart\s+\d+/i;
const CURRENT_STATE_HEADING = /^\*\*\s*current state\b/i;
const HISTORICAL_HEADING = /^\*\*\s*historical\b/i;
/** A records pointer section ("**Records:**", "**Historical records:**", "**Archive pointers:**"): a list of the
 *  character's Records entries, never a HISTORICAL section. */
const POINTER_HEADING = /^\*\*\s*(?:(?:historical\s+)?records|archive pointers?)\b/i;

/** Whether a proposed entry name names a character's Now entry in any spelling: "Mara — Now", "Mara — now",
 *  "Mara – Now (22 Oct)", "Tam — Maud's Husband — Now". A Records companion or a split part never does. */
export function isNowEntryName(name: string | null | undefined): boolean {
  const text = String(name ?? "");
  const parts = text.split(ANNOTATION_SPLIT).map((part) => part.trim());
  if (parts.length < 2 || !parts[0] || RECORD_OR_PART.test(text)) return false;
  return parts.slice(1).some((part) => NOW_PART.test(part));
}

/** The person an entry name files a character under: its base name as presence reads it (an annotation,
 *  parentheticals and quotes aside, a leading title dropped from a longer name), as a name key. Entries with the same
 *  key are one person's core, aspects and Now entry. */
export function characterPersonKey(name: string): string {
  return characterNameKey(entryIdentityNames(String(name ?? "")).base);
}

/** A HISTORICAL section's heading (a records pointer is not one). */
export function isHistoricalHeading(line: string): boolean {
  const trimmed = line.trim();
  return HISTORICAL_HEADING.test(trimmed) && !POINTER_HEADING.test(trimmed);
}

/** A section of an entry: from a line that opens a bold heading ("**Physical:**") to the next such line, the rule the
 *  carry check and the size governor read; lines before the first heading form a section with no heading. Lines are
 *  kept as written. */
export interface EntrySection { heading: string | null; lines: string[] }

export function entrySections(content: string): EntrySection[] {
  const out: EntrySection[] = [];
  let current: EntrySection = { heading: null, lines: [] };
  for (const line of String(content ?? "").split("\n")) {
    // A paragraph marker on a line of its own above a list item belongs to its section; it opens none.
    if (line.trim().startsWith("**") && !/^\*\*KNOWN ONLY TO\b/u.test(line.trim())) {
      if (current.heading !== null || current.lines.some((l) => l.trim())) out.push(current);
      current = { heading: line.trim(), lines: [line] };
    } else current.lines.push(line);
  }
  if (current.heading !== null || current.lines.some((l) => l.trim())) out.push(current);
  return out;
}

/** Lines joined, runs of blank lines collapsed to one, and blank lines at either end dropped. */
function tidy(lines: readonly string[]): string {
  const out: string[] = [];
  for (const line of lines) {
    if (!line.trim()) {
      if (out.length > 0 && out[out.length - 1]!.trim()) out.push("");
      continue;
    }
    out.push(line);
  }
  while (out.length > 0 && !out[out.length - 1]!.trim()) out.pop();
  return out.join("\n");
}

const isCurrentState = (section: EntrySection) => section.heading !== null && CURRENT_STATE_HEADING.test(section.heading);

/** `content` split into its CURRENT STATE sections (word for word, in order, a blank line between two) and the rest
 *  (as written, blank-line runs collapsed). */
export function takeCurrentState(content: string): { sections: string; rest: string } {
  const sections = entrySections(content);
  return {
    sections: sections.filter(isCurrentState).map((s) => tidy(s.lines)).join("\n\n"),
    rest: tidy(sections.filter((s) => !isCurrentState(s)).flatMap((s) => s.lines)),
  };
}

/** `content` with its CURRENT STATE replaced by `currentState`: the first CURRENT STATE section gives way to it and
 *  any later one is removed, every other line kept; content with none gets it at the top. */
export function replaceCurrentState(content: string, currentState: string): string {
  const sections = entrySections(content);
  const first = sections.findIndex(isCurrentState);
  if (first < 0) return tidy([...currentState.split("\n"), "", ...String(content ?? "").split("\n")]);
  const lines: string[] = [];
  sections.forEach((section, index) => {
    if (index === first) lines.push("", ...currentState.split("\n"), "");
    else if (!isCurrentState(section)) lines.push(...section.lines);
  });
  return tidy(lines);
}

/** `content` with the HISTORICAL and records pointer sections of `stored` that it leaves out added at its end, word
 *  for word. A section counts as kept when every one of its lines is in `content`. */
export function keepStoredHistory(content: string, stored: string): { content: string; kept: number } {
  const present = new Set(String(content ?? "").split("\n").map((l) => l.trim()).filter(Boolean));
  const missing = entrySections(stored)
    .filter((s) => s.heading !== null && (isHistoricalHeading(s.heading) || POINTER_HEADING.test(s.heading)))
    .filter((s) => s.lines.some((l) => l.trim() && !present.has(l.trim())));
  if (missing.length === 0) return { content, kept: 0 };
  return { content: tidy([...String(content).split("\n"), "", ...missing.flatMap((s) => [...s.lines, ""])]), kept: missing.length };
}

/** A Now entry's keys: normalized, without "now" or another broad word, and without a key that is itself a Now entry's
 *  name. */
export function nowEntryKeys(keys: unknown): { keys: string[]; dropped: string[] } {
  const listed = normalizeKeyList(keys).keys;
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const key of listed) {
    const bare = key.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (!bare || splitBroadRetrievalKeys([bare]).dropped.length > 0 || isNowEntryName(key)) dropped.push(key);
    else kept.push(key);
  }
  return { keys: kept, dropped };
}

interface Person<E> {
  cores: E[];
  nows: E[];
  form: CharacterForm;
}

/** The stored characters entries by person (`characterPersonKey`): their cores and other entries, their Now entries,
 *  and their form. */
function peopleOf<E extends { name: string; tag: string | null; content: string }>(stored: readonly E[]): Map<string, Person<E>> {
  const people = new Map<string, Person<E>>();
  for (const entry of stored) {
    if (entry.tag?.trim() !== "characters") continue;
    const key = characterPersonKey(entry.name);
    if (!key) continue;
    const person = people.get(key) ?? { cores: [], nows: [], form: "new" as CharacterForm };
    (isNowEntry(entry) ? person.nows : person.cores).push(entry);
    people.set(key, person);
  }
  for (const person of people.values()) person.form = characterForm([...person.cores, ...person.nows]);
  return people;
}

/** Each person's form by `characterPersonKey`, from the stored entries (only "characters" entries count). A person
 *  with no entry is "new". */
export function characterFormsByPerson(stored: ReadonlyArray<{ name: string; tag: string | null; content: string }>): Map<string, CharacterForm> {
  return new Map([...peopleOf(stored)].map(([key, person]) => [key, person.form]));
}

type Role = "core-create" | "now-create" | "core-update" | "now-update";

/** A characters entry's role for its size cap: a core (or another entry beside a Now entry, or a core with none yet), a
 *  Now entry, or an entry of a character still kept whole. */
export type CharacterRole = "core" | "now" | "single";

export interface CharacterOpCap {
  cap: number;
  role: CharacterRole;
  form: CharacterForm;
  /** The characters of the character's other entries as the batch leaves them, which a Now entry's cap leaves out. */
  coreLength: number;
}

/** The length a character's Now entry shares its 12,000 characters with: the person's other entries that are not Now
 *  entries, a constant core included (a constant loads every turn, so it always shares the Now entry's room). The
 *  writers count it the same way. */
export function personCoreLength(entries: ReadonlyArray<{ name: string; tag: string | null; content: string | null }>): number {
  return entries.filter((e) => !isNowEntry(e)).reduce((n, e) => n + (e.content ?? "").length, 0);
}

/**
 * The size cap of each characters operation in a batch (`characterEntryCap`), by the entry's role and its character's
 * form: the stored entries' form with the batch's CREATEs added (a Now entry the batch creates puts its character in
 * the core and Now form; an UPDATE never changes the form). A core and its Now entry share 12,000 characters, so a Now
 * entry's cap is what its character's other entries leave as the batch writes them (counted at most 6,000); a core
 * beside a Now entry is capped at 6,000; an entry of a character still kept whole, or a core with no Now entry yet, at
 * 12,000. Null for an operation that writes no characters entry.
 */
export function characterOpCaps<T extends CharacterWriteOp>(ops: readonly T[], stored: readonly CharacterNowStoredEntry[]): (op: T) => CharacterOpCap | null {
  const byId = new Map(stored.map((e) => [e.id, e]));
  type Slot = { name: string; tag: string; content: string };
  /** Per character: their entries as stored and created (for the form), and as the batch leaves them (for lengths). */
  const forms = new Map<string, Map<string, Slot>>();
  const after = new Map<string, Map<string, Slot>>();
  const put = (into: Map<string, Map<string, Slot>>, name: string, slot: string, content: string) => {
    const key = characterPersonKey(name);
    const entries = into.get(key) ?? new Map<string, Slot>();
    entries.set(slot, { name, tag: "characters", content });
    into.set(key, entries);
  };
  for (const e of stored) {
    if (e.tag?.trim() !== "characters") continue;
    put(forms, e.name, e.id, e.content);
    put(after, e.name, e.id, e.content);
  }
  const written = (op: T): { name: string; tag: string } | null => {
    if (op.op === "CREATE" && typeof op.name === "string" && sanitizeCreateTag(op.tag).tag === "characters") return { name: op.name, tag: "characters" };
    const target = op.op === "UPDATE" && op.entry_id ? byId.get(op.entry_id) : undefined;
    return target && target.tag?.trim() === "characters" ? { name: target.name, tag: "characters" } : null;
  };
  for (const op of ops) {
    const entry = written(op);
    if (!entry || typeof op.content !== "string") continue;
    if (op.op === "CREATE") put(forms, entry.name, `create:${entry.name}`, op.content);
    put(after, entry.name, op.op === "CREATE" ? `create:${entry.name}` : op.entry_id!, op.content);
  }
  return (op) => {
    const entry = written(op);
    if (!entry) return null;
    const key = characterPersonKey(entry.name);
    const form = characterForm([...(forms.get(key)?.values() ?? [])]);
    const coreLength = personCoreLength([...(after.get(key)?.values() ?? [])]);
    const role: CharacterRole = isNowEntry(entry) ? "now" : form === "single" ? "single" : "core";
    return { cap: characterEntryCap(entry, form, coreLength), role, form, coreLength };
  };
}

const storedKnownByList = (json: string | null | undefined): string[] | null => {
  if (!json) return null;
  try { return normalizeKnownBy(JSON.parse(json)).knownBy; } catch { return null; }
};

/** Whether two knower lists name the same people, case and order aside (null and an empty list are one). */
export function sameKnowerList(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  const fold = (list: readonly string[] | null | undefined) => [...new Set((list ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean))].sort();
  const x = fold(a);
  const y = fold(b);
  return x.length === y.length && x.every((n, i) => n === y[i]);
}

const listText = (list: readonly string[] | null) => (list && list.length > 0 ? list.join(", ") : "none (common knowledge)");

/**
 * Holds a batch of a writer's operations to the core and Now entry rule (the header above), against the stored
 * entries of the campaign (`stored`: its enabled entries; every tag may be passed). `playerNames` are the session's
 * player-character names. `unchanged`, when the writer has such an operation, declares a core unchanged: a core UPDATE
 * that held nothing but its CURRENT STATE, or nothing beyond its stored text and a CURRENT STATE, becomes it rather
 * than replacing the core (without it that UPDATE is left out). The result's operations keep the batch's order; an
 * operation this adds follows the one it came from. Pure: the same batch and entries give the same result, and a
 * normalized batch comes back unchanged.
 */
export function normalizeCharacterNowOps<T extends CharacterWriteOp>(
  ops: readonly T[],
  stored: readonly CharacterNowStoredEntry[],
  options: { playerNames?: readonly string[]; unchanged?: (entryId: string) => T; roster?: readonly string[] } = {},
): CharacterNowResult<T> {
  const tallies = emptyCharacterNowTallies();
  const notes: Array<CharacterNowNote & { at: number }> = [];
  const held: Array<{ op: T; reason: CharacterNowHeldReason; at: number }> = [];
  const playerKeys = new Set((options.playerNames ?? []).map((n) => characterNameKey(String(n ?? "").trim())).filter(Boolean));
  const byId = new Map(stored.map((e) => [e.id, e]));
  const people = peopleOf(stored);

  const label = (op: CharacterWriteOp): string => op.op === "CREATE"
    ? `CREATE "${op.name ?? "(unnamed)"}"`
    : `UPDATE ${op.entry_id} ("${(op.entry_id && byId.get(op.entry_id)?.name) ?? op.entry_id}")`;
  const isCharacterCreate = (op: CharacterWriteOp) => op.op === "CREATE" && typeof op.name === "string" && sanitizeCreateTag(op.tag).tag === "characters";

  // Working state: the batch's operations by index (null once taken out) and the operations added after each.
  const out: Array<T | null> = [...ops];
  const after = new Map<number, T[]>();
  const addAfter = (index: number, op: T) => after.set(index, [...(after.get(index) ?? []), op]);
  const note = (at: number, rule: CharacterNowRule, op: string, action: string, removed?: string) => notes.push({ at, rule, op, action, ...(removed ? { removed } : {}) });
  const sourceTallies = new Map<number, CharacterNowTallies>();
  const bump = (at: number, key: keyof CharacterNowTallies, n = 1) => {
    tallies[key] += n;
    const forSource = sourceTallies.get(at) ?? emptyCharacterNowTallies();
    forSource[key] += n;
    sourceTallies.set(at, forSource);
  };
  const hold = (at: number, op: T, reason: CharacterNowHeldReason, why: string) => {
    held.push({ op, reason, at });
    bump(at, "held");
    note(at, "held", label(op), `held: ${why}`, op.content ?? "");
    out[at] = null;
  };
  // (g) Knower lists: the proposals the rule replaced, for the canon writer's knower check.
  const listProposals: Array<CharacterNowListProposal & { at: number }> = [];
  /** An UPDATE of a stored Now entry keeps the stored list: a proposal of another is noted (and, when it names
   *  people, returned). `op` is the operation as the writer proposed it. */
  /** A knower list in the campaign's scene names, so two spellings of one person compare equal. */
  const canonicalList = (list: readonly string[] | null): string[] | null => (list && list.length > 0 && options.roster && options.roster.length > 0 ? canonicalKnowerNames(list, options.roster).names : list && list.length > 0 ? [...list] : null);
  const samePeople = (a: readonly string[] | null, b: readonly string[] | null) => sameKnowerList(canonicalList(a), canonicalList(b));
  /** Whether `proposed` names only people `stored` names (or `stored` is unlisted): a list that tells no one new. */
  const narrowerList = (proposed: readonly string[] | null, stored: readonly string[] | null) => {
    const p = canonicalList(proposed);
    if (!p) return false;
    const st = canonicalList(stored);
    if (!st) return true;
    const keys = new Set(st.map((n) => knowerNameKey(n)));
    return p.every((n) => keys.has(knowerNameKey(n)));
  };
  const keepStoredList = (at: number, op: CharacterWriteOp, target: CharacterNowStoredEntry) => {
    if (op.known_by === undefined) return;
    const proposed = normalizeKnownBy(op.known_by).knownBy;
    const stored = storedKnownByList(target.knownBy);
    if (samePeople(proposed, stored)) return;
    bump(at, "knowersKept");
    note(at, "knowers", label(op), `kept its knower list (${listText(stored)}) against the writer's ${listText(proposed)}: a Now entry and a character's Records companion keep their core's list, and a secret in them is an inline marker`);
    if (proposed) listProposals.push({ at, entryId: target.id, name: target.name, proposed });
  };

  // (a) A Now CREATE in any spelling takes the canonical name and the "characters" tag. A CREATE under another tag is
  // a character's only when its name's person has a core, stored or created in the batch.
  const coreCreateKeys = new Set(ops.filter((op) => isCharacterCreate(op) && !isNowEntryName(op.name)).map((op) => characterPersonKey(op.name!)));
  /** The name a person's Now entry takes: after their stored core (one without an annotation first), else a core the
   *  batch creates, else the name as proposed. */
  const nowNameFor = (key: string, proposed: string): string => {
    const cores = people.get(key)?.cores ?? [];
    const core = cores.find((e) => characterBaseName(e.name) === e.name.trim()) ?? cores[0]
      ?? ops.find((op) => isCharacterCreate(op) && !isNowEntryName(op.name) && characterPersonKey(op.name!) === key);
    return nowEntryName(core?.name ?? proposed);
  };
  out.forEach((op, index) => {
    if (!op || op.op !== "CREATE" || !isNowEntryName(op.name)) return;
    const key = characterPersonKey(op.name!);
    const tag = sanitizeCreateTag(op.tag).tag;
    if (tag !== "characters" && tag !== null && (people.get(key)?.cores.length ?? 0) === 0 && !coreCreateKeys.has(key)) return;
    const name = nowNameFor(key, op.name!);
    if (name === op.name && tag === "characters") return;
    out[index] = { ...op, name, tag: "characters" };
    bump(index, "renamed");
    note(index, "now-name", label(op), `named "${name}"${tag === "characters" ? "" : ', tagged "characters"'}`);
  });

  // Each character operation by person and role.
  const groups = new Map<string, Array<{ index: number; role: Role }>>();
  out.forEach((op, index) => {
    if (!op) return;
    let key: string | null = null;
    let role: Role | null = null;
    if (isCharacterCreate(op)) { key = characterPersonKey(op.name!); role = isNowEntryName(op.name) ? "now-create" : "core-create"; }
    else if (op.op === "UPDATE" && op.entry_id) {
      const target = byId.get(op.entry_id);
      if (target && target.tag?.trim() === "characters") { key = characterPersonKey(target.name); role = isNowEntry(target) ? "now-update" : "core-update"; }
    }
    if (!key || !role) return;
    groups.set(key, [...(groups.get(key) ?? []), { index, role }]);
  });

  for (const [key, list] of groups) {
    const person = people.get(key);
    const player = playerKeys.has(key);
    // (f) The single form and the player character keep their entries as they are.
    if (player || person?.form === "single") {
      for (const { index, role } of list) {
        if (role !== "now-create") continue;
        if (player) hold(index, out[index]!, "player-character", "the player character never gets a Now entry");
        else hold(index, out[index]!, "single", "this character is still kept in one entry, which carries their CURRENT STATE, until the campaign's split");
      }
      continue;
    }

    // Take the CURRENT STATE out of each core operation; deliver it below.
    const deliveries: Array<{ index: number; text: string; keys: unknown; knownBy: string[] | null | undefined; from: string }> = [];
    let coreCreated = false;
    for (const { index, role } of list) {
      const op = out[index]!;
      if (role !== "core-create" && role !== "core-update") continue;
      if (typeof op.content !== "string" || !hasCurrentStateSection(op.content)) {
        if (role === "core-create" && typeof op.content === "string" && op.content.trim()) coreCreated = true;
        continue;
      }
      const { sections, rest } = takeCurrentState(op.content);
      const target = op.entry_id ? byId.get(op.entry_id) : undefined;
      deliveries.push({
        index,
        text: sections,
        keys: role === "core-create" ? op.keys : parseStoredKeys(target?.keys),
        knownBy: role === "core-create" ? op.known_by : storedKnownByList(target?.knownBy),
        from: label(op),
      });
      if (role === "core-create") {
        if (rest.trim()) { out[index] = { ...op, content: rest }; coreCreated = true; }
        else out[index] = null;
      } else if (rest.trim() && rest.trim() !== target?.content.trim()) out[index] = { ...op, content: rest };
      else if (target && op.known_by !== undefined && !samePeople(normalizeKnownBy(op.known_by).knownBy, storedKnownByList(target.knownBy))) {
        // The core's words are unchanged but the writer changed its list. A narrower list (fewer people, or a list where
        // the core had none) is kept as a list-only UPDATE, so the Now entry follows it; any other change is noted and
        // proposed, never applied here.
        const proposed = normalizeKnownBy(op.known_by).knownBy;
        const stored = storedKnownByList(target.knownBy);
        if (narrowerList(proposed, stored)) out[index] = { ...op, content: target.content };
        else {
          note(index, "knowers", label(op), `left the core's knower list (${listText(stored)}) as stored: the writer's ${listText(proposed)} came with no other change to the core`);
          if (proposed) listProposals.push({ at: index, entryId: target.id, name: target.name, proposed });
          out[index] = options.unchanged ? options.unchanged(op.entry_id!) : null;
        }
      } else out[index] = options.unchanged ? options.unchanged(op.entry_id!) : null;
    }
    const hasCore = (person?.cores.length ?? 0) > 0 || coreCreated;
    const storedNow = person?.nows.find((e) => e.name === nowNameFor(key, e.name)) ?? person?.nows[0];

    // The person's Now entry as the batch writes it: an UPDATE of the stored one, or one CREATE.
    let nowWrite: number | null = list.find((x) => x.role === "now-update" && out[x.index])?.index ?? null;
    for (const { index, role } of list) {
      if (role !== "now-create" || !out[index]) continue;
      const op = out[index]!;
      if (!hasCore) { hold(index, op, "no-core", "a Now entry never stands alone, and this character has no core"); continue; }
      if (storedNow) {
        if (nowWrite !== null) { hold(index, op, "now-exists", `the batch already updates the Now entry "${storedNow.name}"`); continue; }
        // (d) The CREATE becomes an UPDATE of the stored Now entry; its stored history stays, and so does the stored
        // entry's knower list (g).
        const merged = keepStoredHistory(op.content ?? "", storedNow.content);
        const update = { ...op, op: "UPDATE", entry_id: storedNow.id, content: merged.content } as T; // T's other fields are optional in both writers' op types
        delete update.name; delete update.tag; delete update.known_by;
        out[index] = update;
        nowWrite = index;
        bump(index, "toUpdate");
        note(index, "now-update", label(op), `became UPDATE ${storedNow.id} of the existing Now entry "${storedNow.name}"${merged.kept > 0 ? `, keeping ${merged.kept} stored HISTORICAL or records section${merged.kept === 1 ? "" : "s"} it left out` : ""}`);
        keepStoredList(index, op, storedNow);
        continue;
      }
      if (nowWrite !== null) { hold(index, op, "duplicate", "the batch already creates this character's Now entry"); continue; }
      nowWrite = index;
    }

    for (const d of deliveries) {
      if (nowWrite !== null) {
        bump(d.index, "dropped");
        note(d.index, "dropped", d.from, "its CURRENT STATE section was taken out of the core: the batch already writes the character's Now entry", d.text);
        continue;
      }
      const basis = typeof ops[d.index]?.basis === "string" ? { basis: ops[d.index]!.basis } : {};
      if (storedNow) {
        // (c) The section replaces the stored Now entry's CURRENT STATE; its other lines stay.
        addAfter(d.index, { ...basis, op: "UPDATE", entry_id: storedNow.id, content: replaceCurrentState(storedNow.content, d.text) } as T); // T's other fields are optional
        nowWrite = d.index;
        bump(d.index, "moved");
        note(d.index, "moved", d.from, `its CURRENT STATE section moved to UPDATE ${storedNow.id} ("${storedNow.name}"), replacing that entry's CURRENT STATE`);
        continue;
      }
      const name = nowNameFor(key, ops[d.index]?.name ?? byId.get(ops[d.index]?.entry_id ?? "")?.name ?? key);
      const created = { ...basis, op: "CREATE", name, tag: "characters", content: d.text, keys: nowEntryKeys(d.keys).keys, known_by: d.knownBy ?? null } as T; // T's other fields are optional
      if (!hasCore) {
        // A core CREATE that held nothing but its CURRENT STATE: there is no core for a Now entry to stand beside.
        held.push({ op: created, reason: "no-core", at: d.index });
        bump(d.index, "held");
        note(d.index, "held", d.from, "held: its CURRENT STATE section was all it held, and a Now entry never stands alone", d.text);
        continue;
      }
      // (b) The section becomes the character's new Now entry.
      addAfter(d.index, created);
      nowWrite = d.index;
      bump(d.index, "split");
      note(d.index, "split", d.from, `its CURRENT STATE section became CREATE "${name}"`);
    }
  }

  // A Now entry's keys: its core's, never more, and they never grow. A Now CREATE is keyed on its core's keys (the
  // stored core filed under the bare name first, else the core the batch creates), without "now" or another broad
  // word; an UPDATE of a Now entry merges no keys. Keys a writer proposed beyond those are noted and left off, so the
  // entry fires where its core fires and never on the words of its present tense.
  const keysOfCreatedCores = new Map<string, string[]>();
  for (const op of out) {
    if (!op || !isCharacterCreate(op) || isNowEntryName(op.name)) continue;
    const key = characterPersonKey(op.name!);
    if (!keysOfCreatedCores.has(key)) keysOfCreatedCores.set(key, normalizeKeyList(op.keys ?? []).keys);
  }
  const coreKeysOf = (key: string): string[] | null => {
    const cores = people.get(key)?.cores ?? [];
    const core = cores.find((e) => characterBaseName(e.name) === e.name.trim()) ?? cores[0];
    return core ? parseStoredKeys(core.keys) : keysOfCreatedCores.get(key) ?? null;
  };
  const cleanKeys = (op: T, index: number): T => {
    if (isCharacterCreate(op) && isNowEntryName(op.name)) {
      const proposed = normalizeKeyList(op.keys ?? []).keys;
      const coreKeys = coreKeysOf(characterPersonKey(op.name!));
      const keys = nowEntryKeys(coreKeys ?? proposed).keys;
      if (Array.isArray(op.keys) && op.keys.length === keys.length && op.keys.every((k, i) => k === keys[i])) return op;
      const lower = (list: readonly string[]) => new Set(list.map((k) => k.toLowerCase()));
      const kept = lower(keys);
      const left = proposed.filter((k) => !kept.has(k.toLowerCase()));
      const added = keys.filter((k) => !lower(proposed).has(k.toLowerCase()));
      if (left.length > 0) bump(index, "keysDropped", left.length);
      if (left.length > 0 || added.length > 0) {
        note(index, "keys", label(op), coreKeys
          ? `keyed on its core's keys${keys.length > 0 ? `: ${keys.join(", ")}` : " (it has none)"}${left.length > 0 ? `; left off: ${left.join(", ")}` : ""}`
          : `keys left off the Now entry: ${left.join(", ")}`);
      }
      return { ...op, keys };
    }
    const target = op.op === "UPDATE" && op.entry_id ? byId.get(op.entry_id) : undefined;
    if (!target || !isNowEntry(target) || op.keys === undefined) return op;
    const stored = new Set(parseStoredKeys(target.keys).map((k) => k.toLowerCase()));
    const left = normalizeKeyList(op.keys).keys.filter((k) => !stored.has(k.toLowerCase()));
    if (left.length > 0) {
      bump(index, "keysDropped", left.length);
      note(index, "keys", label(op), `keys left off the Now entry, which keeps its core's keys: ${left.join(", ")}`);
    }
    const next: T = { ...op };
    delete next.keys;
    return next;
  };

  // (g) A Now entry's knower list is its core's: a Now CREATE takes the core's (the stored core filed under the bare
  // name first, else the core the batch creates, the one filed under its own base name first), an UPDATE of a Now entry
  // keeps the stored list unless the batch changes the core's list (then it follows), and a character's Records
  // companion takes its core's list on CREATE and keeps its stored one on UPDATE.
  const coreListsCreated = new Map<string, string[] | null>();
  for (const op of out) {
    if (!op || !isCharacterCreate(op) || isNowEntryName(op.name)) continue;
    const key = characterPersonKey(op.name!);
    const bare = characterBaseName(op.name!) === op.name!.trim();
    if (!coreListsCreated.has(key) || bare) coreListsCreated.set(key, normalizeKnownBy(op.known_by).knownBy);
  }
  const storedCoreOf = (key: string) => {
    const cores = people.get(key)?.cores ?? [];
    return cores.find((e) => characterBaseName(e.name) === e.name.trim()) ?? cores[0];
  };
  // A core's list the batch changes, by person: the Now entry follows it.
  const coreListsChanged = new Map<string, string[] | null>();
  for (const op of out) {
    if (!op || op.op !== "UPDATE" || !op.entry_id || op.known_by === undefined) continue;
    const target = byId.get(op.entry_id);
    if (!target || target.tag?.trim() !== "characters" || isNowEntry(target)) continue;
    const key = characterPersonKey(target.name);
    if (storedCoreOf(key)?.id !== target.id) continue;
    const proposed = normalizeKnownBy(op.known_by).knownBy;
    if (!samePeople(proposed, storedKnownByList(target.knownBy))) coreListsChanged.set(key, proposed);
  }
  /** The person's core list as the batch leaves it, or undefined when the person has no core. */
  const coreListOf = (key: string): string[] | null | undefined => {
    if (coreListsChanged.has(key)) return coreListsChanged.get(key)!;
    const core = storedCoreOf(key);
    if (core) return storedKnownByList(core.knownBy);
    return coreListsCreated.has(key) ? coreListsCreated.get(key)! : undefined;
  };
  const giveList = (op: T, index: number, wanted: string[] | null, what: string): T => {
    const proposed = normalizeKnownBy(op.known_by).knownBy;
    const given = canonicalList(wanted);
    if (samePeople(proposed, wanted)) return op.known_by === undefined || sameKnowerList(proposed, given) ? op : { ...op, known_by: given };
    if (op.known_by !== undefined) {
      bump(index, "knowersKept");
      note(index, "knowers", label(op), `given ${what} knower list (${listText(given)}) in place of the writer's ${listText(proposed)}`);
      if (proposed) listProposals.push({ at: index, name: op.name ?? "", proposed });
    } else note(index, "knowers", label(op), `given ${what} knower list (${listText(given)})`);
    return { ...op, known_by: given };
  };
  /** The person a character's Records companion belongs to, or null (a place's records, the player character's). */
  const companionPerson = (name: string): string | null => {
    const owner = recordsOwner(name);
    const key = owner ? characterPersonKey(owner) : "";
    if (!key || playerKeys.has(key) || (!people.get(key)?.cores.length && !coreListsCreated.has(key))) return null;
    return key;
  };
  const nowsUpdated = new Set(out.flatMap((op) => (op && op.op === "UPDATE" && op.entry_id && byId.get(op.entry_id) && isNowEntry(byId.get(op.entry_id)!) ? [op.entry_id] : [])));
  const cleanKnowers = (op: T, index: number): T => {
    if (isCharacterCreate(op) && isNowEntryName(op.name)) {
      const wanted = coreListOf(characterPersonKey(op.name!));
      return wanted === undefined ? op : giveList(op, index, wanted, "its core's");
    }
    if (op.op === "CREATE" && typeof op.name === "string") {
      const key = companionPerson(op.name);
      const wanted = key ? coreListOf(key) : undefined;
      if (!key || wanted === undefined) return op;
      // History moved out of a Now entry stored on another list goes to the core's list: every sentence of it is asked
      // about, as if the writer had proposed that list.
      const now = people.get(key)?.nows.find((e) => e.name === nowNameFor(key, e.name)) ?? people.get(key)?.nows[0];
      const nowList = now ? storedKnownByList(now.knownBy) : null;
      if (nowList && !samePeople(nowList, wanted) && !samePeople(normalizeKnownBy(op.known_by).knownBy, nowList)) listProposals.push({ at: index, name: op.name, proposed: nowList });
      return giveList(op, index, wanted, "its core's");
    }
    const target = op.op === "UPDATE" && op.entry_id ? byId.get(op.entry_id) : undefined;
    if (!target) return op;
    const isNow = isNowEntry(target) && target.tag?.trim() === "characters";
    const companionKey = !isNow ? companionPerson(target.name) : null;
    if (!isNow && !companionKey) return op;
    const key = characterPersonKey(isNow ? target.name : recordsOwner(target.name)!);
    if (isNow && coreListsChanged.has(key)) {
      const next = giveList({ ...op, known_by: op.known_by } as T, index, coreListsChanged.get(key)!, "its core's new");
      return next.known_by === undefined ? { ...next, known_by: canonicalList(coreListsChanged.get(key)!) } : next;
    }
    if (op.known_by === undefined) return op;
    keepStoredList(index, op, target);
    const next: T = { ...op };
    delete next.known_by;
    return next;
  };
  // A Now entry whose core's list the batch changes and which the batch does not write follows in an UPDATE of its own.
  for (const [key, list] of coreListsChanged) {
    const now = people.get(key)?.nows.find((e) => e.name === nowNameFor(key, e.name)) ?? people.get(key)?.nows[0];
    if (!now || nowsUpdated.has(now.id) || samePeople(storedKnownByList(now.knownBy), list)) continue;
    const at = out.findIndex((op) => op && op.op === "UPDATE" && op.entry_id === storedCoreOf(key)?.id);
    if (at < 0) continue;
    addAfter(at, { op: "UPDATE", entry_id: now.id, content: now.content, known_by: canonicalList(list) } as T); // T's other fields are optional
    note(at, "knowers", `UPDATE ${now.id} ("${now.name}")`, `follows its core's new knower list (${listText(canonicalList(list))})`);
  }

  const result: T[] = [];
  const sources: number[] = [];
  out.forEach((op, index) => {
    if (op) { result.push(cleanKnowers(cleanKeys(op, index), index)); sources.push(index); }
    for (const added of after.get(index) ?? []) { result.push(cleanKnowers(cleanKeys(added, index), index)); sources.push(index); }
  });
  notes.sort((a, b) => a.at - b.at);
  held.sort((a, b) => a.at - b.at);
  return {
    ops: result,
    sources,
    sourceTallies,
    noteSources: notes.map((n) => n.at),
    notes: notes.map(({ at: _at, ...n }) => n),
    held: held.map(({ at: _at, ...h }) => h),
    tallies,
    listProposals: listProposals.sort((a, b) => a.at - b.at).map(({ at, ...p }) => ({ ...p, source: at })),
  };
}
