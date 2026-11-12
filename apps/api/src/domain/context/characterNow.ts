// A character's core and Now entry (2026-10-09). A character is kept in two "characters" entries: the core
// ("<Name>") holds what rarely changes (identity, appearance, voice and speech, personality, background, skills, the
// lasting shape of each relationship) and the Now entry ("<Name> — Now") holds the present tense under a dated
// CURRENT STATE heading (condition and its causes, bindings and rank, where they are and what they are doing, how
// things stand with the others right now, and what they know that the next scene depends on). Entries sharing a base
// name are one person to presence resolution (characterPresence.ts), so the Now entry loads with its core whenever
// the character is on stage.
//
// Entries written before the split keep the present tense inside the core: such a character is in the "single" form
// until a campaign's split converts it, and the writers maintain it in place meanwhile.
//
// The name rules (the base name, the Now entry's name and its recognition) live in the contracts package, which the
// wizard's lint shares; they are exported here unchanged.
import { characterBaseName, isNowEntry } from "@tracyhill-rp/contracts";

export { NOW_ANNOTATION, characterBaseName, isNowEntry, nowEntryName } from "@tracyhill-rp/contracts";

const CURRENT_STATE_LINE = /^\*\*\s*current state\b/i;

const RECORDS_NAME = /^(.+?)\s+—\s+.*\bRecords\b/;
/** The owner a Records companion belongs to ("Mara — Supper Records (7 October)" → "Mara"), else null. A character's
 *  companion holds history moved out of its core or Now entry word for word. */
export function recordsOwner(name: string): string | null {
  const m = RECORDS_NAME.exec(name.trim());
  return m ? m[1]!.trim() : null;
}

/** Size caps in characters. A core and its Now entry always load together, and two entries indelibly linked count as
 *  one entry for the context budget, so together they keep the single entry's 12,000:
 *  the Now entry's cap is what its core leaves. The core alone stays under 6,000: it holds only what rarely changes,
 *  which is seldom more than 1,500 characters, while the present tense is the longer part and can run to several
 *  thousand. */
export const CHARACTER_CORE_MAX_CHARS = 6000;
export const CHARACTER_SINGLE_MAX_CHARS = 12000;

/** How a character is kept: "now" when a Now entry exists; "single" when there is none and an entry still carries a
 *  CURRENT STATE section (written before the split); "new" when there is neither. */
export type CharacterForm = "now" | "single" | "new";

/** Whether content carries a CURRENT STATE section: a line opening with the bold heading. */
export function hasCurrentStateSection(content: string | null | undefined): boolean {
  return String(content ?? "").split("\n").some((line) => CURRENT_STATE_LINE.test(line.trim()));
}

/** The form of one character from the entries of their identity (all of them, any tag; only "characters" entries
 *  count). */
export function characterForm(entries: ReadonlyArray<{ name: string; tag: string | null | undefined; content: string | null | undefined }>): CharacterForm {
  const own = entries.filter((e) => e.tag?.trim() === "characters");
  if (own.some(isNowEntry)) return "now";
  return own.some((e) => hasCurrentStateSection(e.content)) ? "single" : "new";
}

/** The size cap of a characters entry, by its role and its character's form: a core beside a Now entry 6,000; the Now
 *  entry what its core leaves of 12,000 (`coreLength`, the core's length as it will be stored); any other 12,000. */
export function characterEntryCap(entry: { name: string; tag: string | null | undefined }, form: CharacterForm, coreLength = 0): number {
  if (isNowEntry(entry)) return CHARACTER_SINGLE_MAX_CHARS - Math.min(Math.max(0, coreLength), CHARACTER_CORE_MAX_CHARS);
  return form === "now" ? CHARACTER_CORE_MAX_CHARS : CHARACTER_SINGLE_MAX_CHARS;
}

/** A characters entry's base name for comparing two entries: case and runs of whitespace folded. */
export function characterBaseKey(name: string): string {
  return characterBaseName(name).toLocaleLowerCase().replace(/\s+/g, " ");
}

/** The core of each Now entry among `entries`: the characters entry filed under the same base name (in any case) that
 *  is not a Now entry, the one named exactly that name first, else the first in `entries`. A Now entry without one is
 *  left out of the map. */
export function coresOfNowEntries<T extends { name: string; tag: string | null | undefined }>(entries: readonly T[]): Map<T, T> {
  const isExact = (entry: T) => entry.name.trim().toLocaleLowerCase().replace(/\s+/g, " ") === characterBaseKey(entry.name);
  const cores = new Map<string, T>();
  for (const entry of entries) {
    if (entry.tag?.trim() !== "characters" || isNowEntry(entry)) continue;
    const key = characterBaseKey(entry.name);
    const held = cores.get(key);
    if (!held || (isExact(entry) && !isExact(held))) cores.set(key, entry);
  }
  const out = new Map<T, T>();
  for (const entry of entries) {
    const core = isNowEntry(entry) ? cores.get(characterBaseKey(entry.name)) : undefined;
    if (core) out.set(entry, core);
  }
  return out;
}
