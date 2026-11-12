// Who a knower list names (an entry's `known_by`).
//
// A restricted entry is Scene Knowledge only when every present character is on its knower list. The lists are
// written by models and people in whatever form came to hand: a first name ("Mara"), a surname ("Hale"), a title
// the scenes do not use ("Sheriff Bram Hale", "Reverend Doran Ashe"), a nickname ("Nessa 'Gran' Kesh").
// Compared as written, such a knower never matches the scene's name, so the entry goes narrator-only with that
// character named among those who must not reference it. A character's own core or Now entry, scoped to the
// people who know them, is likewise withheld from the character themselves when its list leaves its subject off.
//
// Three things here:
//   - `knowerNameKey`, the comparison form of a name (quotes, parentheticals and leading titles aside);
//   - `canonicalKnowerNames` and `canonicalizeKnownOnlyMarkers`, which map the names a writer stores onto the scene
//     names of the campaign's roster;
//   - `knowsEntry`, the render-time test: a present character knows a restricted entry when a knower name is theirs
//     (as written, by name key, or, with routing from the scoring job, by resolving to the same person) or when the
//     entry is one of their own character entries.
import { characterNameKey, withoutLeadingTitles } from "../chat/characterNames";
import { entryIdentityNames } from "./characterPresence";

/** The comparison form of a person's name: a quoted nickname and parentheticals removed, leading titles dropped (two
 *  words kept, `characterNameKey`), lowercased. "Nessa 'Gran' Kesh" and "Nessa Kesh" share one. */
export function knowerNameKey(name: string): string {
  const raw = String(name ?? "").trim();
  if (!raw) return "";
  const base = entryIdentityNames(raw).base;
  return characterNameKey(base || raw);
}

function nameWords(key: string): string[] {
  return key.split(/[^\p{L}\p{N}'’-]+/u).filter(Boolean);
}

/** One person of a roster: every roster spelling that shares a name key, the first of them standing for the rest. */
interface RosterPerson { key: string; name: string; words: string[] }

/** The people a campaign's roster names (the scene names, in first-appearance order), one per name key. */
export function rosterPeople(roster: readonly string[]): RosterPerson[] {
  const people: RosterPerson[] = [];
  const byKey = new Map<string, RosterPerson>();
  for (const raw of roster) {
    const name = String(raw ?? "").trim();
    const key = knowerNameKey(name);
    if (!name || !key || byKey.has(key)) continue;
    const person = { key, name, words: nameWords(key) };
    byKey.set(key, person);
    people.push(person);
  }
  return people;
}

/** The roster person a knower name is: the same name key, or, for one word (titles aside), the one person whose first
 *  or last name it is. Null when nobody fits or several people do: an ambiguous name is never guessed. */
export function rosterPersonFor(name: string, people: readonly RosterPerson[]): RosterPerson | null {
  const key = knowerNameKey(name);
  if (!key) return null;
  const exact = people.filter((p) => p.key === key);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) return null;
  const words = nameWords(characterNameKey(withoutLeadingTitles(String(name).trim())));
  if (words.length !== 1) return null;
  const word = words[0]!;
  const fits = people.filter((p) => p.words.length >= 2 && (p.words[0] === word || p.words[p.words.length - 1] === word));
  return fits.length === 1 ? fits[0]! : null;
}

export interface CanonicalOptions {
  /** Keep a name that already shares its person's name key as written ("Sheriff Bram Hale" for "Bram Hale"):
   *  only a name that matches no one by key ("Mara", "CORIN") is rewritten. A repair of stored lists uses it, so a
   *  spelling that already matches is not churned. */
  keepMatching?: boolean;
}

/** A knower list in the campaign's scene names: each name the roster places is written as the roster writes it
 *  ("Mara" → "Mara Venn", "Sheriff Bram Hale" → "Bram Hale"); every other name is kept as written. Order kept,
 *  repeats removed. `changed` lists each rewrite. */
export function canonicalKnowerNames(names: readonly string[], roster: readonly string[], options: CanonicalOptions = {}): { names: string[]; changed: Array<[string, string]> } {
  const people = rosterPeople(roster);
  const out: string[] = [];
  const seen = new Set<string>();
  const changed: Array<[string, string]> = [];
  for (const raw of names) {
    const name = String(raw ?? "").trim();
    if (!name) continue;
    const person = people.length > 0 ? rosterPersonFor(name, people) : null;
    const written = person && !(options.keepMatching && knowerNameKey(name) === person.key) ? person.name : name;
    if (person && written !== name) changed.push([name, written]);
    const dedupe = person ? `p:${person.key}` : `n:${name.toLocaleLowerCase()}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push(written);
  }
  return { names: out, changed };
}

/** "(KNOWN ONLY TO …)" inline (also written "(Known only to …)" or "(known only to …)") and "**KNOWN ONLY TO …:**"
 *  opening a paragraph: the name list, up to the closing
 *  parenthesis, colon, semicolon, a sentence's full stop or the line end. A list that runs into prose ("KNOWN ONLY
 *  TO CORIN except where …") yields no name the roster places, so it is left as it is. */
const MARKER = /(?:KNOWN ONLY TO|(?<=\()(?:Known only to|known only to))\s+([^()\n:;*]+?)(?=\s*(?:[):;]|\*\*|\.(?:\s|$)|$))/gmu;
const LIST_SPLIT = /\s*,\s*(?:and\s+)?|\s+and\s+/iu;

/** The names inside each KNOWN ONLY TO marker of a text, mapped onto the roster like a knower list ("KNOWN ONLY TO
 *  Corin and Mara" → "KNOWN ONLY TO Corin Vale and Mara Venn"); a phrase the roster does not place ("the two guards
 *  Tamsin trusts") is kept. A marker that needs any rewrite is written in the roster's names throughout, so it never
 *  mixes "Mara Venn" with "TAMSIN". Text outside the markers is never touched. */
export function canonicalizeKnownOnlyMarkers(text: string, roster: readonly string[], options: CanonicalOptions = {}): { text: string; changed: Array<[string, string]> } {
  const people = rosterPeople(roster);
  if (people.length === 0 || !new RegExp(MARKER.source, "mu").test(text)) return { text, changed: [] };
  const changed: Array<[string, string]> = [];
  const out = text.replace(MARKER, (whole, list: string) => {
    const placed = list.split(LIST_SPLIT).map((p) => p.trim()).filter(Boolean).map((part) => ({ part, person: rosterPersonFor(part, people) }));
    const needs = placed.some(({ part, person }) => person && person.name !== part && !(options.keepMatching && knowerNameKey(part) === person.key));
    if (!needs) return whole;
    // Each name replaced where it stands, left to right, so the separators stay as written.
    let rewritten = "";
    let cursor = 0;
    for (const { part, person } of placed) {
      const at = list.indexOf(part, cursor);
      if (at < 0) continue;
      const name = person ? person.name : part;
      if (name !== part) changed.push([part, name]);
      rewritten += `${list.slice(cursor, at)}${name}`;
      cursor = at + part.length;
    }
    rewritten = `${rewritten}${list.slice(cursor)}`.replace(/\bAND\b/g, "and");
    return `${whole.slice(0, whole.length - list.length)}${rewritten}`;
  });
  return { text: out, changed };
}

/** Who each name is, from the scoring job's presence resolver (retrievalScoring.ts): `persons` maps a name key to a
 *  person ("pc" for the player character, "id:<name key>" for one character), for the present names and every name
 *  in the turn's knower lists; a name that resolved to nobody or to several people has no entry. `ownEntries` lists,
 *  per present (aware) name, the character entries that are that person's own (their core, Now entry and other
 *  aspect entries). */
export interface KnowerRouting {
  persons: Array<[string, string]>;
  ownEntries: Array<[string, string[]]>;
}

export interface KnowerIndex {
  person(name: string): string | undefined;
  owns(presentName: string, entryId: string): boolean;
}

export function knowerIndex(routing: KnowerRouting | null | undefined): KnowerIndex {
  const persons = new Map(routing?.persons ?? []);
  const own = new Map<string, Set<string>>();
  for (const [name, ids] of routing?.ownEntries ?? []) {
    const key = knowerNameKey(name);
    if (key) own.set(key, new Set([...(own.get(key) ?? []), ...ids]));
  }
  return {
    person: (name) => persons.get(knowerNameKey(name)),
    owns: (presentName, entryId) => own.get(knowerNameKey(presentName))?.has(entryId) ?? false,
  };
}

/** The knower name a present character answers to on a list, or null: the name as written, the same name key, or a
 *  name the routing resolves to the same person. */
export function matchingKnower(knownBy: readonly string[], presentName: string, index?: KnowerIndex): string | null {
  const present = presentName.trim();
  if (!present) return null;
  const lower = present.toLocaleLowerCase();
  const key = knowerNameKey(present);
  const person = index?.person(present);
  for (const k of knownBy) if (k.trim().toLocaleLowerCase() === lower) return k;
  if (key) for (const k of knownBy) if (knowerNameKey(k) === key) return k;
  if (person) for (const k of knownBy) if (index!.person(k) === person) return k;
  return null;
}

/** Whether a present character knows a restricted entry: they are on its list (`matchingKnower`), or the entry is
 *  one of their own character entries (a person knows their own core and Now entry). */
export function knowsEntry(entryId: string, knownBy: readonly string[], presentName: string, index?: KnowerIndex): boolean {
  if (index?.owns(presentName, entryId)) return true;
  return matchingKnower(knownBy, presentName, index) !== null;
}
