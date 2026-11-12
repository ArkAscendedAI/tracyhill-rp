import { pipelineInputsForRun } from "./settledSourceGuard";
import { getConfiguredDefaultModelId, openaiFastModeFor, workerEffortFor, workerThinkingModeFor } from "@tracyhill-rp/model-catalog";
import { confirmOffscreenEntry } from "../../../api/src/domain/world/offscreen";
import { createDatabaseClient, migrateDatabase, type DatabaseClient } from "@tracyhill-rp/db";
import { createLogger } from "@tracyhill-rp/logging";
import type { ChatRuntime } from "@tracyhill-rp/provider-runtime";
import { parseFirstJson } from "@tracyhill-rp/provider-runtime";

import { LorebookRepository } from "../../../api/src/domain/context/lorebookRepository";
import { LorebookRevisionRepository } from "../../../api/src/domain/context/lorebookRevisionRepository";
import { PipelineRunRepository } from "../../../api/src/domain/pipeline/pipelineRunRepository";
import { MessageRepository } from "../../../api/src/domain/chat/messageRepository";
import { SessionRepository } from "../../../api/src/domain/workspace/sessionRepository";
import { CampaignRepository } from "../../../api/src/domain/campaigns/campaignRepository";
import { CustomEndpointRepository } from "../../../api/src/domain/providerKeys/customEndpointRepository";
import { ProviderKeyRepository } from "../../../api/src/domain/providerKeys/providerKeyRepository";
import { createChatRuntimeForUser } from "../../../api/src/domain/providerKeys/providerKeyRuntime";
import { ProviderConnectionRepository } from "../../../api/src/domain/subscriptions/providerConnectionRepository";
import { recordSystemEvent } from "../../../api/src/domain/system/systemEvents";
import { withRetry, withDeadline, withTimeout, WORKER_LLM_DEADLINE_MS } from "../pipeline/retryHelper";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import { resolveWorkerModel } from "./workerModel";
import type { ProviderRuntimeDefaults } from "../../../api/src/domain/providerKeys/providerKeyService";
import { LorebookEmbeddingRepository } from "../../../api/src/domain/context/lorebookEmbeddingRepository";
import { EmbeddingService, buildEmbeddingProviders } from "../../../api/src/domain/context/embeddingService";
import { resolveCampaignEmbedModel } from "../../../api/src/domain/context/embedModelResolver";
import { createId } from "../../../api/src/lib/ids";
import { characterNameKey } from "../../../api/src/domain/chat/characterNames";
import { estimateTokens } from "../../../api/src/domain/context/lorebookTokenEstimator";
import { stripOocBlocks } from "../../../api/src/domain/context/stripOoc";
import { EPISTEMIC_STATUS_RULE } from "./epistemicStatus";
import { KNOWER_RULE } from "./knowerRule";
import { canonSourceVersion } from "./canonSourceVersion";
import { workerTurnNumber } from "./turnOrdinal";
import { countHeldByReason, describeHeldOps, type HeldOp, type HeldOpReason } from "./heldOps";
import { sanitizeCreateTag } from "../../../api/src/domain/context/lorebookTags";
import { mergeKeyLists, normalizeKeyList, parseStoredKeys, type MergedKeys } from "../../../api/src/domain/context/lorebookKeys";
import { SceneWideKeyNotes, SceneWideKeys, isRecordTag, matchOptionsOf, playerNamesOf } from "../../../api/src/domain/context/sceneWideKeys";
import { KeyCapNotes } from "./keyCapNotes";
import { normalizeKnownBy } from "../../../api/src/domain/context/lorebookKnownBy";
import { canonicalKnowerNames, knowerNameKey } from "../../../api/src/domain/context/knowers";
import { workerDisableRefusal } from "./workerDisable";
import { NEVER_DELIVERED_IDLE_MS, deliveryEvidence, idleMs, otherSessionsLabel, type DeliveryEvidence } from "./deliveryEvidence";
import { canonRead, firstCoverageFromOpening, latestCoverageMarker, planPasses, readCoverageMarker, selectSpan, type PassCaps } from "./transcriptSpan";
import { SCENE_TIME_RULE, sceneLine, sceneTimeOf, withSceneCalendar } from "./sceneCalendar";
import {
  APPEARED_MAIN_CAP, APPEARED_OVERFLOW_BATCHES_PER_RUN, TOUCHED_WORLD_RULE, appearedMark, planAppearedCoverage, rankAppearedPeople,
  renderCoverageFollowUpPrompt, renderOverflowPrompt, renderTouchedWorldSection, selectTouchedWorldEntries, type AppearedPerson,
} from "./rollingDiffSelection";
import {
  addCharacterNowTallies, characterFormsByPerson, characterNowChanged, characterOpCaps, characterPersonKey, emptyCharacterNowTallies,
  isHistoricalHeading, isNowEntryName, normalizeCharacterNowOps, nowEntryKeys, type CharacterNowListProposal, type CharacterNowNote, type CharacterOpCap,
  type CharacterRole,
} from "./characterNowWrites";
import { CHARACTER_SINGLE_MAX_CHARS, characterBaseName, characterEntryCap, isNowEntry, recordsOwner } from "../../../api/src/domain/context/characterNow";
import { completeRun } from "./runCompletion";
import { CARRY_SYSTEM, carryCurrentState, emptyCarryTallies } from "./currentStateCarry";
import { KNOWER_CHECK_SYSTEM, checkKnowers, emptyKnowerCheckTallies } from "./knowerCheck";
import { checkCoreRelationships, emptyCoreRelationshipTallies, type CoreRelationshipOutcome } from "./coreRelationship";
import { knowerNameBook } from "../../../api/src/domain/context/knowerMarkers";
import type { CampaignActivationEvidence } from "../../../api/src/domain/context/lorebookRepository";

// Synonym expansion bounds an entry's key list at this many keys. It caps
// GROWTH only — an entry that already carries more (curation, the bulk
// append-keys feature) never loses keys to it.
const SYNONYM_KEY_CAP = 20;
// Synonym keys are short phrases (the old `< 60` filter): a model's sentence
// never becomes a key. The live list itself is only held to the contract.
const SYNONYM_KEY_MAX_CHARS = 59;

const ROLLING_DIFF_SYSTEM = `You are maintaining the canonical lorebook for an ongoing roleplay campaign. The lorebook records every character, location, faction, event, and persistent fact. You will read the most recent turns and emit a list of CRUD operations on the lorebook so it stays current.

Each message is annotated with scene_state showing who was physically present. Use this to set known_by on entries that record private knowledge.
${EPISTEMIC_STATUS_RULE}
${KNOWER_RULE}

IMPORTANT — Duplicate Prevention:
Before issuing a CREATE, carefully check the <existing_entries> list. If an entry already covers the same topic, character detail, location, or event — UPDATE that entry instead of creating a new one. Duplicates waste context budget and degrade retrieval quality. Look for:
- Entries with the same or similar names
- Entries whose content already covers what you would write
- Entries that could be expanded to include the new information

Tag taxonomy (choose carefully — tag determines lifecycle):
- "characters" — persistent world-building: a person, named NPC, or player character. Never archived.
- "locations" — persistent world-building: places, buildings, regions. Never archived.
- "factions" — persistent world-building: groups, organizations, governments. Never archived.
- "capabilities" — STABLE ABILITIES, divine powers, magical skills, technical competencies that a character can repeatedly use (e.g. "Aldric can conjure food from nothing", "Bram can cast Somnium Lenis"). Never archived.
- "traits" — STABLE PERSONALITY/BEHAVIOR PATTERNS that recur across scenes (e.g. "Aldric is pathologically possessive", "Nessa uses command voice when nervous"). Never archived.
- "relationships" — STABLE DYNAMICS between characters (e.g. "Mara and Nessa's emerging friendship", "Aldric-Bram mentor pattern"). Never archived.
- "rules" — meta-rules, relationship governance, protocols (e.g. "honesty at all costs", "no surprise public reveals"). Never archived.
- "lore" — world facts, history, mythology, terminology that exists in-universe. Never archived.
- "events" — a SPECIFIC MOMENT in time: a scene, conversation, decision, or one-time occurrence. CAN be archived once stale.
- "threads" — RESERVED for the automated thread tracker (pending quests/operations/plot threads). NEVER create, modify, or disable "threads" entries — they are owned by a separate worker.

CRITICAL: a capability or trait is what a character IS or CAN DO across all scenes. An event is what HAPPENED in one scene. The same fact can appear in BOTH: an event entry captures "Aldric conjured Cuban food on Sept 16"; a capability entry captures "Aldric can conjure food from nothing (divine ability)". The capability is queryable for any future scene; the event is a specific moment.

CHARACTER ENTRIES — A CORE AND A NOW ENTRY. This is a standing obligation, not an optional extra.
A character is kept in two "characters" entries that load together whenever the character is on stage:
- The core ("<Name>") holds what rarely changes: identity, appearance, voice and speech, personality, background, skills, and the lasting shape of each relationship ("her oldest friend", "sworn to the Crown"). Rewrite it only when one of these durably changes (a scar, a promotion, a revealed past); otherwise declare CHARACTER_UNCHANGED for it. Never write a CURRENT STATE section into a core.
- The Now entry ("<Name> — Now") holds the present tense, in one section headed exactly:
**CURRENT STATE — <in-world date>:**
  - physical condition: each injury, what caused it, whether it was treated, what is visibly wrong
  - bindings, oaths, allegiances, ranks, and who they answer to
  - what they carry when it is operationally distinctive (clothing is tracked separately)
  - where they are and what they are in the middle of doing
  - how things stand right now with the others ("not speaking to him since the duel")
  - what they know, and do not know, that the next scene depends on
  Their wants and plans belong to their drive sheet, not here. Fold this run's developments into it by UPDATE and re-date the heading.
A relationship's lasting shape goes in the core and how it stands today in the Now entry; what a character knows always goes in the Now entry.
A character new to the lorebook gets both: CREATE the core and CREATE "<Name> — Now" (tag "characters", keys = the core's name keys, never the word "Now"). The player character never gets a Now entry.
A character shown as one entry marked [single] was written before the split: its CURRENT STATE section stays in that entry, and you maintain it there by the same rules.

Rules for the present tense:
1. State causes, never just symptoms. "She limps" invites the next writer to invent a reason; "she limps from X, which Y deliberately left unhealed" does not. An unexplained condition WILL be given a wrong explanation.
2. NEGATE what is likely to be mis-assumed. If a character is repeatedly written as having an injury or history they do not have, say so in as many words: "She was never shot — she is the one who fired." An absent fact cannot contradict a wrong guess.
3. When a detail stops being true, move it under a HISTORICAL heading in the same entry (e.g. "HISTORICAL, June 3 — superseded by CURRENT STATE") rather than deleting it or leaving it to read as present tense. Only the details the new CURRENT STATE no longer says go under HISTORICAL; never copy one it still carries, so each detail lives in one place. The server checks that every detail of the previous CURRENT STATE is still somewhere in your output and asks about any that is not.
4. Prefer a character's entries over a new event entry for a durable, currently-true fact, but they are not an archive: dated scene-by-scene narrative belongs in events entries.
5. SIZE GOVERNOR — a character's entries load in every scene the character is in, so their size is paid on every turn. Caps: a core and its Now entry together 12,000 characters, the core alone 6,000; a [single] entry 12,000. An UPDATE that would pass its cap must MOVE the oldest settled HISTORICAL sections VERBATIM into a companion events entry named "<Name> — <arc> Records (<dates>)" (a CREATE in the same output; keys = arc-specific terms only: distinctive names, objects, places and events from the moved text, NEVER the character's own name or the core's keys, because a record keyed on the character loads in every scene the character does and the move saves nothing), and leave a one-line pointer to the records entries. Relocation is not deletion: never discard, summarize away, or paraphrase the moved text. ENFORCED IN CODE: an UPDATE or CREATE over its cap is sent back to be re-authored under it; an events CREATE or UPDATE over 9,000 characters likewise (split it into two records). Prefer relocating history over compressing it.
6. ${SCENE_TIME_RULE}

COVERAGE CONTRACT — enforced by the server, not optional:
The <appeared_character_entries_full> section (when present) lists, with FULL current content, the character entries of everyone detected in these turns, each character's entries together and each entry marked [core], [Now], [single] (a character kept in one entry) or [core, no Now entry yet]. For EVERY entry in that section your output MUST contain exactly one of:
- an UPDATE for that entry_id — a careful revision of the full text shown: preserve everything still true and fold in this run's developments; or
- {"op": "CHARACTER_UNCHANGED", "entry_id": "..."} — an explicit declaration that these turns changed nothing worth recording in that entry.
This run's developments go to the Now entry by UPDATE (for a [single] entry, to its dated CURRENT STATE section), and a core normally gets CHARACTER_UNCHANGED. When these turns give a character marked [core, no Now entry yet] present tense to record, also CREATE their "<Name> — Now" entry.
Silently omitting an appeared entry is rejected and you will be asked again. Never declare CHARACTER_UNCHANGED for the Now or [single] entry of a character whose condition, location, bindings, standing, or ongoing activity visibly changed in these turns.
Entries NOT shown in full appear only as 120-character summaries. An UPDATE to one of those is a proposal only: the server will ask you to re-author it against the full source before it can replace anything. Never infer that a summary proves the unseen tail is superseded.

${TOUCHED_WORLD_RULE}

Operations:
- CREATE: a new entry (only when no existing entry covers this topic). Provide name, tag, content, keys (array of trigger words), and known_by. A new character is two CREATEs: the core and "<Name> — Now".
  - known_by: JSON array of the full names, exactly as scene_state lists them, of the characters who witnessed or were told this information. Use null for global/world knowledge (locations, lore, rules, character descriptions, capabilities, traits). Use specific names for events, conversations, or discoveries that only certain characters witnessed.
- UPDATE: edit an existing entry. Provide entry_id, content, and optionally known_by (if knowledge has spread to new characters).
- DISABLE: soft-disable an "events" entry or an offscreen entry (named "Offscreen — …") that is no longer canonical. Rare. The entry is kept for archival and can be restored. Provide entry_id. The server holds a DISABLE of any other entry for hand curation, so correct a character, location, faction, lore or rule entry with an UPDATE instead.
- CONFIRM_OFFSCREEN: entries named "Offscreen — …" are provisional background events the player hasn't witnessed. When the recent turns SHOW that event happening on-screen, or a character openly references it as having happened, emit {"op": "CONFIRM_OFFSCREEN", "entry_id": "..."} — the event graduates into established canon. (If the turns CONTRADICT an offscreen entry instead, DISABLE it — the live transcript always wins.)
- CHARACTER_UNCHANGED: explicit no-change declaration for an entry listed in <appeared_character_entries_full>. Provide entry_id. Valid only for entries in that section.
- NOOP: no changes needed (the recent turns introduce nothing new).

Output ONLY a JSON array of operations. Example:
[
  {"op": "CREATE", "name": "Secret Meeting", "tag": "events", "content": "...", "keys": ["meeting"], "known_by": ["Bram Ryder", "Aldric Hale"]},
  {"op": "CREATE", "name": "New Location", "tag": "locations", "content": "...", "keys": ["location name"], "known_by": null},
  {"op": "UPDATE", "entry_id": "...", "content": "...", "known_by": ["Bram Ryder", "Aldric Hale", "Doran Vale"]},
  {"op": "CHARACTER_UNCHANGED", "entry_id": "..."},
  {"op": "NOOP"}
]`;

const STALENESS_ADDENDUM = `\n\nA <stale_review> section is included below. Each entry includes activation metadata:
- never_activated=true means no session of this campaign has ever delivered this entry into the model's context, so the story has never needed it
- last_activated_turn shows the turn of this session in which it was last delivered (compare to current_turn). "not in this session" means only other sessions of this campaign delivered it, so the story has used it

Guidelines for stale review:
- DISABLE one-time micro-events (tag=events) that have never activated and are unlikely to ever be relevant again (e.g. a throwaway joke, a single reaction, a minor conversational beat from hundreds of turns ago)
- DO NOT disable entries that are still being delivered into context — they are working as intended regardless of age
- DO NOT disable entries tagged characters, locations, factions, lore, rules, capabilities, traits, relationships, or threads — these are persistent world-building (and, for threads, pending narrative obligations) and must remain queryable regardless of activation frequency. They may simply not have been thematically relevant yet.
- UPDATE entries that contain outdated facts but are still relevant
- When in doubt, NOOP — keeping an unused entry is better than disabling one that matters`;

export interface DiffOp {
  op: "CREATE" | "UPDATE" | "DELETE" | "DISABLE" | "CONFIRM_OFFSCREEN" | "CHARACTER_UNCHANGED" | "NOOP";
  entry_id?: string;
  name?: string;
  tag?: string;
  content?: string;
  keys?: string[];
  known_by?: string[] | null;
}

// Size governor as code. The prompt asks for the ~12,000-char character cap,
// and cores regrow past it anyway, taxing every turn they are in.
// The check runs on the diff's own output path: an op that would leave an entry
// over its cap (entryCapForTag; a characters op its own entry's, characterOpCaps,
// where a core and its Now entry share the 12,000) is sent back to be re-authored
// (relocate history into a Records satellite, or split the record), with a second try that
// shows the model its first result measured. A re-author that fits replaces the
// op; one that is still over the cap but shorter than the original replaces it
// too; otherwise the original is applied, so no canon is lost, and a system event
// names every entry saved over the cap. See sizeGovernorTarget for why the
// re-author is asked for less than the cap.
export const CHARACTER_ENTRY_MAX_CHARS = 12000;
export const EVENT_ENTRY_MAX_CHARS = 9000;
// Every non-character tag is scored, not guaranteed, so it shares the events cap.
export const SCORED_ENTRY_MAX_CHARS = EVENT_ENTRY_MAX_CHARS;
export const COMPANION_ENTRY_MAX_CHARS = 24000; // a Records satellite may be large (scored, not guaranteed) but must stay under the embed cap
/** The size cap of an entry with this tag, in characters: characters 12,000, events and every other tag 9,000.
 *  Threads have none (the tracker caps their fields), nor archived rows (the compressed tier) or untagged entries. */
export function entryCapForTag(tag: string | null | undefined): number | null {
  const t = tag?.trim();
  if (!t || t === "threads" || t === "archived") return null;
  if (t === "characters") return CHARACTER_ENTRY_MAX_CHARS;
  if (t === "events") return EVENT_ENTRY_MAX_CHARS;
  return SCORED_ENTRY_MAX_CHARS;
}
// Passes. A run reads every settled message since the
// previous diff of its session, in passes of whole exchanges. Consecutive diffs
// of a long campaign are usually 15 to 90 messages apart, and its messages
// average 1.1k–1.6k characters, so 48 messages / 80,000 characters reads the
// usual span in ONE pass (one main call) and the long ones in two. A pass's
// fixed cost is large and its window small (tens of thousands of tokens of
// system prompt, entry snippets and appeared characters against a window a
// fraction of that, and a main call can take many minutes at max effort), so
// smaller passes would multiply the calls without reading anything more. The
// output is bounded by the 12 appeared characters per pass,
// not by the window. A single exchange larger than a cap is a pass of its own.
export const DIFF_PASS_CAPS: PassCaps = { maxMessages: 48, maxChars: 80_000 };
// A session's first diff, or the first after legacy runs that carry no
// coverage marker, reads the old window.
const DIFF_FALLBACK_WINDOW = 8;

/** One pass of a run, as its details record it. */
export interface DiffPassRecord { fromSortOrder: number; throughSortOrder: number; messages: number; chars: number; ops: number; applied: number }

/** The fields of a rolling-diff run's details this worker reads. */
interface RollingDiffRunDetails {
  rollingModel?: string;
  staleSweep?: boolean;
  embeddingModel?: string;
  workerEffort?: string;
  openaiFastMode?: boolean;
  coveredFromSortOrder?: number;
  coveredThroughSortOrder?: number;
  coveredReadAt?: string;
  passes?: DiffPassRecord[];
}

// Full-source re-authors of blind UPDATEs per run (default 6). Each is
// a sequential full-deadline model call; past the budget the UPDATE is held
// (existing canon kept) and named in the held-UPDATE warn.
export const BLIND_REAUTHOR_MAX_PER_RUN = 6;
// The cores asked about per run, across its passes, whose section about the player character still reads as a first
// meeting when the turns put the two in a scene together (coreRelationship.ts).
export const CORE_RELATIONSHIP_MAX_PER_RUN = 4;

// Unlinked records (2026-09-28): two lorebook entries indelibly linked are the same as
// one large lorebook entry as far as the dynamic context budget is concerned. A "<Owner> — <arc>
// Records (…)" companion or a ", part N" split keyed on the owner's name fires whenever the owner is
// named, which is every scene the core itself loads in, so the relocation saved nothing. Records and
// parts are keyed on their own arc terms and never chain through recursion.
const PART_NAME = /(?:,|—|-)\s*part\s+\d+(?:\s+of\s+\d+)?\b/i;
// The owner a Records companion belongs to (characterNow.ts, shared with the character normalization).
export { recordsOwner };
export function isRecordsOrPartName(name: string): boolean {
  return recordsOwner(name) !== null || PART_NAME.test(name);
}
/** The entry a split part was cut from: the name before its part marker ("Harbor Ledger, part 2 of 3" →
 *  "Harbor Ledger", "The Keep: Hearing — part 2: trade" → "The Keep: Hearing"), else null. */
export function partCore(name: string): string | null {
  const m = PART_NAME.exec(name);
  return m ? name.slice(0, m.index).trim() || null : null;
}
/** The entry a split part after the first was cut from; null for the first part, which is that entry itself (it keeps
 *  its id and its own terms). */
function laterPartCore(name: string): string | null {
  const number = /\bpart\s+(\d+)/i.exec(PART_NAME.exec(name)?.[0] ?? "")?.[1];
  return number && Number(number) > 1 ? partCore(name) : null;
}
/** The forms of a character's name a Records companion's owner may take: as written, the part before " / " ("Nessa
 *  Vale / The Quartermaster"), and each without a leading title. */
function ownerNameForms(name: string): string[] {
  const base = name.split(/\s+\/\s+/)[0]!;
  return [...new Set([name, base].flatMap((n) => [n.trim().toLowerCase(), characterNameKey(n)]))];
}
/**
 * A scoped follow-up's usable operations (the coverage retry, the overflow calls): its decisions on its own entries
 * (UPDATE, CHARACTER_UNCHANGED, DISABLE), the Records companions those entries move history into, a CREATE named
 * "<Character> — … Records (…)" for one of them, and a CREATE of the Now entry of one of their characters (a
 * character with no Now entry yet gets one when the turns give them present tense). The size rule tells the model to
 * move an entry's oldest HISTORICAL sections into such a companion in the same output, so dropping the CREATE would
 * leave the entry pointing at records that do not exist and the moved text nowhere. A companion's owner is matched
 * against each entry's name and the name it is filed under ("Mara" for "Mara — Now"). Any other CREATE is dropped: a
 * scoped call has no business creating unrelated entries.
 */
export function scopedFollowUpOps(ops: readonly DiffOp[], ids: ReadonlySet<string>, nameOf: (id: string) => string | undefined): DiffOp[] {
  const names = [...ids].flatMap((id) => { const name = nameOf(id); return name ? [name] : []; });
  const owners = new Set(names.flatMap((name) => [...ownerNameForms(name), ...ownerNameForms(characterBaseName(name))]));
  const people = new Set(names.map(characterPersonKey));
  return ops.filter((op) => {
    if (op.entry_id !== undefined) return ids.has(op.entry_id) && (op.op === "UPDATE" || op.op === "CHARACTER_UNCHANGED" || op.op === "DISABLE");
    if (op.op !== "CREATE" || typeof op.name !== "string" || typeof op.content !== "string" || !op.content.trim()) return false;
    if (isNowEntryName(op.name)) return people.has(characterPersonKey(op.name));
    const owner = recordsOwner(op.name);
    return owner !== null && ownerNameForms(owner).some((form) => owners.has(form));
  });
}
/** The forms a key could give one word of an owner's name: the word without its leading and trailing punctuation
 *  ("ferry:" → "ferry"), and a possessive also without its 's ("mara's" → "mara"). */
function ownerWordForms(word: string): string[] {
  const bare = word.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "");
  return [word, bare, bare.replace(/['’]s$/u, "")];
}
/** Keys minus the ones that link a record or a later split part to its core: the owner's name (a part's, the entry it
 *  was cut from) and each word of it (3+
 *  letters, also without its punctuation or possessive), plus any `extraLinked` (the core's own name
 *  and keys, the session's player-character names). Order kept, case-insensitive de-duplication.
 *  Exported for tests. */
export function unlinkRecordsKeys(name: string, keys: readonly string[], extraLinked: readonly string[] = []): string[] {
  const linked = new Set(extraLinked.map((k) => k.trim().toLocaleLowerCase()).filter(Boolean));
  const owner = recordsOwner(name) ?? laterPartCore(name);
  if (owner) {
    const o = owner.toLocaleLowerCase();
    linked.add(o);
    for (const w of o.split(/\s+/)) for (const form of ownerWordForms(w)) if (form.length >= 3) linked.add(form);
  }
  const out: string[] = [];
  for (const raw of keys) {
    const k = raw.trim();
    if (!k || linked.has(k.toLocaleLowerCase()) || out.some((x) => x.toLocaleLowerCase() === k.toLocaleLowerCase())) continue;
    out.push(k);
  }
  return out;
}
/** The key a Records companion falls back to when unlinking leaves it none: its arc ("Mara — Supper Records
 *  (7 October)" → "Supper"), or its whole name when the arc is empty or is itself a linked key. Exported for
 *  tests. */
export function recordsFallbackKey(name: string, extraLinked: readonly string[] = []): string {
  const arc = (name.split(/\s+—\s+/)[1] ?? "").replace(/\s*\bRecords\b.*$/, "").trim();
  return arc && unlinkRecordsKeys(name, [arc], extraLinked).length > 0 ? arc : name;
}
/** A Records companion's or split part's keys without the ones that link it to its core; a Records companion
 *  left with none gets its arc. */
function unlinkedRecordKeys(name: string, keys: readonly string[], extraLinked: readonly string[]): string[] {
  const kept = unlinkRecordsKeys(name, keys, extraLinked);
  return kept.length === 0 && recordsOwner(name) !== null ? [recordsFallbackKey(name, extraLinked)] : kept;
}

/** An op whose content would leave its entry over its cap. A characters op carries its entry's role when the caller
 *  measured it per entry, and `capNote` names a cap that is not the tag's. */
export interface OversizeItem { index: number; tag: string; cap: number; length: number; role?: CharacterRole; capNote?: string }

/** The ops whose content would leave an entry over its cap: its tag's (`entryCapForTag`), or for a characters op the
 *  entry's own when `characterCap` gives one (`characterOpCaps`: a core and its Now entry share 12,000, the core at most
 *  6,000). A CREATE is measured against the tag it is stored with. An UPDATE of a constant is left out: applyOps holds
 *  it, since the diff never rewrites a constant, so a re-author would only create its companions. Exported for tests. */
export function findOversizeOps(ops: DiffOp[], tagOf: (entryId: string) => string | null | undefined, isConstant: (entryId: string) => boolean = () => false, characterCap?: (op: DiffOp) => CharacterOpCap | null): OversizeItem[] {
  const out: OversizeItem[] = [];
  ops.forEach((op, index) => {
    if (typeof op.content !== "string") return;
    let tag: string | null | undefined;
    if (op.op === "CREATE") tag = sanitizeCreateTag(op.tag).tag;
    else if (op.op === "UPDATE" && op.entry_id && !isConstant(op.entry_id)) tag = tagOf(op.entry_id);
    else return;
    const character = tag === "characters" && characterCap ? characterCap(op) : null;
    const cap = character ? character.cap : entryCapForTag(tag);
    if (cap === null || op.content.length <= cap) return;
    const capNote = character?.role === "now" ? `a Now entry beside ${character.coreLength} characters of its core (the two share ${CHARACTER_SINGLE_MAX_CHARS})`
      : character?.role === "core" && character.form === "now" ? "a core beside its Now entry"
      : undefined;
    out.push({ index, tag: tag!, cap, length: op.content.length, ...(character ? { role: character.role } : {}), ...(capNote ? { capNote } : {}) });
  });
  return out;
}

/** What a cap is the cap for, in the size governor's prompts. */
const capFor = (item: OversizeItem) => item.capNote ?? `"${item.tag}" entries`;

/**
 * The length a size-governor re-author is asked for: the cap less a tenth (characters 10,800,
 * events 8,100). Asked for the cap itself, the model treats it as a target and lands within
 * about 1,100 characters of it either way, so most re-authors would come back over the cap, be
 * refused whole, and leave the longer original saved in their place.
 */
export function sizeGovernorTarget(cap: number): number {
  return Math.floor((cap * 0.9) / 100) * 100;
}
/** A re-author counts only while its entry and companions keep this share of the original's
 *  characters, so text the model drops on the way is caught. */
export const SIZE_GOVERNOR_MIN_RETAINED = 0.85;
/** Oversize entries per run that are re-authored, the largest overshoot first. */
export const SIZE_GOVERNOR_MAX_ENTRIES = 8;
/** Re-author calls of one run in flight at once. */
export const SIZE_GOVERNOR_CONCURRENCY = 4;

/** How an oversize entry is re-authored: a character moves its oldest history into Records and keeps its Voice
 *  sections; an events record splits into parts; an entry of any other tag moves its oldest history into Records
 *  and keeps its standing description, or splits into parts when it has no settled history to move. */
function sizeGovernorInstruction(item: OversizeItem): string {
  if (item.tag === "characters" && item.role === "now") {
    return `MOVE the oldest settled HISTORICAL sections VERBATIM into a companion events entry named "<Character> — <arc> Records (<dates>)" (a CREATE in the same output, keys = arc-specific terms from the moved text, never the character's own name or the core entry's keys; up to ${COMPANION_ENTRY_MAX_CHARS} characters), keep the Now entry to its dated CURRENT STATE and the rest of the present tense, and leave a one-line pointer to the records. Every HISTORICAL line stays word for word, in the entry or in a companion; the server checks it.`;
  }
  if (item.tag === "characters" && item.role === "core") {
    return `MOVE the oldest settled sections VERBATIM (superseded HISTORICAL sections first, then the oldest background) into a companion events entry named "<Character> — <arc> Records (<dates>)" (a CREATE in the same output, keys = arc-specific terms from the moved text, never the character's own name or the core entry's keys; up to ${COMPANION_ENTRY_MAX_CHARS} characters), keep the core to identity, appearance, voice and speech, personality, skills and the lasting shape of each relationship, and leave a one-line pointer to the records. Every line outside the records pointer stays word for word, in the entry or in a companion, and every Voice section (Voice Registers, Voice Anchors and any other heading that starts with Voice) stays in the entry word for word. The server checks both.`;
  }
  if (item.tag === "characters") {
    return `MOVE the oldest settled HISTORICAL sections VERBATIM into a companion events entry named "<Character> — <arc> Records (<dates>)" (a CREATE in the same output, keys = arc-specific terms from the moved text, never the character's own name or the core entry's keys; up to ${COMPANION_ENTRY_MAX_CHARS} characters), keep the character entry to identity, what the character knows and does not know (an epistemic status or knowledge boundary section), voice, capabilities, relationships and the dated CURRENT STATE, and leave a one-line pointer to the records. Every line outside the CURRENT STATE and the records pointer stays word for word, in the entry or in a companion, and every Voice section (Voice Registers, Voice Anchors and any other heading that starts with Voice) stays in the entry word for word. The server checks both.`;
  }
  if (item.tag === "events") {
    return `SPLIT it at paragraph boundaries into two or more events records (this op keeps its name/entry_id with the first part; companion CREATEs named "<Entry name>, part N of M" carry the rest, each at most ${sizeGovernorTarget(item.cap)} characters, each part keyed on the distinctive terms of its own text rather than a copy of the whole entry's keys, so the parts do not always load together). Every paragraph stays word for word; the server checks it.`;
  }
  return `MOVE the oldest settled HISTORICAL sections VERBATIM into a companion events entry named "<Entry name> — <arc> Records (<dates>)" (a CREATE in the same output, keys = arc-specific terms from the moved text, never the entry's own name or keys or the player character's names; up to ${COMPANION_ENTRY_MAX_CHARS} characters), keep the entry to its standing description and the dated CURRENT STATE, and leave a one-line pointer to the records. If it has no settled history to move, SPLIT it at paragraph boundaries instead (this op keeps its name/entry_id with the first part; companion CREATEs named "<Entry name>, part N of M" with the tag "${item.tag}" carry the rest, each at most ${sizeGovernorTarget(item.cap)} characters, each part keyed on the distinctive terms of its own text rather than a copy of the whole entry's keys, so the parts do not always load together). Every line outside the CURRENT STATE and the records pointer stays word for word, in the entry or in a companion; the server checks it.`;
}

/** The trimmed, non-empty lines of `content` grouped by section: a section opens at a line that begins a bold heading
 *  ("**Physical:**", "**Voice Registers:**") and runs to the next one; lines before the first heading form their own. */
function sectionLines(content: string, select: (heading: string) => boolean): string[] {
  const out: string[] = [];
  let selected = select("");
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    // A paragraph marker on a line of its own above a list item belongs to its section; it opens none.
    if (line.startsWith("**") && !/^\*\*KNOWN ONLY TO\b/u.test(line)) selected = select(line);
    if (line && selected) out.push(line);
  }
  return out;
}
const CURRENT_OR_POINTER_HEADING = /^\*\*\s*(?:current state|(?:historical\s+)?records|archive pointers)\b/i;
const VOICE_HEADING = /^\*\*\s*voice\b/i;
/** Lines a re-author must keep word for word, in the entry or a companion: every line outside the dated CURRENT STATE
 *  section and the records pointer, which the diff itself rewrites. Exported for tests. */
export function sizeGovernorProtectedLines(content: string): string[] {
  return sectionLines(content, (heading) => !CURRENT_OR_POINTER_HEADING.test(heading));
}
/** Lines of the Voice sections, which stay in the entry itself: voice text reaches the model only in the core. */
export function sizeGovernorVoiceLines(content: string): string[] {
  return sectionLines(content, (heading) => VOICE_HEADING.test(heading));
}
/** Lines a Now entry's re-author must keep word for word, in the entry or a companion: its HISTORICAL sections. Its
 *  present tense is the diff's to rewrite. Exported for tests. */
export function sizeGovernorHistoricalLines(content: string): string[] {
  return sectionLines(content, (heading) => isHistoricalHeading(heading));
}

/** The re-author's rule for knower lists: moved text keeps who knows it. */
const SIZE_GOVERNOR_KNOWER_LINE = "The replacement and every companion keep the op's known_by.";

function sizeGovernorTargetLine(op: DiffOp): string {
  return `Output ONLY a JSON array: the replacement ${op.op} for this exact ${op.op === "CREATE" ? "name" : "entry_id"}`;
}

/** The first re-author request for an oversize op. `problem` says why an earlier reply to the same
 *  request could not be used; a call that failed before any reply passes none. */
export function sizeGovernorPrompt(op: DiffOp, item: OversizeItem, label: string, problem?: string): string {
  const target = sizeGovernorTarget(item.cap);
  return `SIZE GOVERNOR: your ${label} would leave the entry at ${item.length} characters; the cap for ${capFor(item)} is ${item.cap}. Re-author it to ${target} characters or fewer. The server counts your replacement exactly and refuses it above ${item.cap}, so ${target} is the length to aim for. ${sizeGovernorInstruction(item)} ${SIZE_GOVERNOR_KNOWER_LINE}${problem ? `\nYour previous reply could not be used: ${problem}.` : ""}\n${sizeGovernorTargetLine(op)} plus any companion CREATEs.\n\n<oversize_op>\n${JSON.stringify(op)}\n</oversize_op>`;
}

/** The second request after a re-author came back over the cap: its own replacement, measured. */
export function sizeGovernorSecondPrompt(op: DiffOp, item: OversizeItem, label: string, replacement: DiffOp): string {
  const target = sizeGovernorTarget(item.cap);
  const length = replacement.content?.length ?? 0;
  return `SIZE GOVERNOR, second try: your re-authored ${label} is ${length} characters, ${length - item.cap} over the cap of ${item.cap} for ${capFor(item)}. Move more of it, word for word, into one more companion CREATE until the entry is ${target} characters or fewer; the server counts it exactly. ${sizeGovernorInstruction(item)}\n${SIZE_GOVERNOR_KNOWER_LINE}\nThe companions you already wrote are kept, so leave them out of this reply. ${sizeGovernorTargetLine(op)} plus the new companion CREATEs.\n\n<your_replacement>\n${JSON.stringify(replacement)}\n</your_replacement>`;
}

/** One re-author reply as the worker would apply it. `problem` is null when the reply is usable:
 *  a replacement for the op, every companion within COMPANION_ENTRY_MAX_CHARS, the Voice lines
 *  still in the entry, every protected line kept word for word in the entry or a companion, and
 *  enough of the original's text kept across them. Its replacement may still be over the cap. An
 *  unusable reply keeps its replacement for the record only. A re-author asked for less than the
 *  cap often rewords protected lines, and sometimes moves or rewords an entry's Voice lines. */
export interface SizeGovernorAttempt {
  replacement: DiffOp | null;
  companions: DiffOp[];
  /** Characters of the replacement, this reply's companions and `earlier`. */
  retained: number;
  problem: string | null;
  /** The call itself failed, so the model never saw the request through. */
  callFailed?: boolean;
}

/** Judges a re-author reply. `earlier` are the companions of the attempt this one builds on, which
 *  stay with it, so they count toward what is kept; a companion repeated under one of their names
 *  is left out, so the record is not created twice. */
export function judgeSizeGovernorReply(candidates: DiffOp[] | null, op: DiffOp, item: OversizeItem, earlier: DiffOp[] = []): SizeGovernorAttempt {
  const unusable = (problem: string): SizeGovernorAttempt => ({ replacement: null, companions: [], retained: 0, problem });
  if (candidates === null) return unusable("the reply was not a JSON array");
  const replacement = candidates.find((c) => c.op === op.op && typeof c.content === "string" && c.content.trim()
    && (op.op === "CREATE" ? c.name === op.name : c.entry_id === op.entry_id));
  if (!replacement) return unusable(`the reply had no ${op.op} for this exact ${op.op === "CREATE" ? "name" : "entry_id"}`);
  const earlierNames = new Set(earlier.map((c) => c.name));
  const companions = candidates.filter((c) => c !== replacement && c.op === "CREATE" && typeof c.content === "string" && c.content.trim() && c.name && !earlierNames.has(c.name));
  const retained = [replacement, ...earlier, ...companions].reduce((sum, c) => sum + c.content!.length, 0);
  const tooLong = companions.filter((c) => c.content!.length > COMPANION_ENTRY_MAX_CHARS);
  if (tooLong.length > 0) {
    return { replacement, companions, retained, problem: `${tooLong.length === 1 ? "a companion was" : `${tooLong.length} companions were`} over the ${COMPANION_ENTRY_MAX_CHARS}-character limit for one entry (${tooLong.map((c) => c.content!.length).join(", ")})` };
  }
  const linesOf = (text: string) => text.split("\n").map((l) => l.trim());
  const clip = (line: string) => (line.length > 60 ? `${line.slice(0, 60)}…` : line);
  const entryLines = new Set(linesOf(replacement.content!));
  if (item.tag === "characters" && item.role !== "now") {
    const voice = sizeGovernorVoiceLines(op.content ?? "");
    const left = voice.filter((line) => !entryLines.has(line));
    if (left.length > 0) {
      return { replacement, companions, retained, problem: `${left.length} of the ${voice.length} lines of the Voice sections changed or left the entry, and ${left.length === 1 ? "it stays" : "they stay"} in it word for word (the first: "${clip(left[0]!)}")` };
    }
  }
  const keptLines = new Set([...entryLines, ...[...earlier, ...companions].flatMap((c) => linesOf(c.content!))]);
  const nowEntry = item.tag === "characters" && item.role === "now";
  const protectedLines = nowEntry ? sizeGovernorHistoricalLines(op.content ?? "") : sizeGovernorProtectedLines(op.content ?? "");
  const lost = protectedLines.filter((line) => !keptLines.has(line));
  if (lost.length > 0) {
    const what = nowEntry ? "HISTORICAL lines" : "lines outside the CURRENT STATE and the records pointer";
    return { replacement, companions, retained, problem: `${lost.length} of the ${protectedLines.length} ${what} ${lost.length === 1 ? "was" : "were"} reworded or dropped, and ${lost.length === 1 ? "it stays" : "they stay"} word for word in the entry or a companion (the first: "${clip(lost[0]!)}")` };
  }
  const floor = Math.ceil(item.length * SIZE_GOVERNOR_MIN_RETAINED);
  if (retained < floor) {
    return { replacement, companions, retained, problem: `the entry and its companions keep ${retained} of the original's ${item.length} characters, and at least ${floor} must stay` };
  }
  return { replacement, companions, retained, problem: null };
}

/** What the governor did with one oversize op. */
export type SizeGovernorOutcome =
  | { item: OversizeItem; label: string; result: "fit" | "shortened"; tries: number; replacement: DiffOp; companions: DiffOp[]; attempts: SizeGovernorTrySummary[] }
  | { item: OversizeItem; label: string; result: "as-written"; tries: number; attempts: SizeGovernorTrySummary[] };
export interface SizeGovernorTrySummary { length: number | null; companions: number; retained: number; problem: string | null }

const summarizeAttempt = (attempt: SizeGovernorAttempt): SizeGovernorTrySummary => ({
  length: attempt.replacement?.content?.length ?? null, companions: attempt.companions.length, retained: attempt.retained, problem: attempt.problem,
});

/**
 * Re-authors one oversize op: a first request aimed below the cap, then a second that either shows
 * the model its over-cap replacement with the measured length (its companions stay) or, when the
 * first reply was unusable, repeats the request with the reason. A replacement within the cap is
 * used; failing that, the shortest usable replacement that is shorter than the original; failing
 * that, the op stays as written. `ask` returns the parsed reply (null when it did not parse) and
 * throws when the call fails.
 */
export async function governOversizeOp(op: DiffOp, item: OversizeItem, label: string, ask: (requestSuffix: string, prompt: string) => Promise<DiffOp[] | null>, isAbort: (error: unknown) => boolean): Promise<SizeGovernorOutcome> {
  const attempt = async (requestSuffix: string, prompt: string, earlier: DiffOp[] = []): Promise<SizeGovernorAttempt> => {
    try {
      return judgeSizeGovernorReply(await ask(requestSuffix, prompt), op, item, earlier);
    } catch (error) {
      if (isAbort(error)) throw error;
      return { replacement: null, companions: [], retained: 0, problem: `the call failed: ${error instanceof Error ? error.message : String(error)}`, callFailed: true };
    }
  };
  const fits = (a: SizeGovernorAttempt) => a.problem === null && a.replacement!.content!.length <= item.cap;
  const first = await attempt("", sizeGovernorPrompt(op, item, label));
  if (fits(first)) return { item, label, result: "fit", tries: 1, replacement: first.replacement!, companions: first.companions, attempts: [summarizeAttempt(first)] };
  const buildsOnFirst = first.problem === null;
  const second = buildsOnFirst
    ? await attempt("-2", sizeGovernorSecondPrompt(op, item, label, first.replacement!), first.companions)
    : await attempt("-2", sizeGovernorPrompt(op, item, label, first.callFailed ? undefined : first.problem!));
  const attempts = [summarizeAttempt(first), summarizeAttempt(second)];
  const secondCompanions = buildsOnFirst ? [...first.companions, ...second.companions] : second.companions;
  if (fits(second)) return { item, label, result: "fit", tries: 2, replacement: second.replacement!, companions: secondCompanions, attempts };
  const usable = [
    ...(second.problem === null ? [{ replacement: second.replacement!, companions: secondCompanions }] : []),
    ...(first.problem === null ? [{ replacement: first.replacement!, companions: first.companions }] : []),
  ].filter((c) => c.replacement.content!.length < item.length)
    .sort((a, b) => a.replacement.content!.length - b.replacement.content!.length);
  if (usable[0]) return { item, label, result: "shortened", tries: 2, ...usable[0], attempts };
  return { item, label, result: "as-written", tries: 2, attempts };
}

/**
 * Which character entries did these turns touch? The same presence resolver as the
 * engine's scene-present guarantee (characterPresence.ts, 2026-09-29): a present-list
 * name finds the entries that ARE that person, and the turn text counts an entry
 * when it mentions the person by one of their own names or aliases. An entry that
 * merely carries someone's name as a key (Doran's entry keyed "Petra Vale")
 * no longer counts as appeared whenever that person is named; neither do keys
 * several people share unless the key is part of the person's own name, nor a
 * player character's name.
 *
 * The result is the set the main call shows IN FULL and holds the coverage contract
 * over — so it deliberately excludes constants (UPDATE refuses them) and caps at
 * `cap` characters, each with all of their entries (a core and its Now entry together),
 * in the order of `rankAppearedPeople` (present characters first, the most mentioned
 * first within each group, then the stalest); the characters past the cap go to the
 * overflow calls (rollingDiffSelection.ts). Only what is shown in full is required:
 * demanding coverage of an entry the model saw as a 120-character snippet would force
 * blind rewrites — the exact failure this mechanism exists to end. Constants still take
 * part in resolution, so a key naming a constant character stays a relationship key.
 */
export function detectAppearedCharacterEntries(input: {
  entries: Array<{ id: string; name: string; tag: string | null; keys: string; isConstant: number; updatedAt: string }>;
  windowText: string;
  presentNames: string[];
  /** The session's player-character names: never another entry's alias. */
  playerNames?: readonly string[];
  cap?: number;
}): string[] {
  return rankAppearedPeople(input).slice(0, input.cap ?? APPEARED_MAIN_CAP).flatMap((p) => p.entryIds);
}

/** The session's player-character names (the Engine panel's player character keys); [] when unset or unreadable. */
export function sessionPlayerNames(contextOverridesJson: string | null | undefined): string[] {
  return playerNamesOf(contextOverridesJson);
}

/** The coverage check (mirrors validateTrackerDelta's role for threads): every
 *  required entry must be explicitly accounted for. UPDATE and CHARACTER_UNCHANGED
 *  are the expected answers; a DISABLE/DELETE counts only when `disableApplies`
 *  says the worker may apply it: a held DISABLE leaves the entry exactly as it
 *  was, so counting it would let an appeared character go unreviewed.
 *  The default keeps the older rule for callers without a policy. */
export function findUncoveredCharacterIds(ops: Array<{ op: string; entry_id?: string }>, requiredIds: string[], disableApplies: (entryId: string) => boolean = () => true): string[] {
  const covered = new Set<string>();
  for (const op of ops) {
    if (!op.entry_id) continue;
    if (op.op === "UPDATE" || op.op === "CHARACTER_UNCHANGED") covered.add(op.entry_id);
    else if ((op.op === "DISABLE" || op.op === "DELETE") && disableApplies(op.entry_id)) covered.add(op.entry_id);
  }
  return requiredIds.filter((id) => !covered.has(id));
}

/**
 * Merge synonym keys onto an entry's existing keys through the shared key
 * helper: the live list is trimmed, deduplicated
 * case-insensitively and held to LOREBOOK_MAX_KEYS; proposed keys longer than a
 * short phrase are ignored. The growth cap bounds the ADDED keys only:
 * `existing` is the entry's live key list on an UPDATE, and this used to
 * `slice(0, cap)` the union, which silently shed keys 21+ from any curated
 * entry on every obligated character UPDATE; keys are the retrieval mechanism.
 * Every limit that binds is in the result, for the run's details.
 */
export function mergeSynonymKeysDetailed(existing: unknown, proposed: unknown, cap = SYNONYM_KEY_CAP): MergedKeys {
  const candidates = (Array.isArray(proposed) ? proposed : [proposed])
    .filter((k): k is string => typeof k === "string" && k.trim().length > 0 && k.trim().length <= SYNONYM_KEY_MAX_CHARS);
  return mergeKeyLists(existing, candidates, { growthCap: cap });
}

/** `mergeSynonymKeysDetailed`'s list, or null when nothing was added. */
export function mergeSynonymKeys(existing: string[], proposed: unknown[], cap = SYNONYM_KEY_CAP): string[] | null {
  const merged = mergeSynonymKeysDetailed(existing, proposed, cap);
  return merged.added.length > 0 ? merged.keys : null;
}

/** The key list a diff CREATE stores: normalized by the shared helper
 *  and capped at LOREBOOK_MAX_KEYS; a Records companion or split part first
 *  loses the keys that link it to its core (unlinked records, 2026-09-28): its
 *  owner's name and `extraLinked` (the session's player-character names, the
 *  owner entry's keys, a part's core name and keys). A Records companion left
 *  with no key gets its arc (`recordsFallbackKey`). Exported for tests. */
export function createKeysFor(name: string, proposed: unknown, extraLinked: readonly string[] = []): ReturnType<typeof normalizeKeyList> {
  if (!isRecordsOrPartName(name)) return normalizeKeyList(proposed);
  const all = normalizeKeyList(proposed, { max: Number.MAX_SAFE_INTEGER });
  const unlinked = normalizeKeyList(unlinkedRecordKeys(name, all.keys, extraLinked));
  return { ...unlinked, overLong: [...all.overLong, ...unlinked.overLong] };
}

/** The tag a rolling-diff CREATE lands with: reserved lifecycle tags
 *  (`threads`, owned by the tracker; `archived`, the compressed-trigger tier)
 *  fall back to `events`, since the prompt forbids them but the code must
 *  enforce it; blank is null; a tag past the contract's length is cut to it.
 *  One sanitizer for every machine and import CREATE path since 2026-09-29;
 *  this name stays for the diff's callers and tests. */
export { sanitizeCreateTag } from "../../../api/src/domain/context/lorebookTags";

// ── Prompt builders (module level since 2026-09-29) ─────────────────────────
// The worker assembles every model input through these. They are pure, so the
// same text can be built without a model call.

/** A transcript row as the diff renders it. */
export interface DiffTranscriptRow { role: string; content: string; sceneData?: string | null }

/** The transcript window as the diff shows it: OOC stripped (OOC blocks are
 *  direction to the composer, never events; a canon writer must never read a
 *  beat-sheet as played reality, see
 *  stripOoc.ts), a scene line before each assistant turn that has one (the
 *  header's location, its time of day as written when it has one, who is
 *  present), the names the scenes mark present or present-unaware, and each
 *  scene location with the number of turns set there. `scanText` is the same
 *  turns with no time on the scene lines, for the name scans: a time of day
 *  ("dawn", "3:47 PM") is never a mention of an entry. */
export function renderDiffWindow(rows: readonly DiffTranscriptRow[]): { text: string; scanText: string; presentNames: string[]; locations: Array<{ location: string; turns: number }> } {
  const presentNames = new Set<string>();
  const locations = new Map<string, number>();
  const rendered = rows.map(m => {
    const body = `[${m.role}]: ${stripOocBlocks(m.content)}`;
    let shown = body;
    let scanned = body;
    if (m.role === "assistant" && m.sceneData) {
      try {
        const scene = JSON.parse(m.sceneData);
        if (scene?.location) {
          const present = (scene.present ?? []).join(", ");
          shown = `${sceneLine(scene.location, sceneTimeOf(scene), present)}\n${body}`;
          scanned = `${sceneLine(scene.location, null, present)}\n${body}`;
        }
        if (typeof scene?.location === "string" && scene.location.trim()) locations.set(scene.location.trim(), (locations.get(scene.location.trim()) ?? 0) + 1);
        for (const name of [...(Array.isArray(scene?.present) ? scene.present : []), ...(Array.isArray(scene?.presentUnaware) ? scene.presentUnaware : [])]) {
          if (typeof name === "string" && name.trim()) presentNames.add(name.trim());
        }
      } catch {}
    }
    return { shown, scanned };
  });
  return {
    text: rendered.map((turn) => turn.shown).join("\n\n"),
    scanText: rendered.map((turn) => turn.scanned).join("\n\n"),
    presentNames: [...presentNames],
    locations: [...locations].map(([location, turns]) => ({ location, turns })),
  };
}

/** Every enabled entry as a 120-character snippet (duplicate prevention). */
export function renderExistingEntriesSummary(entries: ReadonlyArray<{ id: string; name: string; tag: string | null; content: string }>): string {
  return entries.map(e => {
    const snippet = e.content.length > 120 ? e.content.slice(0, 120) + "..." : e.content;
    return `- id=${e.id} | name=${e.name}${e.tag ? ` | tag=${e.tag}` : ""}\n  ${snippet}`;
  }).join("\n");
}

/** Entries shown with their complete text; a character entry's mark (`appearedMark`) follows its name. */
export function renderFullEntries(list: ReadonlyArray<{ id: string; name: string; content: string; mark?: string }>): string {
  return list.map(e => `- id=${e.id} | name=${e.name}${e.mark ? ` | ${e.mark}` : ""}\n<content>\n${e.content}\n</content>`).join("\n");
}

/** The coverage contract's section: the appeared character entries in full, or "" when none. */
export function renderAppearedSection(list: ReadonlyArray<{ id: string; name: string; content: string; mark?: string }>): string {
  return list.length > 0
    ? `\n\n<appeared_character_entries_full>\n${renderFullEntries(list)}\n</appeared_character_entries_full>`
    : "";
}

type StaleCandidate = { id: string; name: string; tag: string | null; content: string; updatedAt?: string | null; createdAt: string };

/** The stale review's batch: never-delivered rows first (events, then lore,
 *  then the rest), then by the turn this session last delivered them; rows no
 *  session delivered that were edited within 7 days wait (archival's idle
 *  guard). */
export function selectStaleReviewBatch<T extends StaleCandidate>(
  entries: readonly T[],
  thisSession: ReadonlyMap<string, number | null>,
  campaign: ReadonlyMap<string, CampaignActivationEvidence>,
  now: number,
  limit = 100,
): Array<{ entry: T; delivery: DeliveryEvidence; neverActivated: boolean; lastTurn: number | null }> {
  const enriched = entries
    .map(e => {
      const delivery = deliveryEvidence(e.id, thisSession, campaign);
      return { entry: e, delivery, neverActivated: delivery.kind === "never", lastTurn: delivery.kind === "this-session" ? delivery.turn : null };
    })
    .filter(x => !x.neverActivated || idleMs(x.entry, now) >= NEVER_DELIVERED_IDLE_MS);
  enriched.sort((a, b) => {
    if (a.neverActivated !== b.neverActivated) return a.neverActivated ? -1 : 1;
    const tagOrder = (t: string | null) => t === "events" ? 0 : t === "lore" ? 1 : 2;
    if (a.neverActivated && b.neverActivated) return tagOrder(a.entry.tag) - tagOrder(b.entry.tag);
    return (a.lastTurn ?? 0) - (b.lastTurn ?? 0);
  });
  return enriched.slice(0, limit);
}

/** The <stale_review> section for a batch, or "" when it is empty. */
export function renderStaleReview(batch: ReadonlyArray<{ entry: StaleCandidate; delivery: DeliveryEvidence; neverActivated: boolean }>, turnNumber: number): string {
  if (batch.length === 0) return "";
  const lastLabel = (delivery: DeliveryEvidence) => delivery.kind === "this-session" ? String(delivery.turn)
    : delivery.kind === "other-session" ? otherSessionsLabel(delivery.sessions) : "never";
  const lines = batch.map(({ entry: e, delivery, neverActivated }) =>
    `- id=${e.id} | name=${e.name} | tag=${e.tag ?? "none"} | never_activated=${neverActivated} | last_activated_turn=${lastLabel(delivery)}\n  content: ${e.content}`
  ).join("\n");
  return `\n\n<stale_review>\ncurrent_turn=${turnNumber}\n${lines}\n</stale_review>`;
}

/** The ops' knower lists in the campaign's scene names (knowers.ts): "Mara" becomes "Mara Venn" when the roster has
 *  one such person, so the renderer and every later reader see the name the scenes use; a name the roster does not
 *  place is kept. Content is left as written (a size cap was checked against it). Returns the count rewritten. */
export function canonicalKnowerOps<T extends { known_by?: string[] | null }>(ops: T[], roster: readonly string[]): { ops: T[]; rewritten: number } {
  if (roster.length === 0) return { ops, rewritten: 0 };
  let rewritten = 0;
  const out = ops.map((op) => {
    if (!Array.isArray(op.known_by) || op.known_by.length === 0) return op;
    const names = op.known_by.filter((n): n is string => typeof n === "string");
    const canonical = canonicalKnowerNames(names, roster);
    if (canonical.changed.length === 0 && canonical.names.length === names.length) return op;
    rewritten += canonical.changed.length;
    return { ...op, known_by: canonical.names };
  });
  return { ops: out, rewritten };
}

/** A stored `known_by` column read as a list; unreadable or absent is null. */
function parseKnownByColumn(json: string | null | undefined): unknown {
  if (!json) return null;
  try { return JSON.parse(json); } catch { return null; }
}

/** The size governor's replacement and companions with the original op's knower list carried onto them. The list is
 *  the op's own when it states one, else (for an UPDATE) the stored entry's. When it names people, the replacement and
 *  every companion keep it unless they state a list of their own within it: a re-author moves text word for word and
 *  never tells it to more people, and a companion with no list would make a private split part common knowledge. An
 *  UPDATE whose list comes from the stored entry leaves the replacement's list out, so the stored one stands. With no
 *  list, the parts keep what they state. */
export function carryGovernorKnowers(original: DiffOp, replacement: DiffOp, companions: readonly DiffOp[], stored: readonly string[] | null): { replacement: DiffOp; companions: DiffOp[] } {
  const own = original.known_by === undefined ? undefined : normalizeKnownBy(original.known_by).knownBy;
  const source = own !== undefined ? own : original.op === "UPDATE" ? stored : null;
  if (!source || source.length === 0) return { replacement, companions: [...companions] };
  const allowed = new Set(source.map((name) => knowerNameKey(name)));
  const within = (list: unknown) => {
    const names = normalizeKnownBy(list).knownBy;
    return names !== null && names.length > 0 && names.every((name) => allowed.has(knowerNameKey(name)));
  };
  const keep = (op: DiffOp, fallback: string[] | undefined): DiffOp => {
    if (within(op.known_by)) return op;
    const { known_by: _dropped, ...rest } = op;
    return fallback === undefined ? rest : { ...rest, known_by: fallback };
  };
  const listed = [...source];
  return {
    replacement: keep(replacement, own !== undefined || original.op === "CREATE" ? listed : undefined),
    companions: companions.map((companion) => keep(companion, listed)),
  };
}

/** A campaign's stored roster (the scene names in first-appearance order); unreadable or absent is empty. */
export function parseRoster(json: string | null | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(json || "[]");
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string" && n.trim().length > 0) : [];
  } catch {
    return [];
  }
}

/** A model's `known_by` as stored: normalized by the shared helper, null
 *  when nothing is left (common knowledge, as `[]` already rendered). */
export function storedKnownBy(value: unknown): string | null {
  const normalized = normalizeKnownBy(value);
  return normalized.knownBy ? JSON.stringify(normalized.knownBy) : null;
}

/** The main call's user message. */
export function buildDiffUserPrompt(parts: { existingSummary: string; appearedSection: string; worldSection?: string; recentTurns: string; staleSection: string }): string {
  return `<existing_relevant_entries>\n${parts.existingSummary || "(none)"}\n</existing_relevant_entries>${parts.appearedSection}${parts.worldSection ?? ""}\n\n<recent_turns>\n${parts.recentTurns}\n</recent_turns>${parts.staleSection}`;
}

/** The main call's system prompt (the stale-review addendum on sweep runs). */
export function rollingDiffSystemPrompt(staleSweep: boolean): string {
  return staleSweep ? ROLLING_DIFF_SYSTEM + STALENESS_ADDENDUM : ROLLING_DIFF_SYSTEM;
}

/** The ops in a reply, and whether it was a parse miss: a non-empty reply with
 *  no JSON array, or an array whose elements all lack an `op`. `[]` (or only
 *  NOOPs) is an answer, not a miss. Exported for tests. */
export function parseDiffOps(text: string): { ops: DiffOp[] | null; miss: boolean } {
  const parsed = parseFirstJson<unknown>(text, "[");
  if (!Array.isArray(parsed)) return { ops: null, miss: text.trim().length > 0 };
  const ops = parsed.filter((op: any) => op && typeof op.op === "string") as DiffOp[];
  return { ops, miss: parsed.length > 0 && ops.length === 0 };
}

/** Why a reply yielded no ops, for the evidence: the extractor
 *  returns no error of its own, so this reproduces the likeliest one. */
export function describeOpsParseMiss(text: string): string {
  const start = text.indexOf("[");
  if (start < 0) return "no JSON array in the reply";
  const end = text.lastIndexOf("]");
  if (end < start) return `a JSON array opens at character ${start} and never closes (the reply may be cut off)`;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (Array.isArray(parsed)) return parsed.length === 0 ? "an empty array" : `the array's ${parsed.length} element(s) carry no "op" field`;
    return "the bracketed text is not an array";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** What an event keeps of a reply: its length, the first
 *  and last 1,000 characters and, for a reply that yielded no ops, the parse
 *  error (null for one that parsed). */
export function replyEvidence(text: string, miss = true): { responseLen: number; head: string; tail: string; parseError: string | null } {
  return { responseLen: text.length, head: text.slice(0, 1000), tail: text.slice(-1000), parseError: !miss ? null : text.trim() ? describeOpsParseMiss(text) : "empty reply" };
}

/** The scoped re-ask's addition to the original request. */
export function formatCorrectionBlock(parseError: string): string {
  return `\n\n<format_correction>\nYour previous reply to this request could not be read as a JSON array of operations (${parseError}). Reply with only the JSON array of operations that the system prompt describes, with no prose before or after it and no code fences. An empty array is a valid answer when these turns change nothing.\n</format_correction>`;
}

export class RollingDiffWorker {
  private readonly logger = createLogger("rolling-diff-worker");
  private readonly lorebook;
  private readonly campaigns;
  private readonly sessions;
  private readonly messages;
  private readonly runs;
  private readonly providerKeys;
  private readonly customEndpoints;
  private readonly connections;
  private readonly runtime;
  private readonly runtimeDefaults;
  private readonly embedding;
  private readonly db: DatabaseClient["db"];

  constructor(dbFile: string, options?: { runtime?: ChatRuntime | null; runtimeDefaults?: ProviderRuntimeDefaults }) {
    migrateDatabase(dbFile);
    const { db } = createDatabaseClient(dbFile);
    this.db = db;
    this.lorebook = new LorebookRepository(db, new LorebookRevisionRepository(db));
    this.campaigns = new CampaignRepository(db);
    this.sessions = new SessionRepository(db);
    this.messages = new MessageRepository(db);
    this.runs = new PipelineRunRepository(db);
    this.providerKeys = new ProviderKeyRepository(db);
    this.customEndpoints = new CustomEndpointRepository(db);
    this.connections = new ProviderConnectionRepository(db);
    this.runtime = options?.runtime ?? null;
    this.runtimeDefaults = options?.runtimeDefaults ?? { anthropicApiKey: "", runnerUrl: "", runnerSecret: "", deepseekApiKey: "", fireworksApiKey: "", gmicloudApiKey: "", googleApiKey: "", moonshotApiKey: "", openaiApiKey: "", xaiApiKey: "", xiaomiApiKey: "", zaiApiKey: "", localEmbeddingUrl: "", localEmbeddingKey: "" };
    const providers = buildEmbeddingProviders(this.runtimeDefaults);
    this.embedding = new EmbeddingService(new LorebookEmbeddingRepository(db), providers, this.providerKeys);
  }

  async execute(run: { id: string; userId: string; campaignId: string; sessionId?: string | null; detailsJson?: string | null }, signal?: AbortSignal) {
    // Scoped revision context: restored after the run settles.
    return this.lorebook.withRevisionContext({ source: "rolling_diff", pipelineRunId: run.id }, () => this.executeInContext(run, signal));
  }

  private async executeInContext(run: { id: string; userId: string; campaignId: string; sessionId?: string | null; detailsJson?: string | null }, signal?: AbortSignal) {
    const now = new Date().toISOString();
    // Passes whose writes have committed: a cancel or a failure after
    // one of them leaves those writes standing, and the event says so.
    const committed: DiffPassRecord[] = [];
    let passCount = 0;
    // Every model call's usage, the synonym calls included; written with each pass's progress and on a failure or
    // cancel too, so a run's spend is recorded however it ends.
    const usageTally: { modelId: string | null; inputTokens: number; outputTokens: number } = { modelId: null, inputTokens: 0, outputTokens: 0 };
    try {
      const inputs = pipelineInputsForRun(this.messages, run);
      const assertSource = () => inputs.assertCurrent();
      assertSource();
      const campaign = this.campaigns.findById(run.userId, run.campaignId);
      if (!campaign) { this.runs.markFailed(run.id, now, "campaign not found", null); return; }

      const sessionId = run.sessionId;
      if (!sessionId) { this.runs.markFailed(run.id, now, "no session for rolling diff", null); return; }
      // Player-character names for presence resolution (never another entry's alias).
      const playerNames = sessionPlayerNames(this.sessions.findById(run.userId, sessionId)?.contextOverridesJson);
      // The scene names the campaign has used, for knower lists (canonicalKnowerOps).
      const roster = parseRoster(campaign.characterRoster);

      const details = run.detailsJson ? JSON.parse(run.detailsJson) as RollingDiffRunDetails : {};
      // The queue stamps the SESSION dial (pipelineQueueService threads
      // `embeddingModel` through detailsJson) — this worker embeds under the
      // same model retrieval reads. The fallback for a run enqueued without it
      // is the API's newest-session rule (embedModelResolver), never a fossil.
      const embedModelId = details.embeddingModel || resolveCampaignEmbedModel(this.sessions, run.userId, run.campaignId);
      const isStaleSweep = details.staleSweep === true;

      // The span: every settled message after the point the
      // previous diff of this session reached, read in passes. This run's own
      // marker wins when it resumes after a restart; a session's first diff, or
      // the first after legacy runs without a marker, reads the old window. The
      // opening scene is read as the story's first scene once the player has
      // answered it, and a session that opens with it is read from it the first time.
      const read = canonRead(inputs.readSession(sessionId));
      const allMessages = read.rows;
      const readAt = new Date().toISOString();
      const ownMarker = readCoverageMarker(details);
      const coverage = { userId: run.userId, campaignId: run.campaignId, sessionId, kind: "rolling_diff", excludeRunId: run.id };
      const previous = ownMarker ?? latestCoverageMarker(this.db, coverage);
      const span = selectSpan(allMessages, previous, DIFF_FALLBACK_WINDOW, { fromStart: firstCoverageFromOpening(this.db, coverage, read, previous) });
      const passes = planPasses(span.rows, DIFF_PASS_CAPS, (row) => renderDiffWindow([row]).text.length);
      passCount = passes.length;
      const earlierPasses = ownMarker && Array.isArray(details.passes) ? details.passes : [];
      if (passes.length === 0) {
        // Nothing settled since the previous diff: no model call. A stale sweep
        // stamped on this run is skipped, and since this run still counts as a
        // completed diff, the next sweep comes on the usual cadence, two runs on.
        // The marker is written back as found: a run that read nothing moves neither its slot nor its read time, so a
        // row in a slot at or below the marker that settles later is still read.
        completeRun(this.runs, run.id, now, "No new settled messages since the previous rolling diff", JSON.stringify({
          ops: 0, applied: 0, spanMode: span.mode, passes: earlierPasses, ...(isStaleSweep ? { staleSweepSkipped: true } : {}),
          ...(previous ? { coveredFromSortOrder: details.coveredFromSortOrder ?? null, coveredThroughSortOrder: previous.throughSortOrder, coveredReadAt: previous.readAt } : {}),
        }));
        return;
      }
      const coveredFromSortOrder = ownMarker && Number.isInteger(details.coveredFromSortOrder) ? details.coveredFromSortOrder! : passes[0]![0]!.sortOrder;

      const runtime = this.runtime ?? createChatRuntimeForUser(this.providerKeys, this.customEndpoints, this.connections, run.userId, this.runtimeDefaults);
      if (!runtime) { this.runs.markFailed(run.id, now, "no chat runtime available", null); return; }
      // An unresolvable rollingModel dial fails the run loudly.
      const modelId = resolveWorkerModel(this.customEndpoints, run, "rolling_diff", "rolling diff", details.rollingModel, getConfiguredDefaultModelId() ?? "claude-haiku-4-5-bridge");
      // Engine dial: explicit reasoning effort on effort-ladder models.
      const workerEffort = workerEffortFor(modelId, details.workerEffort);
      // Engine dial (2026-09-09): OpenAI fast mode where the resolved model supports it.
      const speed = openaiFastModeFor(modelId, details.openaiFastMode);

      usageTally.modelId = modelId;
      // A run resumed after committed passes carries the usage those passes recorded.
      const carriedUsage = (details as { usage?: { inputTokens?: unknown; outputTokens?: unknown } }).usage;
      if (carriedUsage && typeof carriedUsage.inputTokens === "number" && typeof carriedUsage.outputTokens === "number") {
        usageTally.inputTokens = carriedUsage.inputTokens;
        usageTally.outputTokens = carriedUsage.outputTokens;
      }
      const addUsage = (usage: { inputTokens?: number | null; outputTokens?: number | null }) => {
        usageTally.inputTokens += usage.inputTokens ?? 0;
        usageTally.outputTokens += usage.outputTokens ?? 0;
      };
      /** One model call of this run at the run's model, effort and speed; the
       *  usage adds up across calls and passes. */
      const callModel = async (label: string, requestId: string, systemPrompt: string, content: string): Promise<string> => {
        let text = "";
        this.runs.heartbeat(run.id);
        await withDeadline(WORKER_LLM_DEADLINE_MS, label, (dl) => withRetry(() => runtime.streamChat({
          modelId,
          systemPrompt,
          messages: [{ role: "user", content, attachments: [] }],
          temperature: 0,
          thinkingMode: workerThinkingModeFor(modelId, workerEffort),
          thinkingBudget: null,
          effort: workerEffort,
          cacheTtl: "off",
          speed,
          requestId,
          signal: dl,
        }, {
          onStart: () => {},
          onDelta: (delta) => { text += delta; },
          onReset: () => { text = ""; },
          onThinkingDelta: () => {},
          onComplete: (result) => addUsage(result.usage),
        }), () => { text = ""; }, signal), signal);
        return text;
      };
      const isAbort = (error: unknown) => signal?.aborted || (error instanceof Error && error.name === "AbortError");

      // Budgets and totals are per run, across its passes.
      let blindReauthorsLeft = BLIND_REAUTHOR_MAX_PER_RUN;
      let relationshipLeft = CORE_RELATIONSHIP_MAX_PER_RUN;
      let overflowCallsLeft = APPEARED_OVERFLOW_BATCHES_PER_RUN;
      let sizeEntriesLeft = SIZE_GOVERNOR_MAX_ENTRIES;
      const keyCaps = new KeyCapNotes();
      // A record is never keyed on the player character or on a word every current scene contains; one measure of
      // the session's transcript serves the run's passes.
      const sceneWide = new SceneWideKeyNotes(SceneWideKeys.forSession(this.messages, run.userId, sessionId, playerNames));
      const totals = { ops: 0, applied: 0, held: [] as HeldOp[], heldBlind: [] as string[], heldBlindPastBudget: [] as string[], required: 0, uncovered: 0, uncoveredNames: [] as string[], coverageRetried: false, overflowShown: 0, deferredNames: [] as string[], worldShown: 0, parseSuspect: false, reasked: false,
        sizeGovernor: { entries: 0, fitFirstTry: 0, fitSecondTry: 0, shortened: 0, asWritten: 0, pastBudget: 0, calls: 0 },
        currentStateCarry: emptyCarryTallies(),
        characterNow: { tallies: emptyCharacterNowTallies(), notes: [] as CharacterNowNote[] },
        knowerNamesCanonicalized: 0,
        knowerCheck: emptyKnowerCheckTallies(), knowerUnanswered: [] as Array<{ name: string; text: string; reason: string }>,
        coreRelationship: emptyCoreRelationshipTallies(), coreRelationshipOutcomes: [] as CoreRelationshipOutcome[] };

      for (const [passIndex, passRows] of passes.entries()) {
        const isLast = passIndex === passes.length - 1;
        // Request ids keep their old form on a single-pass run.
        const tag = passes.length > 1 ? `-pass${passIndex + 1}` : "";
        const window = renderDiffWindow(passRows);
        // Every call of this pass reads the turns under the calendar their scene headers give, each scene line with
        // its header's time; the name scans below read the turns alone, with no time on the scene lines. A pass that
        // holds the player's turns only reads them under the day and time of the scene the next reply opens, which a
        // later pass holds, and a pass that ends with player turns after its replies reads one more line that gives
        // that scene for those turns.
        const recentTurns = withSceneCalendar(window.text, passRows, passes.slice(passIndex + 1).flat());
        const presentNames = new Set(window.presentNames);

        // Each pass reads the lorebook afresh, so it sees the writes of the
        // passes before it.
        const existingEntries = this.lorebook.listEnabledForCampaign(run.userId, run.campaignId);
        const existingSummary = renderExistingEntriesSummary(existingEntries);

        // Coverage-contract inputs: FULL content for the character entries these
        // turns touched. The model cannot safely revise what it cannot see — the
        // 120-char snippets above exist for duplicate prevention, and demanding
        // character upkeep against them would force blind full-replacement rewrites
        // (the entry-gutting hazard this block exists to close).
        // Each character comes with all of their entries, marked by role and form, and the caps count characters.
        const people = rankAppearedPeople({
          entries: existingEntries,
          windowText: window.scanText,
          presentNames: [...presentNames],
          playerNames,
        });
        const coveragePlan = planAppearedCoverage(people, overflowCallsLeft);
        const appearedIds = coveragePlan.main.flatMap((p) => p.entryIds);
        const entryById = new Map(existingEntries.map(e => [e.id, e]));
        const forms = characterFormsByPerson(existingEntries);
        const shownInFull = (ids: readonly string[]) => ids.flatMap((id) => {
          const e = entryById.get(id);
          return e ? [{ ...e, mark: appearedMark(e, forms.get(characterPersonKey(e.name)) ?? "new") }] : [];
        });
        const appearedFull = shownInFull(appearedIds);
        const appearedSection = renderAppearedSection(appearedFull);
        // The ships, places and factions these turns touched most, in full: nothing else maintains them.
        const touchedWorld = selectTouchedWorldEntries({ entries: existingEntries, windowText: window.scanText, sceneLocations: window.locations, playerNames })
          .flatMap((t) => { const e = entryById.get(t.id); return e ? [e] : []; });
        const worldSection = renderTouchedWorldSection(renderFullEntries(touchedWorld));

        // The stale review rides the last pass: it concerns the lorebook, not
        // the span, and the last pass sees every earlier pass's writes.
        const staleReview = isStaleSweep && isLast;
        let staleSection = "";
        let staleBatchIds: string[] = [];
        if (staleReview) {
          const staleEntries = this.lorebook.listForCampaign(run.userId, run.campaignId, {
            isEnabled: true, isConstant: false, sort: "last_reviewed_at", order: "asc", limit: 500,
          }).filter(e => !e.compressedRefIds);
          const activationState = this.lorebook.getActivationState(sessionId);
          const activationMap = new Map(activationState.map(s => [s.entryId, s.lastActivatedTurn]));
          // Delivery in any session of the campaign counts: "never" used to
          // mean "never in this session", so a new session saw every event the
          // earlier ones delivered as never activated.
          const campaignEvidence = this.lorebook.findCampaignActivationEvidence(run.userId, run.campaignId, staleEntries.map((e) => e.id));
          // Same scale as the engine's `lastActivatedTurn`.
          const turnNumber = workerTurnNumber(this.messages, run.userId, sessionId, inputs.source);
          const batch = selectStaleReviewBatch(staleEntries, activationMap, campaignEvidence, Date.now());
          staleBatchIds = batch.map(b => b.entry.id);
          staleSection = renderStaleReview(batch, turnNumber);
        }

        const userPrompt = buildDiffUserPrompt({ existingSummary, appearedSection, worldSection, recentTurns, staleSection });
        const systemPrompt = rollingDiffSystemPrompt(staleReview);
        const responseText = await callModel("rolling-diff model call", `rolling-diff-${run.id}${tag}`, systemPrompt, userPrompt);
        // No-silent-failures: a non-empty response with no readable ops is a parse
        // miss (prose, refusal, invalid or cut-off JSON). A model that legitimately
        // returns `[]` (genuine NOOP) is an answer and must NOT be flagged; that
        // was a false-positive streak of warnings on quiet turns.
        const firstParse = parseDiffOps(responseText);
        let parseSuspect = firstParse.miss;
        let ops = firstParse.ops ?? [];
        if (parseSuspect) {
          // One scoped re-ask: the same request with a
          // format correction, before accepting zero ops. The event keeps enough
          // of both replies to diagnose (it used to keep a 200-character head).
          const first = replyEvidence(responseText);
          const firstError = first.parseError ?? "unreadable reply";
          let retryText = "";
          let retryError: string | null = null;
          try {
            retryText = await callModel("rolling-diff format re-ask", `rolling-diff-reask-${run.id}${tag}`, systemPrompt, `${userPrompt}${formatCorrectionBlock(firstError)}`);
          } catch (error) {
            if (isAbort(error)) throw error;
            retryError = error instanceof Error ? error.message : String(error);
          }
          totals.reasked = true;
          const retry = parseDiffOps(retryText);
          if (retry.ops !== null && !retry.miss) { ops = retry.ops; parseSuspect = false; }
          recordSystemEvent({
            userId: run.userId, source: "rolling_diff", severity: parseSuspect ? "warn" : "info",
            campaignId: run.campaignId, sessionId: run.sessionId,
            message: parseSuspect
              ? "rolling diff produced 0 ops from a non-empty model response, and a scoped re-ask did not parse either — nothing from this window was applied; both replies are in the details"
              : `rolling diff's reply could not be parsed; a scoped re-ask returned ${ops.length} operation(s), which were used`,
            details: { runId: run.id, pass: passIndex + 1, ...first, reask: retryError ? { error: retryError } : replyEvidence(retryText, retry.ops === null || retry.miss) },
          });
        }
        if (parseSuspect) totals.parseSuspect = true;
        // A character's core and Now entry (characterNowWrites.ts): every batch of operations this pass collects is
        // held to the rule before the coverage check counts it, so a CURRENT STATE written into a core reaches the
        // Now entry and counts for it. Normalizing a normalized batch changes nothing.
        const passCharacterNow = { tallies: emptyCharacterNowTallies(), notes: [] as CharacterNowNote[], listProposals: [] as CharacterNowListProposal[] };
        const normalizeCharacters = (list: DiffOp[]): DiffOp[] => {
          const result = normalizeCharacterNowOps(list, existingEntries, { playerNames, roster, unchanged: (entryId): DiffOp => ({ op: "CHARACTER_UNCHANGED", entry_id: entryId }) });
          addCharacterNowTallies(passCharacterNow.tallies, result.tallies);
          passCharacterNow.notes.push(...result.notes);
          passCharacterNow.listProposals.push(...result.listProposals);
          // Knower lists in the scene names (a re-normalized batch is already canonical, so nothing is counted twice).
          const knowers = canonicalKnowerOps(result.ops, roster);
          totals.knowerNamesCanonicalized += knowers.rewritten;
          return knowers.ops;
        };
        ops = normalizeCharacters(ops);
        // Coverage contract (the tracker's validateTrackerDelta discipline, adapted):
        // every appeared character entry must be explicitly accounted for. One SCOPED
        // follow-up call rather than a whole-output reject — the diff's ops are
        // independent per-entry writes, and discarding good CREATEs because one
        // character went unmentioned would trade a stale entry for lost canon.
        // Residual gaps end in a loud system_event, never silence.
        const requiredIds = appearedFull.map(e => e.id);
        // A DISABLE the diff may not apply is held at apply and covers nothing.
        const diffMayDisable = (id: string) => { const e = entryById.get(id); return !!e && workerDisableRefusal(e, "rolling_diff") === null; };
        let uncovered = parseSuspect ? [] : findUncoveredCharacterIds(ops, requiredIds, diffMayDisable);
        if (uncovered.length > 0) {
          totals.coverageRetried = true;
          const followUpPrompt = renderCoverageFollowUpPrompt(renderFullEntries(shownInFull(uncovered)), recentTurns);
          let followText = "";
          try {
            followText = await callModel("rolling-diff coverage follow-up", `rolling-diff-coverage-${run.id}${tag}`, ROLLING_DIFF_SYSTEM, followUpPrompt);
          } catch (err) {
            if (isAbort(err)) throw err;
            // Best-effort: a dead follow-up lands in the residue warning below.
          }
          const followOps = scopedFollowUpOps(this.parseOps(followText) ?? [], new Set(uncovered), (id) => entryById.get(id)?.name);
          ops = normalizeCharacters([...ops, ...followOps]);
          uncovered = findUncoveredCharacterIds(ops, requiredIds, diffMayDisable);
        }
        const uncoveredNames = uncovered.map(id => entryById.get(id)?.name ?? id);
        if (uncovered.length > 0) {
          recordSystemEvent({
            userId: run.userId, source: "rolling_diff", severity: "warn",
            campaignId: run.campaignId, sessionId: run.sessionId,
            message: `rolling diff left ${uncovered.length} appeared character entr${uncovered.length === 1 ? "y" : "ies"} unaccounted for after a retry: ${uncoveredNames.join(", ")} — their CURRENT STATE may be stale`,
            details: { entryIds: uncovered },
          });
        }
        // The appeared characters past the main call's slots, one overflow call per batch. The main call saw them
        // only as summaries, so its operations on them give way to the overflow call's.
        const overflowIds: string[] = [];
        const overflowPeople: AppearedPerson[] = [];
        let overflowUncovered: string[] = [];
        let deferredIds: string[] = [];
        let deferredNames: string[] = [];
        if (!parseSuspect) {
          for (const [batchIndex, batchPeople] of coveragePlan.overflow.entries()) {
            overflowCallsLeft--;
            const batch = batchPeople.flatMap((p) => p.entryIds);
            const inBatch = new Set(batch);
            let batchText = "";
            try {
              batchText = await callModel("rolling-diff overflow coverage", `rolling-diff-overflow-${run.id}${tag}-${batchIndex + 1}`, ROLLING_DIFF_SYSTEM, renderOverflowPrompt(renderFullEntries(shownInFull(batch)), recentTurns));
            } catch (err) {
              if (isAbort(err)) throw err;
              // A dead overflow call leaves its characters unaccounted for, reported below.
            }
            const batchOps = scopedFollowUpOps(this.parseOps(batchText) ?? [], inBatch, (id) => entryById.get(id)?.name);
            // The main call's own operations on these characters, Records companions included, were written from
            // summaries.
            const mainOnBatch = new Set(scopedFollowUpOps(ops, inBatch, (id) => entryById.get(id)?.name));
            for (let i = ops.length - 1; i >= 0; i--) if (mainOnBatch.has(ops[i]!)) ops.splice(i, 1);
            ops.push(...batchOps);
            overflowIds.push(...batch);
            overflowPeople.push(...batchPeople);
          }
          ops = normalizeCharacters(ops);
          overflowUncovered = findUncoveredCharacterIds(ops, overflowIds, diffMayDisable);
          if (overflowUncovered.length > 0) {
            recordSystemEvent({
              userId: run.userId, source: "rolling_diff", severity: "warn",
              campaignId: run.campaignId, sessionId: run.sessionId,
              message: `rolling diff's overflow calls left ${overflowUncovered.length} appeared character entr${overflowUncovered.length === 1 ? "y" : "ies"} unaccounted for: ${overflowUncovered.map((id) => entryById.get(id)?.name ?? id).join(", ")}; their CURRENT STATE may be stale`,
              details: { runId: run.id, pass: passIndex + 1, entryIds: overflowUncovered },
            });
          }
          deferredIds = coveragePlan.deferred.flatMap((p) => p.entryIds);
          deferredNames = coveragePlan.deferred.map((p) => entryById.get(p.entryIds[0]!)?.name ?? p.entryIds[0]!);
          if (deferredNames.length > 0) {
            recordSystemEvent({
              userId: run.userId, source: "rolling_diff", severity: "info",
              campaignId: run.campaignId, sessionId: run.sessionId,
              message: `rolling diff showed ${people.length - deferredNames.length} of the ${people.length} characters these turns named in full; the ${deferredNames.length} named least were past this run's overflow budget: ${deferredNames.join(", ")}`,
              details: { runId: run.id, pass: passIndex + 1, entryIds: deferredIds, overflowCallsLeft },
            });
          }
        }
        // Every full replacement must be authored against the complete source.
        // Preserve the initial source version: an owner edit during this follow-up
        // must hold the candidate, never get folded into an older proposal blindly.
        const fullIds = new Set([...appearedIds, ...overflowIds, ...touchedWorld.map((e) => e.id), ...staleBatchIds, ...existingEntries.filter((e) => e.content.length <= 120).map((e) => e.id)]);
        // Blind UPDATEs (targets the model saw only as a snippet) are re-authored
        // against the full source, one call each, in op order; at most
        // BLIND_REAUTHOR_MAX_PER_RUN per run, across its passes (a run with
        // many blind UPDATEs used to make one sequential 30-minute-deadline call
        // per op). The rest are held through the same event, existing canon
        // untouched.
        const blindIndices = ops.flatMap((op, index) => (op.op === "UPDATE" && op.entry_id && !fullIds.has(op.entry_id)
          // Not an enabled entry of this campaign (missing, foreign, disabled):
          // there is no source to re-author against, and applyOps holds the op
          // with its own reason. It used to be reported here as "without
          // a valid full-source revision".
          && entryById.has(op.entry_id) ? [index] : []));
        const heldBlind: string[] = [];
        const heldBlindPastBudget: string[] = [];
        const dropIndices = new Set<number>();
        for (const index of blindIndices) {
          const op = ops[index]!;
          if (blindReauthorsLeft <= 0) { heldBlindPastBudget.push(op.entry_id!); dropIndices.add(index); continue; }
          blindReauthorsLeft--;
          const source = entryById.get(op.entry_id!)!;
          let replacement: DiffOp | undefined;
          try {
            const text = await callModel("rolling-diff full-source authoring", `rolling-diff-full-source-${run.id}${tag}-${source.id}`, ROLLING_DIFF_SYSTEM,
              `Re-author this proposed UPDATE using the FULL source below. Preserve every still-true fact. Output one UPDATE for this exact entry_id, or NOOP when no correction is justified.\n<proposal>${JSON.stringify(op)}</proposal>\n<full_source id="${source.id}">\n${source.content}\n</full_source>\n<recent_turns>\n${recentTurns}\n</recent_turns>`);
            const candidates = this.parseOps(text);
            replacement = candidates?.find((candidate) => candidate.op === "UPDATE" && candidate.entry_id === source.id && typeof candidate.content === "string" && candidate.content.trim());
            if (!replacement && candidates?.some((candidate) => candidate.op === "NOOP")) { dropIndices.add(index); continue; }
          } catch (error) {
            if (isAbort(error)) throw error;
          }
          if (replacement) ops[index] = replacement;
          else { heldBlind.push(op.entry_id!); dropIndices.add(index); }
        }
        for (const index of [...dropIndices].sort((a, b) => b - a)) ops.splice(index, 1);
        ops = normalizeCharacters(ops);
        if (heldBlind.length + heldBlindPastBudget.length > 0) {
          const total = heldBlind.length + heldBlindPastBudget.length;
          const parts = [
            ...(heldBlind.length > 0 ? [`${heldBlind.length} without a valid full-source revision`] : []),
            ...(heldBlindPastBudget.length > 0 ? [`${heldBlindPastBudget.length} past this run's budget of ${BLIND_REAUTHOR_MAX_PER_RUN} full-source re-authors`] : []),
          ];
          recordSystemEvent({ userId: run.userId, source: "rolling_diff", severity: "warn", campaignId: run.campaignId, sessionId: run.sessionId,
            message: `rolling diff held ${total} UPDATE(s) (${parts.join("; ")}) — existing canon preserved`,
            details: { entryIds: [...heldBlind, ...heldBlindPastBudget], invalid: heldBlind, pastBudget: heldBlindPastBudget, reauthorBudget: BLIND_REAUTHOR_MAX_PER_RUN } });
        }
        // A core's section about the player character follows the story (coreRelationship.ts): one call asks about the
        // cores of the characters these turns touched whose section still reads as a first meeting, when the turns
        // put the character in a scene with the player character. What it rewrites goes through the stages below.
        if (!parseSuspect && relationshipLeft > 0) {
          const players = new Set(playerNames.map((n) => characterPersonKey(n)));
          const cores = people.flatMap((p) => {
            const own = p.entryIds.map((id) => entryById.get(id)).filter((e): e is NonNullable<typeof e> => !!e && e.tag?.trim() === "characters" && !isNowEntry(e));
            const core = own.find((e) => characterBaseName(e.name) === e.name.trim()) ?? own[0];
            if (!core || players.has(characterPersonKey(core.name))) return [];
            // The cap of the core's role and form: 6,000 beside a Now entry, 12,000 for a character still in one entry.
            const form = forms.get(characterPersonKey(core.name)) ?? "new";
            return [{ id: core.id, name: core.name, content: core.content, names: [characterBaseName(core.name), ...parseStoredKeys(core.keys)], cap: characterEntryCap(core, form) }];
          });
          const relationship = await checkCoreRelationships({
            ops, cores, rows: passRows, playerNames, recentTurns, limit: relationshipLeft,
            ask: (prompt) => callModel("rolling-diff core relationship", `rolling-diff-relationship-${run.id}${tag}`, ROLLING_DIFF_SYSTEM, prompt),
            parseOps: (text) => this.parseOps(text), isAbort, tallies: totals.coreRelationship,
          });
          if (relationship.outcomes.length > 0) {
            relationshipLeft -= relationship.outcomes.length;
            ops = normalizeCharacters(relationship.ops);
            totals.coreRelationshipOutcomes.push(...relationship.outcomes);
            const rewritten = relationship.outcomes.filter((o) => o.outcome === "rewritten");
            const left = relationship.outcomes.filter((o) => o.outcome !== "rewritten");
            recordSystemEvent({ userId: run.userId, source: "rolling_diff", severity: "info", campaignId: run.campaignId, sessionId: run.sessionId,
              message: `rolling diff asked about ${relationship.outcomes.length} core${relationship.outcomes.length === 1 ? "" : "s"} whose section about the player character still read as a first meeting: ${rewritten.length} rewritten${rewritten.length > 0 ? ` (${rewritten.map((o) => o.name).join(", ")})` : ""}${left.length > 0 ? `; left as written: ${left.map((o) => `${o.name} (${o.outcome}: ${o.reason ?? ""})`).join("; ")}` : ""}`,
              details: { runId: run.id, pass: passIndex + 1, outcomes: relationship.outcomes } });
          }
        }
        // Size governor (see sizeGovernorTarget and governOversizeOp): the first
        // SIZE_GOVERNOR_MAX_ENTRIES oversize ops of the run, the largest overshoot
        // first, are re-authored, SIZE_GOVERNOR_CONCURRENCY at a time; every op past
        // that budget is applied as written and named in the same warn.
        // A characters op is measured against its own entry's cap: a core and its Now entry share 12,000 characters.
        const characterCaps = characterOpCaps(ops, existingEntries);
        const oversizeAll = findOversizeOps(ops, (id) => entryById.get(id)?.tag, (id) => Boolean(entryById.get(id)?.isConstant), characterCaps)
          .sort((a, b) => (b.length - b.cap) - (a.length - a.cap) || a.index - b.index);
        const oversize = oversizeAll.slice(0, Math.max(0, sizeEntriesLeft));
        sizeEntriesLeft -= oversize.length;
        const opLabel = (op: DiffOp) => op.op === "CREATE" ? `CREATE "${op.name ?? "(unnamed)"}"` : `UPDATE ${op.entry_id} ("${entryById.get(op.entry_id!)?.name ?? op.entry_id}")`;
        // Labelled before the re-authors run: a re-author replaces only its own
        // index and appends companions, so these indices stay valid, but the label
        // must describe the op as the model first wrote it.
        const pastBudget = oversizeAll.slice(oversize.length).map((item) => `${opLabel(ops[item.index]!)} ${item.length} chars (cap ${item.cap})`);
        const outcomes = await mapWithConcurrency(oversize, SIZE_GOVERNOR_CONCURRENCY, (item) => governOversizeOp(ops[item.index]!, item, opLabel(ops[item.index]!), async (suffix, prompt) => {
          totals.sizeGovernor.calls++;
          const text = await callModel("rolling-diff size-governor follow-up", `rolling-diff-size-governor-${run.id}${tag}-${item.index}${suffix}`, ROLLING_DIFF_SYSTEM, prompt);
          return this.parseOps(text);
        }, isAbort));
        const shortened: string[] = [];
        const asWritten: string[] = [];
        // Applied in op order, so companions land in the same order whichever call finished first.
        for (const outcome of [...outcomes].sort((a, b) => a.item.index - b.item.index)) {
          const { item, label } = outcome;
          this.logger.info({ runId: run.id, entry: label, result: outcome.result, original: item.length, cap: item.cap, attempts: outcome.attempts }, "rolling diff size governor");
          if (outcome.result === "as-written") {
            totals.sizeGovernor.asWritten++;
            asWritten.push(`${label} ${item.length} chars (cap ${item.cap}): ${outcome.attempts.map((a) => a.problem ?? `${a.length} chars`).join("; then ")}`);
            continue;
          }
          const original = ops[item.index]!;
          const carried = carryGovernorKnowers(original, outcome.replacement, outcome.companions, original.entry_id ? normalizeKnownBy(parseKnownByColumn(entryById.get(original.entry_id)?.knownBy)).knownBy : null);
          ops[item.index] = carried.replacement;
          ops.push(...carried.companions);
          if (outcome.result === "shortened") {
            totals.sizeGovernor.shortened++;
            shortened.push(`${label} ${item.length} → ${outcome.replacement.content!.length} chars (cap ${item.cap})`);
          } else if (outcome.tries === 1) totals.sizeGovernor.fitFirstTry++;
          else totals.sizeGovernor.fitSecondTry++;
        }
        totals.sizeGovernor.entries += oversize.length;
        totals.sizeGovernor.pastBudget += pastBudget.length;
        if (shortened.length + asWritten.length + pastBudget.length > 0) {
          const total = shortened.length + asWritten.length + pastBudget.length;
          const parts = [
            ...(shortened.length > 0 ? [`${shortened.length} shortened but still over after two re-authors`] : []),
            ...(asWritten.length > 0 ? [`${asWritten.length} as written, with no usable re-author in two tries`] : []),
            ...(pastBudget.length > 0 ? [`${pastBudget.length} past this run's budget of ${SIZE_GOVERNOR_MAX_ENTRIES} re-authored entries`] : []),
          ];
          const them = total === 1 ? "it" : "them";
          recordSystemEvent({ userId: run.userId, source: "rolling_diff", severity: "warn", campaignId: run.campaignId, sessionId: run.sessionId,
            message: `rolling diff size governor: ${total} entr${total === 1 ? "y was" : "ies were"} saved over the cap (${parts.join("; ")}). The next rolling diff that rewrites ${them} tries again; until then ${them} can be shortened by hand in the lorebook.`,
            details: { stillOversize: [...shortened, ...asWritten, ...pastBudget], shortened, asWritten, pastBudget, entryBudget: SIZE_GOVERNOR_MAX_ENTRIES } });
        }
        // An entry's Records companions in this pass, by the name its records carry ("Mara — Docks Records"; a Now entry's
        // are named after the character). The carry and the knower check both read them.
        const recordsOf = (source: { name: string; tag: string | null }) => {
          const forms = new Set([...ownerNameForms(source.name), ...(isNowEntry(source) ? ownerNameForms(characterBaseName(source.name)) : [])]);
          return ops.filter((op) => {
            const owner = op.op === "CREATE" && typeof op.name === "string" ? recordsOwner(op.name) ?? partCore(op.name) : null;
            return owner !== null && ownerNameForms(owner).some((form) => forms.has(form));
          });
        };
        // CURRENT STATE carry (see currentStateCarry.ts): every detail of a character's previous CURRENT STATE is
        // still somewhere in this pass's output, is settled by one carry call, or is added to its entry word for word.
        // It runs after the size governor so that it judges what will be saved; what it adds can leave an entry over
        // the cap, and the next rewrite of that entry relocates it.
        const carry = await carryCurrentState({
          ops,
          sourceOf: (id) => entryById.get(id),
          companionsOf: (source) => recordsOf(source).filter((op) => typeof op.name === "string" && recordsOwner(op.name) !== null),
          recentTurns,
          ask: (prompt) => callModel("rolling-diff carry check", `rolling-diff-carry-${run.id}${tag}`, CARRY_SYSTEM, prompt),
          isAbort,
          tallies: totals.currentStateCarry,
        });
        ops = carry.ops;
        if (carry.appended.length > 0) {
          const count = carry.appended.reduce((sum, a) => sum + a.details.length, 0);
          recordSystemEvent({ userId: run.userId, source: "rolling_diff", severity: "warn", campaignId: run.campaignId, sessionId: run.sessionId,
            message: `rolling diff CURRENT STATE carry: ${count} detail${count === 1 ? "" : "s"} of the previous CURRENT STATE of ${carry.appended.map((a) => a.name).join(", ")} ${count === 1 ? "was" : "were"} left out of the rewrite with no usable answer from the carry call${carry.callProblem ? ` (${carry.callProblem})` : ""}, so ${count === 1 ? "it was" : "they were"} added word for word under a HISTORICAL heading. The next rewrite can fold ${count === 1 ? "it" : "them"} into CURRENT STATE or a dated change.`,
            details: { runId: run.id, pass: passIndex + 1, appended: carry.appended, callProblem: carry.callProblem } });
        }
        // Knower check (see knowerCheck.ts): one call that reads the turns answers for the pass's new sentences that read
        // as private and for the markers it dropped or reworded, in entries every character present reads. It runs after
        // the carry so that it judges what will be saved; what it adds can leave an entry over the cap, and the next
        // rewrite of that entry relocates it.
        const knowerBook = knowerNameBook(existingEntries.map((e) => ({ id: e.id, name: e.name, tag: e.tag, isEnabled: e.isEnabled === 1, keys: parseStoredKeys(e.keys) })), roster, playerNames).names;
        // A Now entry keeps its core's knower list (characterNowWrites.ts, rule g): what the size governor and the
        // carry wrote is held to it first, and every new sentence of an entry whose writer proposed a list is asked
        // about, since the writer judged its text private.
        ops = normalizeCharacters(ops);
        // The proposals of the operations that reach the check, the last one for each entry: a stage that set an op
        // aside (the overflow calls, the blind re-authors) takes its proposal with it.
        const writerLists = [...new Map(passCharacterNow.listProposals
          .filter((w) => ops.some((op) => (w.entryId !== undefined ? op.op === "UPDATE" && op.entry_id === w.entryId : op.op === "CREATE" && op.name === w.name)))
          .map((w) => [w.entryId ?? `create:${w.name}`, w])).values()];
        const knowers = await checkKnowers({
          ops,
          writerLists,
          sourceOf: (id) => { const e = entryById.get(id); return e ? { id: e.id, name: e.name, tag: e.tag, content: e.content, knownBy: e.knownBy } : undefined; },
          companionsOf: recordsOf,
          recentTurns,
          bookNames: knowerBook,
          ask: (prompt) => callModel("rolling-diff knower check", `rolling-diff-knowers-${run.id}${tag}`, KNOWER_CHECK_SYSTEM, prompt),
          isAbort,
          tallies: totals.knowerCheck,
        });
        ops = knowers.ops;
        if (knowers.unanswered.length > 0) {
          totals.knowerUnanswered.push(...knowers.unanswered);
          recordSystemEvent({ userId: run.userId, source: "rolling_diff", severity: "warn", campaignId: run.campaignId, sessionId: run.sessionId,
            message: "rolling diff knower check could not settle every sentence it asked about; the run's details (knowerCheck) name each with what was done",
            details: { runId: run.id, pass: passIndex + 1, unanswered: knowers.unanswered.slice(0, 20), callProblem: knowers.callProblem } });
        }
        // The size governor's re-authors, the carry and the knower check wrote after the batch was last normalized: one
        // more pass holds what they wrote to the rule (a re-authored Now entry's keys included) before the synonyms and
        // the write.
        ops = normalizeCharacters(ops);
        if (passCharacterNow.tallies.split + passCharacterNow.tallies.moved + passCharacterNow.tallies.held > 0) {
          // A writer that puts present tense in a core, or a Now entry where none may stand, is drifting from its prompt.
          recordSystemEvent({ userId: run.userId, source: "rolling_diff", severity: "warn", campaignId: run.campaignId, sessionId: run.sessionId,
            message: "rolling diff wrote a character's present tense outside the Now entry rule; the server moved it to the Now entry or held it, and the run's details (characterNow) keep every change and its text",
            details: { runId: run.id, pass: passIndex + 1, ...passCharacterNow.tallies, notes: passCharacterNow.notes } });
        }
        if (passCharacterNow.tallies.knowersKept > 0) {
          // The writers used to set and clear whole Now entries' lists from run to run; the rule now keeps the core's.
          recordSystemEvent({ userId: run.userId, source: "rolling_diff", severity: "info", campaignId: run.campaignId, sessionId: run.sessionId,
            message: `rolling diff proposed a knower list the character rule replaced ${passCharacterNow.tallies.knowersKept} time${passCharacterNow.tallies.knowersKept === 1 ? "" : "s"} (a Now entry or a character's Records companion keeps its own list, or takes its core's); the run's details (characterNow) name each, and a proposal that named people had the knower check ask about the entry's new sentences`,
            details: { runId: run.id, pass: passIndex + 1, knowersKept: passCharacterNow.tallies.knowersKept, notes: passCharacterNow.notes.filter((n) => n.rule === "knowers") } });
        }
        addCharacterNowTallies(totals.characterNow.tallies, passCharacterNow.tallies);
        totals.characterNow.notes.push(...passCharacterNow.notes);
        const sourceVersions = new Map(existingEntries.map((entry) => [entry.id, canonSourceVersion(entry)]));
        // Heartbeat before the synonym phase and (below) before the re-embed:
        // the last beat used to be the one before the main call, so a
        // long diff (main 25 min + synonyms + embed) could cross the 60-min stale
        // sweep while still running.
        this.runs.heartbeat(run.id);
        const synonymFailures = await this.expandSynonymKeys(runtime, modelId, workerEffort, speed, ops, run.userId, signal, () => this.runs.heartbeat(run.id), keyCaps, addUsage);
        if (synonymFailures.length > 0) {
          recordSystemEvent({ userId: run.userId, source: "rolling_diff", severity: "warn", campaignId: run.campaignId, sessionId: run.sessionId ?? null,
            message: `rolling diff: the synonym-key call gave no usable keys for ${synonymFailures.length} entr${synonymFailures.length === 1 ? "y" : "ies"}; their keys are left as written`,
            details: { runId: run.id, entries: synonymFailures.slice(0, 40) } });
        }
        // Honor a Cancel that landed during the synonym phase: the
        // lorebook must not be mutated under a run the UI already shows as
        // canceled — markCompleted would then no-op against the canceled row and
        // the writes would be invisible to the run history.
        if (signal?.aborted) throw new DOMException("rolling diff canceled before apply", "AbortError");

        totals.ops += ops.length;
        totals.heldBlind.push(...heldBlind);
        totals.heldBlindPastBudget.push(...heldBlindPastBudget);
        // The coverage tallies count characters: a character shown with a core and a Now entry is one, accounted for
        // when every entry shown is. The names are of the entries left unaccounted for.
        const shownPeople = [...coveragePlan.main, ...overflowPeople];
        const unaccounted = new Set([...uncovered, ...overflowUncovered]);
        totals.required += shownPeople.length;
        if (!parseSuspect) totals.uncovered += shownPeople.filter((p) => p.entryIds.some((id) => unaccounted.has(id))).length;
        totals.uncoveredNames.push(...uncoveredNames, ...overflowUncovered.map((id) => entryById.get(id)?.name ?? id));
        totals.overflowShown += overflowPeople.length;
        totals.deferredNames.push(...deferredNames);
        totals.worldShown += touchedWorld.length;
        const passRecord: DiffPassRecord = { fromSortOrder: passRows[0]!.sortOrder, throughSortOrder: passRows[passRows.length - 1]!.sortOrder, messages: passRows.length, chars: recentTurns.length, ops: ops.length, applied: 0 };
        // Terminal status commits WITH the canon: the
        // completed row and the writes are one transaction, so a cancel that
        // lands after the check above (the API marks the row canceled directly
        // in the split topology; the watcher aborts the signal up to 250 ms
        // later) rolls the writes back instead of leaving live canon under a
        // row that reads "canceled", and an unclean stop can only leave
        // nothing-written + running (requeued and redone) or everything-written
        // + completed (never requeued) — no replay of applied ops. An earlier
        // pass commits its writes with its progress marker instead, so
        // a requeued run continues after the last committed pass rather than
        // replaying it. The re-embed below is best-effort and runs after the
        // commit. Don't rotate the stale-review batch on a parse failure —
        // that silently pushes up to 100 never-reviewed entries to the back of
        // the queue.
        const doneAt = new Date().toISOString();
        // The scene-wide measure reads the transcript before the write transaction opens rather than inside it.
        if (ops.some((op) => op.op === "CREATE" || (op.op === "UPDATE" && Array.isArray(op.keys) && op.keys.length > 0))) sceneWide.prepare();
        const { toEmbed, held: passHeld } = this.applyOps(run.userId, run.campaignId, run.sessionId ?? null, playerNames, ops, sourceVersions, assertSource, keyCaps, (result) => {
          passRecord.applied = result.applied;
          const coverage = { coveredFromSortOrder, coveredThroughSortOrder: passRecord.throughSortOrder, coveredReadAt: readAt, spanMode: span.mode, passes: [...earlierPasses, ...committed, passRecord] };
          if (!isLast) {
            // A cancel that landed during this pass rolls its writes back here.
            this.recordPassProgress(run, details, { ...coverage, usage: { modelId, inputTokens: usageTally.inputTokens, outputTokens: usageTally.outputTokens } });
            return;
          }
          if (staleBatchIds.length > 0 && !parseSuspect) this.lorebook.touchLastReviewedAt(run.userId, staleBatchIds);
          const applied = totals.applied + result.applied;
          const held = [...totals.held, ...result.held];
          const coverageNote = totals.required > 0 && !totals.parseSuspect
            ? `; character coverage ${totals.required - totals.uncovered}/${totals.required}${totals.uncovered > 0 ? ` (unaccounted: ${totals.uncoveredNames.join(", ")})` : ""}${totals.deferredNames.length > 0 ? `; ${totals.deferredNames.length} more named, not shown in full` : ""}`
            : "";
          const passNote = passes.length > 1 ? ` in ${passes.length} passes` : "";
          const sceneWideKeys = sceneWide.summary();
          const completed = this.runs.markCompleted(run.id, doneAt, `Applied ${applied} operations${passNote}${coverageNote}`, JSON.stringify({
            ops: totals.ops, applied, conflicts: held.map((h) => h.entryId), held,
            heldBlind: [...totals.heldBlind, ...totals.heldBlindPastBudget], heldBlindPastBudget: totals.heldBlindPastBudget,
            ...(keyCaps.list().length > 0 ? { keyCaps: keyCaps.list() } : {}),
            ...(sceneWideKeys ? { sceneWideKeys } : {}),
            parseSuspect: totals.parseSuspect, reasked: totals.reasked,
            characterCoverage: {
              required: totals.required, uncovered: totals.uncovered, retried: totals.coverageRetried,
              ...(totals.overflowShown > 0 ? { overflow: totals.overflowShown } : {}),
              ...(totals.deferredNames.length > 0 ? { deferred: totals.deferredNames } : {}),
            },
            ...(totals.worldShown > 0 ? { worldEntriesShown: totals.worldShown } : {}),
            ...(totals.sizeGovernor.entries + totals.sizeGovernor.pastBudget > 0 ? { sizeGovernor: totals.sizeGovernor } : {}),
            ...(totals.currentStateCarry.entries > 0 ? { currentStateCarry: totals.currentStateCarry } : {}),
            ...(characterNowChanged(totals.characterNow.tallies) ? { characterNow: { ...totals.characterNow.tallies, notes: totals.characterNow.notes } } : {}),
            ...(totals.knowerNamesCanonicalized > 0 ? { knowerNamesCanonicalized: totals.knowerNamesCanonicalized } : {}),
            ...(totals.knowerCheck.entries + totals.knowerCheck.restored > 0 ? { knowerCheck: { ...totals.knowerCheck, ...(totals.knowerUnanswered.length > 0 ? { unanswered: totals.knowerUnanswered.slice(0, 40) } : {}) } } : {}),
            ...(totals.coreRelationship.candidates > 0 ? { coreRelationship: { ...totals.coreRelationship, outcomes: totals.coreRelationshipOutcomes.slice(0, 20) } } : {}),
            usage: { modelId, inputTokens: usageTally.inputTokens, outputTokens: usageTally.outputTokens },
            ...coverage,
          }));
          if (!completed) throw new DOMException("rolling diff canceled before its writes committed", "AbortError");
          this.runs.updateRun(run.id, { approvedAt: doneAt });
        }, sceneWide);
        committed.push(passRecord);
        totals.applied += passRecord.applied;
        totals.held.push(...passHeld);
        if (toEmbed.length) {
          this.runs.heartbeat(run.id);
          await withTimeout(this.embedding.indexEntries(toEmbed, embedModelId), WORKER_LLM_DEADLINE_MS, "rolling-diff re-embed")
            .catch((err) => {
              // The hung-embed (withTimeout) path is not covered by
              // indexEntries' own provider-error events.
              this.logger.warn({ runId: run.id, count: toEmbed.length, err }, "rolling-diff re-embed failed/timed out — vectors stale until backfill");
              recordSystemEvent({
                userId: run.userId, source: "rolling_diff", severity: "warn",
                campaignId: run.campaignId, sessionId: run.sessionId,
                message: `rolling-diff re-embed failed or timed out for ${toEmbed.length} rewritten entr${toEmbed.length === 1 ? "y" : "ies"} — vectors stale until backfill`,
                details: { runId: run.id, count: toEmbed.length, entryIds: toEmbed.map((e) => e.id), error: err instanceof Error ? err.message : String(err) },
              });
            });
        }
      }
      this.logger.info({ runId: run.id, applied: totals.applied, held: totals.held.length, passes: passes.length }, "rolling diff completed");
    } catch (error) {
      const aborted = signal?.aborted || (error instanceof Error && error.name === "AbortError");
      // Abort ⇒ cancel (not fail). The guarded transitions mean even if the
      // run was already canceled by the watcher, markCanceled is a safe no-op.
      if (aborted) this.runs.markCanceled(run.id, new Date().toISOString(), "pipeline run canceled", null);
      else this.runs.markFailed(run.id, new Date().toISOString(), error instanceof Error ? error.message : "rolling diff failed", null);
      // The calls made before the run ended are spent either way: their usage joins the run's details.
      if (usageTally.modelId && usageTally.inputTokens + usageTally.outputTokens > 0) this.recordEndedRunUsage(run, usageTally);
      if (committed.length > 0) {
        recordSystemEvent({
          userId: run.userId, source: "rolling_diff", severity: "info", campaignId: run.campaignId, sessionId: run.sessionId ?? null,
          message: `rolling diff ${aborted ? "was canceled" : "failed"} after ${committed.length} of ${passCount} passes had committed; their writes stand, and the next rolling diff continues after them`,
          details: { runId: run.id, passes: committed },
        });
      }
    }
  }

  /** The usage of a run that failed or was canceled, merged into the details its row keeps. */
  private recordEndedRunUsage(run: { id: string; userId: string }, usage: { modelId: string | null; inputTokens: number; outputTokens: number }): void {
    try {
      const row = this.runs.findById(run.userId, run.id);
      if (!row || row.status === "running" || row.status === "queued" || row.status === "completed") return;
      let details: Record<string, unknown> = {};
      try { const parsed: unknown = JSON.parse(row.detailsJson ?? "{}"); if (parsed && typeof parsed === "object") details = parsed as Record<string, unknown>; } catch { /* unreadable details are replaced by the usage alone */ }
      this.runs.updateRun(run.id, { detailsJson: JSON.stringify({ ...details, usage: { modelId: usage.modelId, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } }) });
    } catch (err) {
      this.logger.warn({ runId: run.id, err }, "rolling diff: could not record the usage of an ended run");
    }
  }

  /** An intermediate pass's progress marker, written in the pass's
   *  write transaction. A row that is no longer running (the owner canceled it)
   *  aborts the transaction, so the pass's writes roll back with it. */
  private recordPassProgress(run: { id: string; userId: string }, original: RollingDiffRunDetails, coverage: Record<string, unknown>): void {
    const row = this.runs.findById(run.userId, run.id);
    if (!row || row.status !== "running") throw new DOMException("rolling diff canceled between passes", "AbortError");
    this.runs.updateRun(run.id, { detailsJson: JSON.stringify({ ...original, ...coverage }), updatedAt: new Date().toISOString() });
  }

  /** `speed`: the OpenAI fast-mode resolution for this run's model;
   *  every call of the run, not only the main and coverage calls, honors the
   *  Engine dial the provider contract promises for "every pipeline worker". */
  private async expandSynonymKeys(runtime: ChatRuntime, modelId: string, workerEffort: ReturnType<typeof workerEffortFor>, speed: "fast" | undefined, ops: DiffOp[], userId: string, signal?: AbortSignal, heartbeat?: () => void, keyCaps?: KeyCapNotes, onUsage?: (usage: { inputTokens?: number | null; outputTokens?: number | null }) => void): Promise<string[]> {
    const failed: string[] = [];
    const targets: { op: DiffOp; name: string; label: string; content: string; existingKeys: string[] }[] = [];
    // A character's Now entry keeps its core's keys and never takes synonyms: keyed on the words of its present tense,
    // it would fire outside the scenes its character is in.
    for (const op of ops) {
      if (op.op === "CREATE" && op.name && op.content) {
        if (sanitizeCreateTag(op.tag).tag === "characters" && isNowEntryName(op.name)) continue;
        targets.push({ op, name: op.name, label: op.name, content: op.content, existingKeys: normalizeKeyList(op.keys, { max: Number.MAX_SAFE_INTEGER }).keys });
      } else if (op.op === "UPDATE" && op.entry_id && op.content) {
        const existing = this.lorebook.findById(userId, op.entry_id);
        if (!existing || isNowEntry(existing)) continue;
        targets.push({ op, name: existing.name, label: `${existing.name} (${op.entry_id})`, content: op.content, existingKeys: parseStoredKeys(existing.keys) });
      }
    }
    if (targets.length === 0) return failed;

    await Promise.all(targets.map(async ({ op, name, label, content, existingKeys }) => {
      try {
        const prompt = `For the lorebook entry below, generate 5-10 additional keywords that someone might use to reference this content. Include: synonyms, alternate phrasings, related terms, common vocabulary variants. EXCLUDE any word already in the existing keys list. Keep keys short (1-3 words each). Output JSON only: {"keys": ["word1", "word2", ...]}.\n\n<entry_name>${name}</entry_name>\n<existing_keys>${existingKeys.join(", ") || "(none)"}</existing_keys>\n<content_excerpt>${content.slice(0, 400)}</content_excerpt>`;
        let responseText = "";
        heartbeat?.();
        await withDeadline(WORKER_LLM_DEADLINE_MS, "synonym-keys call", (dl) => withRetry(() => runtime.streamChat({
          modelId,
          systemPrompt: "You are a retrieval-keyword generator. Output JSON only, no prose.",
          messages: [{ role: "user", content: prompt, attachments: [] }],
          temperature: 0.3,
          thinkingMode: workerThinkingModeFor(modelId, workerEffort),
          thinkingBudget: null,
          effort: workerEffort,
          cacheTtl: "off",
          speed,
          requestId: `synonym-keys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          signal: dl,
        }, {
          onStart: () => {},
          onDelta: (delta) => { responseText += delta; },
          onReset: () => { responseText = ""; },
          onThinkingDelta: () => {},
          onComplete: (result) => onUsage?.(result.usage),
        }), () => { responseText = ""; }, signal), signal);
        const parsed = parseFirstJson<{ keys?: unknown }>(responseText, "{");
        if (!parsed || !Array.isArray(parsed.keys)) { failed.push(`${label}: the reply held no keys list`); return; }
        const merged = mergeSynonymKeysDetailed(existingKeys, parsed.keys);
        keyCaps?.noteMerge(label, merged);
        if (merged.added.length > 0) op.keys = merged.keys;
      } catch (err) {
        // A run-cancel must propagate: the main call and the
        // coverage follow-up already do; only a genuine synonym-call failure
        // is graceful (keys left unchanged).
        if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
        failed.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }));
    return failed;
  }

  // Returns null when no JSON array could be extracted/parsed (a real parse
  // failure), vs [] when the model legitimately returned an empty array.
  private parseOps(text: string): DiffOp[] | null {
    const parsed = parseFirstJson<unknown>(text, "[");
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((op: any) => op && typeof op.op === "string");
  }

  /** `onApplied` runs INSIDE the write transaction after the last op:
   *  the caller records the run's terminal state there, so canon and status
   *  commit — or roll back — together. It must be synchronous and must not
   *  record system_events (those use the process's other connection).
   *  `playerNames` are the session's player-character names, which never key
   *  a Records companion or split part. `sceneWide` drops the scene-wide keys
   *  of every record (an events or archived entry) a CREATE or a key merge
   *  writes. */
  private applyOps(userId: string, campaignId: string, sessionId: string | null, playerNames: readonly string[], ops: DiffOp[], sourceVersions = new Map<string, string>(), assertSource?: () => void, keyCaps = new KeyCapNotes(), onApplied?: (result: { applied: number; held: HeldOp[] }) => void, sceneWide?: SceneWideKeyNotes): { applied: number; toEmbed: { id: string; userId: string; content: string }[]; held: HeldOp[] } {
    const now = new Date().toISOString();
    let applied = 0;
    const toEmbed: { id: string; userId: string; content: string }[] = [];
    const retagged: string[] = [];
    const held: HeldOp[] = [];
    // The keys of the entries a Records companion or split part can belong to, by the forms of their names: the
    // campaign's enabled entries and this output's own CREATEs (a split CREATE keeps its name with the first
    // part). Read once, when the first Records or part name needs it.
    let ownerIndex: Map<string, string[]> | undefined;
    const ownerKeys = (owner: string): string[] => {
      if (!ownerIndex) {
        const index = new Map<string, string[]>();
        const add = (entryName: string, keys: readonly string[]) => {
          for (const form of ownerNameForms(entryName)) index.set(form, [...(index.get(form) ?? []), ...keys]);
        };
        for (const e of this.lorebook.listEnabledForCampaign(userId, campaignId)) add(e.name, parseStoredKeys(e.keys));
        for (const o of ops) if (o.op === "CREATE" && typeof o.name === "string") add(o.name, normalizeKeyList(o.keys).keys);
        ownerIndex = index;
      }
      const index = ownerIndex;
      return [...new Set(ownerNameForms(owner).flatMap((form) => index.get(form) ?? []))];
    };
    // What links a Records companion or split part to its core: the player character's names; for a companion
    // whose owner is an entry, that entry's keys; for a part, the name and keys of the entry it was cut from.
    const linkedKeysFor = (name: string): string[] => {
      const owner = recordsOwner(name);
      const core = partCore(name);
      return [...playerNames, ...(owner ? ownerKeys(owner) : []), ...(core ? [core, ...ownerKeys(core)] : [])];
    };

    this.lorebook.transact(() => {
      assertSource?.();
      for (const op of ops) {
        if (op.op === "NOOP") continue;
        // Coverage declaration, not a write — counted by the contract, never applied.
        if (op.op === "CHARACTER_UNCHANGED") continue;
        if (op.op !== "CREATE" && op.entry_id) {
          // Each held op carries its own reason: they used to share one
          // "changed or outside this campaign" line whatever the cause.
          const live = this.lorebook.findById(userId, op.entry_id);
          // The shared DISABLE predicate: an archive trigger is
          // never disabled by the diff.
          const disableRefusal = live && (op.op === "DISABLE" || op.op === "DELETE") ? workerDisableRefusal(live, "rolling_diff") : null;
          const reason: HeldOpReason | null = !live ? "not-found"
            : live.campaignId !== campaignId ? "other-campaign"
            : live.isConstant ? "constant"
            : live.tag === "threads" ? "thread"
            : !live.isEnabled ? "disabled"
            : disableRefusal
              ?? (sourceVersions.get(op.entry_id) !== canonSourceVersion(live) ? "source-changed" : null);
          if (reason) {
            held.push({ entryId: op.entry_id, op: op.op, reason });
            continue;
          }
        }

        if (op.op === "CREATE" && op.name && op.content) {
          const id = createId();
          const tag = sanitizeCreateTag(op.tag);
          if (tag.retagged) retagged.push(`${op.name} (${op.tag})`);
          // A Records companion or a split part is keyed off its owner and never chains through
          // recursion (unlinked records, 2026-09-28) — the prompt asks for it, the code enforces it.
          const unlinked = isRecordsOrPartName(op.name);
          // One key rule for every stored list: trimmed, no empties or
          // case repeats, at most LOREBOOK_MAX_KEYS; a binding cap is noted.
          const createKeys = createKeysFor(op.name, op.keys, unlinked ? linkedKeysFor(op.name) : []);
          keyCaps.noteList(op.name, createKeys);
          // A record is never keyed on the player character or on a word every current scene contains, and a Now entry
          // never on "now" or another broad word (its synonyms are added after the batch was normalized).
          const keys = sceneWide && isRecordTag(tag.tag) ? sceneWide.filter(op.name, createKeys.keys)
            : tag.tag === "characters" && isNowEntryName(op.name) ? nowEntryKeys(createKeys.keys).keys
            : createKeys.keys;
          this.lorebook.create({
            id,
            userId,
            campaignId,
            name: op.name,
            tag: tag.tag,
            content: op.content,
            comment: null,
            keys: JSON.stringify(keys),
            keysSecondary: "[]",
            selectiveLogic: "and_any",
            scanDepth: 4,
            position: "before_main",
            insertionOrder: 100,
            probability: 100,
            isConstant: 0,
            isEnabled: 1,
            sticky: 0,
            cooldown: 0,
            delay: 0,
            excludeRecursion: unlinked ? 1 : 0,
            preventRecursion: unlinked ? 1 : 0,
            delayUntilRecursion: 0,
            tokensEstimate: estimateTokens(op.content),
            // Bounded like an editor's list: trimmed, deduplicated, names
            // and length capped; an empty list is null (common knowledge).
            knownBy: storedKnownBy(op.known_by),
            matchOptionsJson: null,
            legacySource: null,
            createdAt: now,
            updatedAt: now,
          });
          toEmbed.push({ id, userId, content: op.content });
          applied++;
        }

        if (op.op === "CONFIRM_OFFSCREEN" && op.entry_id) {
          // Witness → graduate (offscreen-flow 2026-07-17): live play showed or
          // referenced the offscreen event, so the provisional marker comes off
          // and it becomes ordinary established canon (keeps its knownBy scope).
          if (confirmOffscreenEntry(this.lorebook, userId, op.entry_id)) applied++;
          continue;
        }

        if (op.op === "UPDATE" && op.entry_id && op.content) {
          const existing = this.lorebook.findById(userId, op.entry_id);
          // Constants (the Thread Index) and tracker-owned threads entries are
          // never valid rolling-diff targets — the prompt forbids it but the
          // code must enforce it (LLM UPDATEs could desync/clobber them).
          if (existing && !existing.isConstant && existing.tag !== "threads") {
            const updates: Record<string, unknown> = {
              content: op.content,
              tokensEstimate: estimateTokens(op.content),
              updatedAt: now,
            };
            if (op.known_by !== undefined) updates.knownBy = storedKnownBy(op.known_by);
            // Keys on an UPDATE are MERGED onto the live list, never a
            // replacement: a model-supplied `keys: ["Ryn"]` used to
            // land verbatim whenever the synonym pass added nothing (failure,
            // no room, all duplicates), discarding the entry's curated keys —
            // the retrieval mechanism. The synonym pass merges too; this is the
            // chokepoint guarantee. A character's Now entry merges none: it keeps
            // its core's keys (the normalization notes and leaves off any proposed).
            if (Array.isArray(op.keys) && op.keys.length > 0 && !isNowEntry(existing)) {
              // Merged through the shared helper with the diff's growth cap of
              // 20 and the list cap; a binding cap is noted.
              const merged = mergeSynonymKeysDetailed(parseStoredKeys(existing.keys), op.keys);
              keyCaps.noteMerge(`${existing.name} (${op.entry_id})`, merged);
              // A merge never re-links a Records companion or split part to its owner or the
              // player character (2026-09-28), and never keys a record on a word every current scene contains.
              if (merged.added.length > 0) {
                const keys = isRecordsOrPartName(existing.name) ? unlinkedRecordKeys(existing.name, merged.keys, linkedKeysFor(existing.name)) : merged.keys;
                updates.keys = JSON.stringify(sceneWide && isRecordTag(existing.tag) ? sceneWide.filter(`${existing.name} (${op.entry_id})`, keys, matchOptionsOf(existing.matchOptionsJson)) : keys);
              }
            }
            this.lorebook.update(userId, op.entry_id, updates as any);
            toEmbed.push({ id: op.entry_id, userId, content: op.content });
            applied++;
          }
        }

        if ((op.op === "DELETE" || op.op === "DISABLE") && op.entry_id) {
          const target = this.lorebook.findById(userId, op.entry_id);
          if (target && !target.isConstant && target.tag !== "threads") {
            this.lorebook.update(userId, op.entry_id, { isEnabled: 0, updatedAt: now } as any);
            applied++;
          }
        }
      }
      onApplied?.({ applied, held });
    });
    if (held.length) recordSystemEvent({ userId, source: "rolling_diff", severity: "info", campaignId, sessionId,
      message: `rolling diff held ${held.length} operation(s): ${describeHeldOps(held)} — the existing entries were kept`,
      details: { entryIds: held.map((h) => h.entryId), held, byReason: countHeldByReason(held) } });
    if (retagged.length > 0) {
      // Visible, not silent: the prompt forbids these tags, so a model that
      // emits one is drifting — the entry was kept as `events`.
      recordSystemEvent({
        userId, source: "rolling_diff", severity: "info", campaignId, sessionId,
        message: `rolling diff CREATE used a reserved tag on ${retagged.length} entr${retagged.length === 1 ? "y" : "ies"} — retagged to "events": ${retagged.join(", ")}`,
        details: { retagged },
      });
    }
    return { applied, toEmbed, held };
  }
}
