// Retrieval scoring — the CPU-bound part of per-turn context assembly, as one
// pure, serializable job: keyword activation (with recursion and the fresh
// bonus), the cold-keyword remap of compressed triggers, and the scene-present
// character match. It has no database, network or logger dependency so it can
// run on a worker thread (retrievalScoringPool.ts) or inline; either way the
// engine gets identical data back and does the DB-facing bookkeeping itself.
//
// Why: run synchronously on the API's single event loop, this work takes
// seconds per turn on a long campaign and far longer on the largest books, and
// every other request from the browser (session switch, coding panels, polls)
// queues behind it.
import type { LorebookEntry } from "@tracyhill-rp/contracts";
import { characterNameKey, withoutLeadingTitles } from "../chat/characterNames";
import { PresenceResolver, cleanPresentName, type PresenceResolution } from "./characterPresence";
import { knowerNameKey, type KnowerRouting } from "./knowers";
import { RegexBudget } from "./regexBudget";
import { ScanIndex } from "./scanIndex";
import { runKeywordActivation, matchesEntry, type FreshBuffers } from "./keywordActivator";

export interface ActivationStateRow { stickyRemaining: number; cooldownRemaining: number; lastActivatedTurn: number | null }
export interface ActivationDeltaRow { stickyRemaining?: number; cooldownRemaining?: number; lastActivatedTurn?: number | null }

/** One present character as the present-character cap ranks them (scenePresentCap.ts): a name from the present or
 *  present-unaware list that resolved to entries of its own. */
export interface PresentPerson {
  /** The name as the scene lists it, a note removed. */
  name: string;
  /** Every name the person answers to: the list names that resolved to the same entries and the names written on
   *  those entries. */
  names: string[];
  /** Their entries, without any an earlier name in the list already loaded. */
  entryIds: string[];
  /** Listed as present but unaware. */
  unaware: boolean;
  /** Character offset of the first mention in the user's turn; -1 when the turn does not name them. */
  firstInUserTurn: number;
  /** How often the last reply names them. */
  mentionsInReply: number;
}

/** Everything the scoring phase needs, as plain data (structured-clone safe). */
export interface RetrievalScoringJob {
  /** Enabled, non-sealed entries minus the session's disabled ids — full objects; recursion reads their content. */
  entries: LorebookEntry[];
  activationState: Array<[string, ActivationStateRow]>;
  /** The global-depth scan window (scanDepth×2 prior messages + the current turn). */
  scanBuffer: string;
  /** Windows for every distinct per-entry scanDepth in `entries` (the global depth included). */
  buffersByDepth: Array<[number, string]>;
  globalScanDepth: number;
  turnNumber: number;
  maxRecursion: number;
  playerCharacterKeys: string[];
  /** Pure semantic mode: constants/sticky/cooldown only, no keyword matching. */
  skipKeywordScan: boolean;
  fresh: FreshBuffers;
  /** Disabled source rows of compressed triggers, in repository order (cold-keyword remap). Empty when the keyword scan is off. */
  coldEntries: LorebookEntry[];
  coldToCompressed: Array<[string, string]>;
  /** Trimmed, non-empty scene-present character names. */
  presentNames: string[];
  /** Trimmed, non-empty present-unaware names, in the scene's list order, none of
   *  them also in presentNames. Their `characters`
   *  entries are matched per name so the engine can force their cores under its
   *  cap; they never take part in knownBy routing. Optional: a job without it
   *  matches none. */
  unawareNames?: string[];
  /** Also list the present people with their mentions in the two fresh buffers (`presentPeople`), for the
   *  present-character cap's ranking. Set only when the session's cap is above 0; a job without it lists none. */
  rankPresent?: boolean;
}

export interface RetrievalScoringResult {
  /** Keyword-pass activations in the engine's historical order: constants, sticky carry-forward, keyword hits by pass. */
  activated: Array<{ entryId: string; score: number; source: "constant" | "sticky" | "keyword" }>;
  activationDelta: Array<[string, ActivationDeltaRow]>;
  /** Compressed triggers fired by one of their cold source entries' keys — deduped, in cold-row order. */
  coldParentIds: string[];
  /** `characters` entries matching a scene-present name. */
  scenePresentEntryIds: string[];
  /** How each present and present-unaware name resolved (characterPresence.ts): tier, entries, candidates. The
   *  engine turns the unresolved and ambiguous ones into context notes. */
  presence?: PresenceResolution[];
  /** Per present-unaware name, in list order: the `characters` entries it matches
   *  that no present name already matched. The engine applies the cap. */
  unawareEntryIds: Array<[string, string[]]>;
  /** With `rankPresent`: every present and present-unaware name with entries of its own, in list order, with its
   *  mentions in the fresh buffers. Absent otherwise. */
  presentPeople?: PresentPerson[];
  /** Who the present names and the names in the entries' knower lists are, for knownBy routing (knowers.ts).
   *  Absent when no one is present. */
  knowerRouting?: KnowerRouting;
  /** Regex keys that could not be evaluated safely (pattern → reason). */
  regexProblems: Array<[string, string]>;
  timings: { keywordMs: number; coldMs: number; presentMs: number };
}

export function executeRetrievalScoring(job: RetrievalScoringJob): RetrievalScoringResult {
  const activationState = new Map(job.activationState);
  const buffersByDepth = new Map(job.buffersByDepth);
  const scanBufferForDepth = (depth: number): string => buffersByDepth.get(depth) ?? job.scanBuffer;
  const regexBudget = new RegexBudget();

  const t0 = performance.now();
  const keyword = runKeywordActivation(
    job.entries, activationState, job.scanBuffer, job.turnNumber, job.maxRecursion, job.playerCharacterKeys,
    job.skipKeywordScan, job.globalScanDepth, scanBufferForDepth, job.fresh, regexBudget,
  );
  const t1 = performance.now();
  const activated = [...keyword.activated.values()].map(hit => ({ entryId: hit.entry.id, score: hit.score, source: hit.source }));

  // Cold keyword remap: disabled source entries' keywords can trigger their parent
  // compressed trigger. Runs against the global window only (no recursion text),
  // exactly as the engine did inline.
  const coldParentIds: string[] = [];
  if (!job.skipKeywordScan && job.coldEntries.length > 0) {
    const coldToCompressed = new Map(job.coldToCompressed);
    const already = new Set(activated.map(a => a.entryId));
    const index = new ScanIndex(job.scanBuffer);
    for (const cold of job.coldEntries) {
      const parentId = coldToCompressed.get(cold.id);
      if (!parentId || already.has(parentId)) continue;
      if (matchesEntry(cold, index, regexBudget).matched) {
        coldParentIds.push(parentId);
        already.add(parentId);
      }
    }
  }
  const t2 = performance.now();

  // Scene-present character firmware: the entries that ARE the characters physically in the scene
  // must always be loaded, regardless of activation score. Resolved person by person (characterPresence.ts,
  // 2026-09-29): an entry that only mentions a present character, or carries their name as a key, is not
  // theirs and keeps competing on its own score.
  const presence: PresenceResolution[] = [];
  const resolver = job.presentNames.length > 0 || (job.unawareNames?.length ?? 0) > 0
    ? new PresenceResolver(job.entries, { playerNames: job.playerCharacterKeys })
    : null;
  const scenePresentEntryIds: string[] = [];
  let awareResolutions: PresenceResolution[] = [];
  if (resolver && job.presentNames.length > 0) {
    const resolved = resolver.resolveAll(job.presentNames, job.scanBuffer);
    scenePresentEntryIds.push(...resolved.entryIds);
    presence.push(...resolved.resolutions);
    awareResolutions = resolved.resolutions;
  }
  // Present-unaware characters (asleep, unconscious, overhearing) are in the
  // scene too, so their cores get the same guarantee. Resolved per name,
  // in list order, with the same resolver; only the names the caller passed are
  // read (never NOT PRESENT or the roster).
  const unawareEntryIds: Array<[string, string[]]> = [];
  const unawareResolutions: Array<{ resolution: PresenceResolution; ids: string[] }> = [];
  if (resolver && job.unawareNames?.length) {
    const alreadyPresent = new Set(scenePresentEntryIds);
    for (const name of job.unawareNames) {
      const resolution = resolver.resolve(name, job.scanBuffer);
      presence.push(resolution);
      const ids = resolution.entryIds.filter((id) => !alreadyPresent.has(id));
      unawareEntryIds.push([name, ids]);
      unawareResolutions.push({ resolution, ids });
    }
  }
  const presentPeople = job.rankPresent && resolver ? listPresentPeople(resolver, awareResolutions, unawareResolutions, job.fresh) : undefined;
  const knowerRouting = resolver && job.presentNames.length > 0 ? routeKnowers(resolver, awareResolutions, job.entries, job.playerCharacterKeys) : undefined;
  const t3 = performance.now();

  return {
    activated,
    activationDelta: [...keyword.activationDelta.entries()],
    coldParentIds,
    scenePresentEntryIds,
    unawareEntryIds,
    presence,
    ...(presentPeople ? { presentPeople } : {}),
    ...(knowerRouting ? { knowerRouting } : {}),
    regexProblems: [...regexBudget.problems.entries()],
    timings: { keywordMs: t1 - t0, coldMs: t2 - t1, presentMs: t3 - t2 },
  };
}

/** The present people for the present-character cap, in list order (aware names first, a group note's people after
 *  their item, then the present-unaware names), each with the entries no earlier name loaded. A name whose entries an
 *  earlier one already loaded is that person under another name, so it joins their `names`. Mentions are counted the
 *  way the rolling diff counts them (`appearedIn`), taking the person's best entry: the earliest first mention in the
 *  user's turn and the most mentions in the last reply. */
export function listPresentPeople(
  resolver: PresenceResolver,
  aware: readonly PresenceResolution[],
  unaware: ReadonlyArray<{ resolution: PresenceResolution; ids: string[] }>,
  fresh: FreshBuffers,
): PresentPerson[] {
  const people: PresentPerson[] = [];
  const holder = new Map<string, PresentPerson>();
  const add = (resolution: PresenceResolution, ids: readonly string[], isUnaware: boolean) => {
    if (ids.length === 0) return;
    const label = cleanPresentName(resolution.name) ?? resolution.name.trim();
    const names = [label, ...resolution.resolvedNames].filter((n) => n.trim().length > 0);
    const own = ids.filter((id) => !holder.has(id));
    if (own.length === 0) {
      const existing = holder.get(ids[0]!)!;
      for (const n of names) if (!existing.names.includes(n)) existing.names.push(n);
      return;
    }
    const person: PresentPerson = { name: label, names: [...new Set(names)], entryIds: own, unaware: isUnaware, firstInUserTurn: -1, mentionsInReply: 0 };
    for (const id of own) holder.set(id, person);
    people.push(person);
  };
  for (const r of aware) add(r, r.entryIds, false);
  for (const { resolution, ids } of unaware) add(resolution, ids, true);
  if (people.length === 0) return people;
  const firsts = resolver.firstMentions(fresh.userTurn);
  const counts = resolver.mentionCounts(fresh.lastAssistant);
  for (const person of people) {
    for (const id of person.entryIds) {
      const first = firsts.get(id);
      if (first !== undefined && (person.firstInUserTurn < 0 || first < person.firstInUserTurn)) person.firstInUserTurn = first;
      person.mentionsInReply = Math.max(person.mentionsInReply, counts.get(id) ?? 0);
    }
  }
  return people;
}

/** Resolutions that name one person: by their own name, part of it, or a key that names them. A guess (a shared
 *  surname, a typo) or several people is no one, so a knower list is never satisfied by it. */
const ONE_PERSON_TIERS = new Set<PresenceResolution["tier"]>(["own-name", "partial-name", "partial-name-disambiguated", "alias-key"]);

/** Who each present (aware) name and each name in the entries' knower lists is, by the same resolver the scene-present
 *  guarantee uses, and the character entries that are each present person's own. A one-word name that is the first
 *  name of the player character (a multi-word player-character key: "Corin" for "Corin Vale") and is no character's
 *  own name is the player character. Knower names resolve without the turn's text: who a list names does not depend
 *  on what this turn mentions. */
export function routeKnowers(
  resolver: PresenceResolver,
  aware: readonly PresenceResolution[],
  entries: ReadonlyArray<Pick<LorebookEntry, "knownBy">>,
  playerNames: readonly string[],
): KnowerRouting {
  const nameWords = new Set<string>();
  for (const identity of resolver.identities) if (!identity.possessive) for (const words of identity.tokenSets) for (const w of words) nameWords.add(w);
  const nameWordOfSomeone = (word: string) => nameWords.has(word);
  const pcFirstNames = new Set(playerNames
    .map((n) => characterNameKey(withoutLeadingTitles(String(n ?? "").trim())).split(" "))
    .filter((words) => words.length >= 2)
    .map((words) => words[0]!));
  const personOf = (resolution: PresenceResolution, name: string): string | null => {
    if (resolution.tier === "player-character") return "pc";
    if (ONE_PERSON_TIERS.has(resolution.tier) && resolution.resolvedNames.length === 1) return `id:${characterNameKey(resolution.resolvedNames[0]!)}`;
    const words = characterNameKey(withoutLeadingTitles(name.trim())).split(" ").filter(Boolean);
    if (words.length === 1 && pcFirstNames.has(words[0]!) && !nameWordOfSomeone(words[0]!)) return "pc";
    return null;
  };
  const persons = new Map<string, string>();
  const ownEntries: Array<[string, string[]]> = [];
  for (const resolution of aware) {
    const person = personOf(resolution, resolution.name);
    const key = knowerNameKey(resolution.name);
    if (!person || !key) continue;
    persons.set(key, person);
    if (resolution.tier !== "player-character" && resolution.entryIds.length > 0) ownEntries.push([resolution.name, resolution.entryIds]);
  }
  const knowerNames = new Set<string>();
  for (const entry of entries) for (const name of entry.knownBy ?? []) if (typeof name === "string" && name.trim()) knowerNames.add(name.trim());
  for (const name of knowerNames) {
    const key = knowerNameKey(name);
    if (!key || persons.has(key)) continue;
    const person = personOf(resolver.resolve(name), name);
    if (person) persons.set(key, person);
  }
  return { persons: [...persons.entries()], ownEntries };
}
