import { ARCHIVED_TAG, type LorebookEntry, type MatchOptions } from "@tracyhill-rp/contracts";

import type { MessageRepository } from "../chat/messageRepository";
import { OPENING_SCENE_ROLE } from "../chat/openingScene";
import type { SessionRepository } from "../workspace/sessionRepository";
import { matchesEntry } from "./keywordActivator";
import { RegexBudget } from "./regexBudget";
import { ScanIndex } from "./scanIndex";

// Scene-wide keys. A record (an events or archived entry) keyed on a word that every current scene contains, such as
// the player character's name, a companion's or the ship the party lives on, activates on nearly every turn and takes
// budget from the records a scene needs. Which words those are is measured on the session's own transcript with the
// engine's matcher: the share of eight-message scan windows a key matches in, over a sample spread across the whole
// transcript. Once the transcript is long enough, a key at the campaign-wide bar is scene-wide; the player character's
// names always are. The windows ending at each of the latest messages are measured as well, for reports only: a key
// hot there belongs to the current arc and stays a key.

/** Messages in one scan window: the engine's window at the default scan depth of four exchanges. */
export const SCENE_WIDE_WINDOW_MESSAGES = 8;
/** Windows sampled evenly across the whole transcript. */
export const SCENE_WIDE_SAMPLE_WINDOWS = 60;
/** The recent windows: one ending at each of this many latest messages. */
export const SCENE_WIDE_RECENT_MESSAGES = 24;
/** A key is scene-wide when it matches in at least this share of the windows sampled across the whole transcript.
 *  On a long campaign the main-cast names that make records load on nearly every turn sit in a third to three
 *  quarters of the windows, so a bar of one half would let most of them through. */
export const SCENE_WIDE_SAMPLE_SHARE = 0.3;
/** A key in at least this share of the recent windows is hot in the current arc. It is reported and never dropped. At
 *  creation the recent windows are the span a new record describes, so dropping such keys would strip the record's own
 *  subject, often the one its title names. In a repair it would strip the current arc's subjects from the
 *  records about that arc. */
export const SCENE_WIDE_RECENT_SHARE = 0.5;
/** A window holding a message longer than this is left out of both sets, since one pasted chapter matches almost any
 *  key. */
export const SCENE_WIDE_GIANT_MESSAGE_CHARS = 20_000;
/** The campaign-wide bar applies once the transcript has this many measured messages (long messages not counted), the
 *  length of fifteen disjoint windows; until then only the player character's names are scene-wide. In a shorter
 *  transcript the few sampled windows overlap, so the opening scenes' own topic words pass the bar: below this length
 *  the keys the bar takes are mostly topic words, above it nearly all main-cast names. */
export const SCENE_WIDE_MIN_MESSAGES = 120;
/** The fewest keys a record is left with when its scene-wide keys are dropped. */
export const RECORD_MIN_KEYS = 2;

/** The share of each set of windows a key matches in, from 0 to 1 (0 when the set is empty). */
export interface SceneWideShares {
  /** Windows sampled evenly across the whole transcript. */
  sample: number;
  /** Windows ending at each of the latest messages. */
  recent: number;
}

/** A record's keys after its scene-wide keys are dropped. */
export interface RecordKeyFilter {
  /** The keys the record keeps, in their original order. */
  keys: string[];
  /** The scene-wide keys left out. */
  dropped: string[];
  /** Scene-wide keys kept so the record still has RECORD_MIN_KEYS keys (or every key it had, when it had fewer). */
  keptSceneWide: string[];
}

/** Whether an entry with this tag is a record: an events entry, or an archived trigger that stands for its cold
 *  records. Tags match exactly, as the engine's own tag checks do. */
export function isRecordTag(tag: string | null | undefined): boolean {
  return tag === "events" || tag === ARCHIVED_TAG;
}

/** A stored `match_options_json` as the engine reads it: the stored object as it is, null when absent or unreadable. */
export function matchOptionsOf(json: string | null | undefined): MatchOptions {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as MatchOptions) : null;
  } catch {
    return null;
  }
}

/** Whether measured shares make a key scene-wide: the campaign-wide sample alone decides. */
export function sceneWideByShares(shares: SceneWideShares): boolean {
  return shares.sample >= SCENE_WIDE_SAMPLE_SHARE;
}

/** Whether measured shares make a key hot in the recent windows. Reported only. */
export function recentlyHotByShares(shares: SceneWideShares): boolean {
  return shares.recent >= SCENE_WIDE_RECENT_SHARE;
}

/** Whether a key matches in `text` (an entry's own name, say) by the engine's matcher with the entry's match options. */
export function keyOccursIn(key: string, text: string, matchOptions: MatchOptions = null): boolean {
  return matchesEntry(probeEntry(key, matchOptions), text).matched;
}

/** The last message index of each sampled window over a transcript of `count` messages: spread evenly from the end of
 *  the first full window to the last message, at most `windows` of them. */
export function sampleWindowEnds(count: number, windows = SCENE_WIDE_SAMPLE_WINDOWS, size = SCENE_WIDE_WINDOW_MESSAGES): number[] {
  if (count <= 0 || windows <= 0) return [];
  const first = Math.min(size - 1, count - 1);
  const last = count - 1;
  const n = Math.min(windows, last - first + 1);
  if (n === 1) return [last];
  return Array.from({ length: n }, (_, i) => first + Math.round((i * (last - first)) / (n - 1)));
}

/** The last message index of each recent window: one window ending at each of the latest `recent` messages. */
export function recentWindowEnds(count: number, recent = SCENE_WIDE_RECENT_MESSAGES): number[] {
  const out: number[] = [];
  for (let end = Math.max(0, count - recent); end < count; end++) out.push(end);
  return out;
}

/** The player-character names a session's Engine settings carry (`playerCharacterKeys`); [] when unset or unreadable. */
export function playerNamesOf(contextOverridesJson: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(contextOverridesJson || "{}") as { playerCharacterKeys?: unknown };
    return Array.isArray(parsed.playerCharacterKeys) ? parsed.playerCharacterKeys.filter((k): k is string => typeof k === "string" && k.trim().length > 0) : [];
  } catch {
    return [];
  }
}

/** The texts the scene-wide measure reads for a session: its active messages in order. The opening scene is left out,
 *  as it is from the engine's history and turn count. */
export function sessionScanTranscript(messages: Pick<MessageRepository, "listForSession">, userId: string, sessionId: string): string[] {
  return messages.listForSession(userId, sessionId).filter((m) => m.role !== OPENING_SCENE_ROLE).map((m) => m.content);
}

/** A one-key entry with a record's match options: the engine's matcher reads only the keys, the secondary keys, the
 *  selective logic and the match options. */
function probeEntry(key: string, matchOptions: MatchOptions): LorebookEntry {
  return {
    id: "", userId: "", campaignId: null, name: "", tag: null, content: "", comment: null,
    keys: [key], keysSecondary: [], selectiveLogic: "and_any",
    scanDepth: 0, scanDepthOverride: false, position: "before_main", insertionOrder: 0, probability: 100,
    isConstant: false, isEnabled: true, sticky: 0, cooldown: 0, delay: 0,
    excludeRecursion: false, preventRecursion: false, delayUntilRecursion: false, tokensEstimate: 0,
    knownBy: null, matchOptions, legacySource: null, compressedRefIds: null, sealed: false, createdAt: "", updatedAt: "",
  };
}

/**
 * The scene-wide measure of one session's transcript. One instance serves one run: the transcript is read and its
 * windows built on the first question, and each key's shares are kept. `transcript` returns the message texts in
 * order (`sessionScanTranscript`); `playerNames` are the session's player-character names (`sessionPlayerNames`).
 */
export class SceneWideKeys {
  private windows: { sample: ScanIndex[]; recent: ScanIndex[]; messages: number } | null = null;
  private readonly cache = new Map<string, SceneWideShares>();
  private readonly players: Set<string>;

  constructor(private readonly transcript: () => readonly string[], playerNames: readonly string[] = []) {
    this.players = new Set(playerNames.map((name) => name.trim().toLowerCase()).filter(Boolean));
  }

  /** The measure for a session's transcript as the engine scans it. */
  static forSession(messages: Pick<MessageRepository, "listForSession">, userId: string, sessionId: string, playerNames: readonly string[]): SceneWideKeys {
    return new SceneWideKeys(() => sessionScanTranscript(messages, userId, sessionId), playerNames);
  }

  /** The measure for a run of a campaign: its session's transcript and player-character names or, for a run without a
   *  session, the campaign's newest live session's (a campaign has one session). With no session nothing is
   *  scene-wide. */
  static forCampaign(
    repos: { messages: Pick<MessageRepository, "listForSession">; sessions: Pick<SessionRepository, "findById" | "findNewestForCampaign"> },
    userId: string, campaignId: string, sessionId?: string | null,
  ): SceneWideKeys {
    const session = (sessionId ? repos.sessions.findById(userId, sessionId) : undefined) ?? repos.sessions.findNewestForCampaign(userId, campaignId);
    return session ? SceneWideKeys.forSession(repos.messages, userId, session.id, playerNamesOf(session.contextOverridesJson)) : new SceneWideKeys(() => []);
  }

  /** How many windows each share is measured over, after windows holding a long message are left out. */
  windowCounts(): { sample: number; recent: number } {
    const { sample, recent } = this.build();
    return { sample: sample.length, recent: recent.length };
  }

  /** The transcript's messages that count toward SCENE_WIDE_MIN_MESSAGES: every message but the long ones. */
  measuredMessages(): number {
    return this.build().messages;
  }

  /** Whether the transcript is long enough for the campaign-wide bar (SCENE_WIDE_MIN_MESSAGES). */
  campaignWideBarApplies(): boolean {
    return this.measuredMessages() >= SCENE_WIDE_MIN_MESSAGES;
  }

  /** Whether the key is one of the player character's names, compared without case. */
  isPlayerName(key: string): boolean {
    return this.players.has(key.trim().toLowerCase());
  }

  /** The share of the sampled and of the recent windows the key matches in, by the engine's matcher with the record's
   *  match options. */
  shares(key: string, matchOptions: MatchOptions = null): SceneWideShares {
    // The matcher's own reading of the options: case-sensitive when that option is set, and whole words unless that
    // option is given a false value.
    const cacheKey = `${matchOptions?.caseSensitive ? "c" : "i"}${(matchOptions?.matchWholeWords ?? true) ? "w" : "s"}|${key}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const { sample, recent } = this.build();
    const entry = probeEntry(key, matchOptions);
    // A regex key gets its own time budget, so one slow pattern cannot leave the others unmeasured.
    const budget = new RegexBudget();
    const share = (windows: readonly ScanIndex[]) => windows.length === 0 ? 0
      : windows.reduce((hits, window) => hits + (matchesEntry(entry, window, budget).matched ? 1 : 0), 0) / windows.length;
    const result = { sample: share(sample), recent: share(recent) };
    this.cache.set(cacheKey, result);
    return result;
  }

  /** A player-character name, or, once the campaign-wide bar applies, a key in at least SCENE_WIDE_SAMPLE_SHARE of the
   *  sampled windows. */
  isSceneWide(key: string, matchOptions: MatchOptions = null): boolean {
    return this.isPlayerName(key) || (this.campaignWideBarApplies() && sceneWideByShares(this.shares(key, matchOptions)));
  }

  /** A key in at least SCENE_WIDE_RECENT_SHARE of the recent windows. Reported only. */
  isRecentlyHot(key: string, matchOptions: MatchOptions = null): boolean {
    return recentlyHotByShares(this.shares(key, matchOptions));
  }

  /**
   * A record's keys without its scene-wide keys. `exempt` keys are kept whatever their shares. The record keeps at least
   * RECORD_MIN_KEYS keys (every key, when it had fewer): the least frequent scene-wide keys are kept to make up the
   * number, by their campaign-wide share and then their recent one, and a player-character name only after every other.
   */
  filterRecordKeys(keys: readonly string[], matchOptions: MatchOptions = null, exempt: (key: string) => boolean = () => false): RecordKeyFilter {
    const wide = keys.map((key) => !exempt(key) && this.isSceneWide(key, matchOptions));
    const others = wide.filter((w) => !w).length;
    const need = Math.max(0, RECORD_MIN_KEYS - others);
    // Shares never pass 1, so a player-character name ranked at 2 comes after every other key.
    const rank = (key: string): [number, number] => {
      if (this.isPlayerName(key)) return [2, 2];
      const s = this.shares(key, matchOptions);
      return [s.sample, s.recent];
    };
    const kept = new Set(keys
      .flatMap((key, index) => (wide[index] ? [{ index, rank: rank(key) }] : []))
      .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.index - b.index)
      .slice(0, need)
      .map((c) => c.index));
    return {
      keys: keys.filter((_, i) => !wide[i] || kept.has(i)),
      dropped: keys.filter((_, i) => wide[i] && !kept.has(i)),
      keptSceneWide: keys.filter((_, i) => kept.has(i)),
    };
  }

  private build(): { sample: ScanIndex[]; recent: ScanIndex[]; messages: number } {
    if (this.windows) return this.windows;
    const texts = this.transcript();
    const giant = texts.map((text) => text.length > SCENE_WIDE_GIANT_MESSAGE_CHARS);
    const built = new Map<number, ScanIndex | null>();
    const windowEndingAt = (end: number): ScanIndex | null => {
      let window = built.get(end);
      if (window === undefined) {
        const start = Math.max(0, end - SCENE_WIDE_WINDOW_MESSAGES + 1);
        window = giant.slice(start, end + 1).some(Boolean) ? null : new ScanIndex(texts.slice(start, end + 1).join("\n"));
        built.set(end, window);
      }
      return window;
    };
    const present = (window: ScanIndex | null): window is ScanIndex => window !== null;
    this.windows = {
      sample: sampleWindowEnds(texts.length).map(windowEndingAt).filter(present),
      recent: recentWindowEnds(texts.length).map(windowEndingAt).filter(present),
      messages: giant.filter((g) => !g).length,
    };
    return this.windows;
  }
}

/** One record's scene-wide keys a writer left out, and those it kept so the record stays at two keys. */
export interface SceneWideKeyNote {
  entry: string;
  dropped: string[];
  keptSceneWide: string[];
}

/** What a run's writes did with scene-wide keys, for the run's details. */
export interface SceneWideKeySummary {
  /** Records written with a scene-wide key among their proposed keys. */
  records: number;
  /** Scene-wide keys left out. */
  dropped: number;
  /** Scene-wide keys kept so a record stayed at two keys. */
  kept: number;
  /** The measured messages (SCENE_WIDE_MIN_MESSAGES) and the windows the shares were measured over. */
  messages: number;
  windows: { sample: number; recent: number };
  entries: SceneWideKeyNote[];
}

/** A run's scene-wide filter: drops each record's scene-wide keys through one measure and notes what it left out. */
export class SceneWideKeyNotes {
  private readonly notes: SceneWideKeyNote[] = [];

  constructor(readonly measure: SceneWideKeys) {}

  /** Reads the transcript now, so that a write transaction filtering keys later does not hold its lock for it. */
  prepare(): void {
    this.measure.windowCounts();
  }

  /** The record's keys without its scene-wide keys (`SceneWideKeys.filterRecordKeys`), noted under `entry`. */
  filter(entry: string, keys: readonly string[], matchOptions: MatchOptions = null): string[] {
    const filtered = this.measure.filterRecordKeys(keys, matchOptions);
    this.note(entry, filtered);
    return filtered.keys;
  }

  /** Notes a filter result computed through `measure` beforehand, once the write it was for has landed. */
  note(entry: string, filtered: RecordKeyFilter): void {
    if (filtered.dropped.length > 0 || filtered.keptSceneWide.length > 0) {
      this.notes.push({ entry, dropped: filtered.dropped, keptSceneWide: filtered.keptSceneWide });
    }
  }

  /** Scene-wide keys left out so far. */
  dropped(): number {
    return this.notes.reduce((n, note) => n + note.dropped.length, 0);
  }

  /** The details block, or null when no record carried a scene-wide key. */
  summary(): SceneWideKeySummary | null {
    if (this.notes.length === 0) return null;
    return {
      records: this.notes.length,
      dropped: this.dropped(),
      kept: this.notes.reduce((n, note) => n + note.keptSceneWide.length, 0),
      messages: this.measure.measuredMessages(),
      windows: this.measure.windowCounts(),
      entries: this.notes,
    };
  }
}
