import { isNowEntry, type CharacterForm } from "../../../api/src/domain/context/characterNow";
import { PresenceResolver } from "../../../api/src/domain/context/characterPresence";
import { parseStoredKeys } from "../../../api/src/domain/context/lorebookKeys";
import { ScanIndex } from "../../../api/src/domain/context/scanIndex";
import { characterPersonKey } from "./characterNowWrites";

// ── Which entries the rolling diff shows in full ───────────────────────────────
// The main call shows at most APPEARED_MAIN_CAP characters in full, each with all of their entries (twelve characters
// of up to 12,000 characters each is already a large prompt beside an 80,000-character window). A busy window names
// far more people than that, and the diff cannot keep current an entry it never sees in full, so the characters past
// the cap go to overflow calls of their own, a few at a time; any left after the budget are named in the run's
// details. A character's entries always go to the same call: the core and its Now entry are kept against each other.

/** Characters the main call shows in full. */
export const APPEARED_MAIN_CAP = 12;
/** Characters each overflow call shows in full. */
export const APPEARED_OVERFLOW_BATCH_SIZE = 8;
/** Overflow calls a pass may make, and a run across its passes (a long catch-up run has several passes). */
export const APPEARED_OVERFLOW_BATCHES_PER_PASS = 2;
export const APPEARED_OVERFLOW_BATCHES_PER_RUN = 4;

type CharacterCandidate = { id: string; name: string; tag: string | null; keys: string; isConstant: number; updatedAt: string };

export interface RankedCharacterEntry { id: string; present: boolean; mentions: number }

function stalestFirst(a: { updatedAt: string }, b: { updatedAt: string }): number {
  return a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0;
}

/**
 * Every non-constant character entry these turns touched, in the order the rolling diff fills its full-content
 * slots: the scene-present first, then those only named in the window. Within each group the most mentioned
 * come first (`PresenceResolver.mentionCounts`, which counts a person by their own names only), then the stalest,
 * so the people a scene is about outrank someone it names in passing. Constants take part in resolution, so a
 * key naming a constant character stays a relationship key, and stay out of the result.
 */
export function rankAppearedCharacterEntries(input: {
  entries: ReadonlyArray<CharacterCandidate>;
  windowText: string;
  presentNames: readonly string[];
  /** The session's player-character names: never another entry's alias. */
  playerNames?: readonly string[];
}): RankedCharacterEntry[] {
  const characters = input.entries.filter((e) => e.tag === "characters");
  const resolver = new PresenceResolver(
    characters.map((e) => ({ id: e.id, name: e.name, tag: e.tag, keys: parseStoredKeys(e.keys) })),
    { playerNames: input.playerNames },
  );
  const eligible = new Map(characters.filter((e) => e.isConstant !== 1).map((e) => [e.id, e]));
  const presentIds = new Set(resolver.resolveAll([...input.presentNames], input.windowText).entryIds.filter((id) => eligible.has(id)));
  const counts = resolver.mentionCounts(input.windowText);
  const rank = (ids: Iterable<string>, present: boolean) => [...ids]
    .map((id) => ({ entry: eligible.get(id)!, ranked: { id, present, mentions: counts.get(id) ?? 0 } }))
    .sort((a, b) => b.ranked.mentions - a.ranked.mentions || stalestFirst(a.entry, b.entry))
    .map((x) => x.ranked);
  const named = [...counts.keys()].filter((id) => eligible.has(id) && !presentIds.has(id));
  return [...rank(presentIds, true), ...rank(named, false)];
}

/** One character these turns touched, as the rolling diff shows them. */
export interface AppearedPerson {
  /** Every non-constant characters entry filed under the character's name (`characterPersonKey`), whichever of them
   *  the turns named: the ones ranked first in rank order, then the others, the Now entry last. */
  entryIds: string[];
  present: boolean;
  /** The most mentions any of their entries got. */
  mentions: number;
}

/**
 * The characters these turns touched, each with all of their entries, in the order of `rankAppearedCharacterEntries`
 * (a character ranks where their best-ranked entry does). A core and its Now entry share a name, so they are one
 * character here, shown, required and planned together.
 */
export function rankAppearedPeople(input: {
  entries: ReadonlyArray<CharacterCandidate>;
  windowText: string;
  presentNames: readonly string[];
  playerNames?: readonly string[];
}): AppearedPerson[] {
  const eligible = input.entries.filter((e) => e.tag === "characters" && e.isConstant !== 1);
  const byId = new Map(eligible.map((e) => [e.id, e]));
  const filed = new Map<string, CharacterCandidate[]>();
  for (const e of eligible) {
    const key = characterPersonKey(e.name);
    filed.set(key, [...(filed.get(key) ?? []), e]);
  }
  const people = new Map<string, AppearedPerson & { ranked: string[] }>();
  for (const r of rankAppearedCharacterEntries(input)) {
    const key = characterPersonKey(byId.get(r.id)!.name);
    const person = people.get(key);
    if (!person) people.set(key, { entryIds: [], present: r.present, mentions: r.mentions, ranked: [r.id] });
    else {
      person.present ||= r.present;
      person.mentions = Math.max(person.mentions, r.mentions);
      person.ranked.push(r.id);
    }
  }
  return [...people].map(([key, { ranked, ...person }]) => {
    const all = [...ranked, ...(filed.get(key) ?? []).map((e) => e.id).filter((id) => !ranked.includes(id))];
    const isNow = (id: string) => isNowEntry(byId.get(id)!);
    return { ...person, entryIds: [...all.filter((id) => !isNow(id)), ...all.filter(isNow)] };
  });
}

/** How an appeared entry is marked for the writer: a character's core and Now entry, a character still kept in one
 *  entry (the single form), or a core whose character has no Now entry yet. */
export type AppearedMark = "[core]" | "[Now]" | "[single]" | "[core, no Now entry yet]";

export function appearedMark(entry: { name: string; tag: string | null }, form: CharacterForm): AppearedMark {
  if (form === "single") return "[single]";
  if (form === "new") return "[core, no Now entry yet]";
  return isNowEntry(entry) ? "[Now]" : "[core]";
}

export interface AppearedCoveragePlan<T = string> {
  /** Shown in the main call, under the coverage contract. */
  main: T[];
  /** One list per overflow call. */
  overflow: T[][];
  /** Past this pass's overflow budget: not shown in full this run. */
  deferred: T[];
}

/** Splits the ranked characters (or ids) into the main call's slots, the overflow calls this pass may still make, and
 *  the rest. The caps count characters, so a character's entries are never split across calls. */
export function planAppearedCoverage<T>(
  ranked: readonly T[],
  overflowCallsLeft: number,
  limits: { mainCap?: number; batchSize?: number; perPass?: number } = {},
): AppearedCoveragePlan<T> {
  const mainCap = limits.mainCap ?? APPEARED_MAIN_CAP;
  const batchSize = limits.batchSize ?? APPEARED_OVERFLOW_BATCH_SIZE;
  const calls = Math.max(0, Math.min(limits.perPass ?? APPEARED_OVERFLOW_BATCHES_PER_PASS, overflowCallsLeft));
  const rest = ranked.slice(mainCap);
  const overflow: T[][] = [];
  for (let i = 0; i < calls && i * batchSize < rest.length; i++) overflow.push(rest.slice(i * batchSize, (i + 1) * batchSize));
  const shown = overflow.reduce((n, batch) => n + batch.length, 0);
  return { main: ranked.slice(0, mainCap), overflow, deferred: rest.slice(shown) };
}

/** Where a scoped call's character upkeep goes: the present tense to the Now entry (or a [single] entry), never to a
 *  core, and a Now entry for a character who has none yet. */
const PRESENT_TENSE_RULE = `Present tense goes to the Now entry, or to a [single] entry's dated CURRENT STATE section, never to a core, and a core normally gets CHARACTER_UNCHANGED. A character marked [core, no Now entry yet] whose present tense these turns give also gets a CREATE of their Now entry.`;
const ONE_OP_PER_ENTRY = `For EACH entry below emit exactly one operation: an UPDATE (a careful revision of the full content shown that preserves everything still true and folds in the recent turns' developments) or {"op":"CHARACTER_UNCHANGED","entry_id":"..."}.`;

/** The user message of one overflow call: the batch's entries in full (as `renderAppearedEntries` renders them) and
 *  the same window the main call read. */
export function renderOverflowPrompt(fullEntries: string, recentTurns: string, mainCap = APPEARED_MAIN_CAP): string {
  return `These characters also appeared in these turns. The main pass had room for ${mainCap} characters in full, so these come to you here, marked as in the main pass. ${ONE_OP_PER_ENTRY} ${PRESENT_TENSE_RULE} Output ONLY a JSON array.\n\n<appeared_character_entries_full>\n${fullEntries}\n</appeared_character_entries_full>\n\n<recent_turns>\n${recentTurns}\n</recent_turns>`;
}

/** The coverage retry's user message: the appeared entries the main call left unaccounted for, in full, and the same
 *  window. */
export function renderCoverageFollowUpPrompt(fullEntries: string, recentTurns: string): string {
  return `Your previous pass did not account for these appeared character entries. ${ONE_OP_PER_ENTRY} ${PRESENT_TENSE_RULE} Output ONLY a JSON array.\n\n<appeared_character_entries_full>\n${fullEntries}\n</appeared_character_entries_full>\n\n<recent_turns>\n${recentTurns}\n</recent_turns>`;
}

// ── Ships, places and factions ─────────────────────────────────────────────────
// Outside this section a location or faction entry reaches the rolling diff only as a 120-character snippet, and
// the diff cannot safely revise what it cannot see; no other writer maintains these entries. So the few these
// turns touched most are shown in full, and a change to a ship's whereabouts or a fleet's state can be written in.

/** Tags whose entries the rolling diff shows in full when its window touches them. */
export const TOUCHED_WORLD_TAGS: ReadonlySet<string> = new Set(["locations", "factions"]);
/** Location and faction entries a pass shows in full, and their combined length. A fleet-wide change touches every
 *  ship of the fleet in one scene, and these entries are not capped in size the way character and event entries
 *  are. */
export const TOUCHED_WORLD_MAX = 6;
export const TOUCHED_WORLD_MAX_CHARS = 30_000;

type WorldCandidate = { id: string; name: string; tag: string | null; keys: string; isConstant: number; updatedAt: string; content: string };

export interface TouchedWorldEntry { id: string; sceneTurns: number; mentions: number }

const NAME_BREAK = /\s*(?::|,|\(|\s[—–-]\s)\s*/u;

/** An entry name's head: the part before a colon, comma, parenthesis or spaced dash ("Marigold" in "Marigold: The
 *  Captain's Brig", "Tanner's Wharf" in "Tanner's Wharf, Port Vell"), or null when the name has none.
 *  `annotated` when the break is a parenthesis: "Saltmarsh (Village)" is Saltmarsh itself, never a part of it. */
function nameHead(name: string): { head: string; annotated: boolean } | null {
  const trimmed = name.trim();
  const brk = NAME_BREAK.exec(trimmed);
  if (!brk || brk.index === 0) return null;
  const head = trimmed.slice(0, brk.index).trim();
  return head ? { head, annotated: brk[0].trim() === "(" } : null;
}

/** Entries sharing a head beyond this many are facets of one topic ("Lantern House — The Cellar", "… — The
 *  Garden"): the head names the topic, so a mention of it touches none of them on its own. */
const SHARED_HEAD_MAX = 2;
/** A head that this many other location or faction entries carry as a key is the place they sit in ("Port Vell" in
 *  "Port Vell: Lantern Steps"), not the entry itself. Parent places named this way are typically keyed by four or
 *  more other entries; ships and places named by their own head, by at most two. */
const PARENT_PLACE_KEYED_BY = 3;

const MONTH = "(?:january|february|march|april|may|june|july|august|september|october|november|december)";
/** A key that is a date ("10 October", "October 10th") names a day, not the place. */
const DATE_KEY = new RegExp(`^(?:\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?)(?:,?\\s+\\d{2,4})?$`, "iu");

/** A name and its form without a leading article ("The Half Anchor" and "Half Anchor"). */
function withArticleDropped(name: string): string[] {
  const dropped = name.replace(/^the\s+/iu, "");
  return dropped !== name && dropped.length >= 3 ? [name, dropped] : [name];
}

/**
 * The names under which a text mentions each location or faction entry: its full name; its head, unless the head
 * is another entry's full name ("Harbor Keep" in "Harbor Keep: Customs Office" belongs to the
 * Keep's own entry), heads a family of facet entries (SHARED_HEAD_MAX) or is a parent place (PARENT_PLACE_KEYED_BY;
 * a parenthesised head is always the entry's own name); and its keys that read as proper names (an uppercase
 * letter), that no other location or faction entry carries, and that are not in `excluded` (people's names). Keys
 * such as "Port Vell" or a person's name sit on many places and say nothing about which one a scene touched, and
 * lowercase descriptive keys ("tavern", "prize cutter") would touch the entry whenever the word comes up. A head two
 * entries share ("Marigold" for the ship and its chart room) names both.
 */
export function worldEntryNames(
  world: ReadonlyArray<{ id: string; name: string; keys: string }>,
  excluded: ReadonlySet<string>,
): Map<string, string[]> {
  const fullOwners = new Map<string, Set<string>>();
  const headOwners = new Map<string, Set<string>>();
  const keyOwners = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, name: string, id: string) => {
    const key = name.toLowerCase();
    const set = map.get(key);
    if (set) set.add(id); else map.set(key, new Set([id]));
  };
  const parsed = world.map((e) => {
    const full = withArticleDropped(e.name.trim()).filter((n) => n.length >= 3);
    const head = nameHead(e.name);
    const heads = head ? withArticleDropped(head.head).filter((n) => n.length >= 3) : [];
    const annotated = head?.annotated ?? false;
    const keys = parseStoredKeys(e.keys).map((k) => k.trim()).filter((k) => k.length >= 3);
    full.forEach((n) => add(fullOwners, n, e.id));
    heads.forEach((n) => add(headOwners, n, e.id));
    keys.forEach((k) => add(keyOwners, k, e.id));
    return { id: e.id, full, heads, annotated, keys };
  });
  const out = new Map<string, string[]>();
  for (const e of parsed) {
    const names = new Set(e.full);
    const acceptedHeads = new Set<string>();
    for (const head of e.heads) {
      const lower = head.toLowerCase();
      const owners = fullOwners.get(lower);
      if (owners) { if (owners.size === 1 && owners.has(e.id)) names.add(head); continue; }
      const sharers = headOwners.get(lower)!;
      if (sharers.size > SHARED_HEAD_MAX) continue;
      const keyedBy = [...(keyOwners.get(lower) ?? [])].filter((id) => !sharers.has(id)).length;
      if (!e.annotated && keyedBy >= PARENT_PLACE_KEYED_BY) continue;
      names.add(head);
      acceptedHeads.add(lower);
    }
    for (const key of e.keys) {
      const lower = key.toLowerCase();
      if (!/\p{Lu}/u.test(key) || excluded.has(lower) || DATE_KEY.test(key)) continue;
      const fullOwner = fullOwners.get(lower);
      const headOwner = headOwners.get(lower);
      if (fullOwner) { if (fullOwner.size === 1 && fullOwner.has(e.id)) names.add(key); continue; }
      // A key that repeats a head follows the head's verdict: "Port Vell" on "Port Vell: Lantern Steps" stays the city's.
      if (headOwner) { if (acceptedHeads.has(lower)) names.add(key); continue; }
      if (keyOwners.get(lower)!.size === 1) names.add(key);
    }
    out.set(e.id, [...names]);
  }
  return out;
}

/** Whole-word mentions of any of `names` in an index, overlapping stretches counted once. */
function countMentions(index: ScanIndex, names: readonly string[]): number {
  const spans: Array<{ start: number; end: number }> = [];
  for (const name of names) {
    const key = name.toLowerCase();
    for (const start of index.wholeWordStarts(key, false)) spans.push({ start, end: start + key.length });
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let hits = 0, reach = -1;
  for (const span of spans) {
    if (span.start >= reach) hits++;
    reach = Math.max(reach, span.end);
  }
  return hits;
}

/**
 * The location and faction entries these turns touched, most touched first: by mentions in the window plus the
 * turns whose scene is set there (an entry's own names in the scene's location), then the stalest. Taken in that
 * order up to `cap` entries and `maxChars` of content, skipping one that would overflow the budget; constants are
 * left out.
 */
export function selectTouchedWorldEntries(input: {
  entries: ReadonlyArray<WorldCandidate>;
  windowText: string;
  /** Each scene location in the window with the number of turns set there. */
  sceneLocations: ReadonlyArray<{ location: string; turns: number }>;
  playerNames?: readonly string[];
  cap?: number;
  maxChars?: number;
}): TouchedWorldEntry[] {
  const cap = input.cap ?? TOUCHED_WORLD_MAX;
  const maxChars = input.maxChars ?? TOUCHED_WORLD_MAX_CHARS;
  const world = input.entries.filter((e) => e.tag !== null && TOUCHED_WORLD_TAGS.has(e.tag));
  if (world.length === 0 || cap <= 0) return [];
  // People's names: a place keyed on someone ("Mara", "Doran") is not touched when that person is named. Character
  // keys stay usable, because characters carry the ships and places they belong to as keys ("Far Chance").
  const excluded = new Set<string>();
  for (const name of input.playerNames ?? []) if (name.trim()) excluded.add(name.trim().toLowerCase());
  for (const e of input.entries) {
    if (e.tag !== "characters") continue;
    const person = (nameHead(e.name)?.head ?? e.name).trim();
    excluded.add(e.name.trim().toLowerCase());
    excluded.add(person.toLowerCase());
    for (const token of person.split(/\s+/u)) if (token.length >= 3 && /^\p{Lu}/u.test(token)) excluded.add(token.toLowerCase());
  }
  const names = worldEntryNames(world, excluded);
  const windowIndex = new ScanIndex(input.windowText);
  const sceneIndexes = input.sceneLocations.map((s) => ({ index: new ScanIndex(s.location), turns: s.turns }));
  const touched = world
    .filter((e) => e.isConstant !== 1)
    .map((e) => {
      const own = names.get(e.id) ?? [];
      const sceneTurns = sceneIndexes.reduce((n, s) => n + (countMentions(s.index, own) > 0 ? s.turns : 0), 0);
      return { entry: e, touched: { id: e.id, sceneTurns, mentions: countMentions(windowIndex, own) } };
    })
    .filter((x) => x.touched.sceneTurns > 0 || x.touched.mentions > 0)
    .sort((a, b) => (b.touched.mentions + b.touched.sceneTurns) - (a.touched.mentions + a.touched.sceneTurns) || stalestFirst(a.entry, b.entry));
  const out: TouchedWorldEntry[] = [];
  let chars = 0;
  for (const x of touched) {
    if (out.length >= cap) break;
    if (chars + x.entry.content.length > maxChars) continue;
    chars += x.entry.content.length;
    out.push(x.touched);
  }
  return out;
}

/** The prompt section for the touched location and faction entries (`fullEntries` as `renderFullEntries`
 *  renders them), or "" when there are none. */
export function renderTouchedWorldSection(fullEntries: string): string {
  return fullEntries ? `\n\n<touched_world_entries_full>\n${fullEntries}\n</touched_world_entries_full>` : "";
}

/** The system prompt's paragraph on the touched location and faction entries. */
export const TOUCHED_WORLD_RULE = `SHIPS, PLACES AND FACTIONS THESE TURNS TOUCHED:
The <touched_world_entries_full> section (when present) shows, with full current content, the location and faction entries these turns took place in or named most: the ship or place a scene is set in, and the groups it involves. They are outside the coverage contract, and they need the same upkeep. When these turns changed where a ship is or what it is doing, who is aboard or in command, its condition, or a group's members, standing or plans, UPDATE the entry against the full text shown: keep everything still true, and fold the change into a section headed exactly **CURRENT STATE — <in-world date>:** (add one if the entry has none, and re-date its heading), so the entry says what is true now instead of collecting a dated note for every change. Leave an entry out of your output when these turns changed nothing about it.`;
