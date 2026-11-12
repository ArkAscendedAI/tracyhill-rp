import { createHash } from "node:crypto";

// Entities for the campaign audit. A contradiction is two statements about the same character, place or thing, so
// the audit groups its work by entity: the map packs entries that name the same entities into one cluster, and the
// reduce gives every claim about an entity, from every cluster, to one call. Packing by tag puts a character's own
// entry and the event entries about them in different clusters, so few same-entity entry pairs are read together, and
// one reduce call over every cluster's ledger stops fitting once a lorebook is large. With the work grouped by entity a
// bigger campaign means more calls, never a bigger one.

/** Tags whose entries are about entities rather than names for them. */
const NON_ENTITY_TAGS = new Set(["events", "threads", "rules", "archived", "relationships", "dramatist"]);

/** Leading words that title or article a name: "Captain Ada" is Ada and "The Guild" is Guild. */
const LEADING_WORDS = new Set([
  "the", "captain", "capt", "lord", "lady", "sir", "dame", "king", "queen", "prince", "princess", "duke", "duchess",
  "baron", "baroness", "count", "countess", "admiral", "general", "commander", "lieutenant", "lt", "sergeant", "sgt",
  "major", "colonel", "officer", "detective", "det", "sheriff", "deputy", "agent", "doctor", "dr", "mr", "mrs", "ms",
  "miss", "mister", "madam", "madame", "señor", "senor", "señora", "senora", "señorita", "senorita", "father",
  "mother", "brother", "sister", "reverend", "rev", "pastor", "master", "mistress", "magister", "archmage",
]);

/** Leading words of an entry name that say what kind of entry it is: "Player Character — Sam Reed" is Sam. */
const ENTRY_KIND_PREFIXES = new Set(["player character", "pc", "protagonist"]);

/** Tags whose entries are about a person, whose given and family names can stand alone. */
const PERSON_TAGS = new Set(["characters", "capabilities", "traits"]);

/** Words too common to stand alone as an alias. */
const COMMON_WORDS = new Set(["the", "and", "one", "two", "she", "her", "his", "him", "they", "them", "you", "our", "who"]);

const WORD = /[\p{L}\p{N}](?:[\p{L}\p{N}'’-]*[\p{L}\p{N}])?/gu;

interface NameToken { word: string; capital: boolean }

function nameTokens(text: string): NameToken[] {
  const out: NameToken[] = [];
  for (const match of text.matchAll(WORD)) {
    let word = match[0].toLocaleLowerCase().replace(/’/g, "'");
    if (word.endsWith("'s")) word = word.slice(0, -2);
    if (!word) continue;
    out.push({ word, capital: /^\p{Lu}/u.test(match[0]) });
  }
  return out;
}

/** A text as the lowercase words entity names are matched on, with possessives dropped. Exported for tests. */
export function nameWords(text: string): string[] {
  return nameTokens(text).map((t) => t.word);
}

function withoutLeadingWords(words: string[]): string[] {
  let i = 0;
  while (i < words.length - 1 && LEADING_WORDS.has(words[i]!)) i++;
  return words.slice(i);
}

/** The entity an entry's title names: "Mara Hale — Household Possessions (September 9, 2008)" names Mara Hale,
 *  "Ada (captain)" names Ada and "Player Character — Sam Reed" names Sam Reed. Exported for tests. */
export function entityBaseName(name: string): string {
  const parts = nameParts(name);
  const first = parts[0] ?? name.trim();
  if (parts.length > 1 && ENTRY_KIND_PREFIXES.has(nameWords(first).join(" "))) return parts[1]!;
  return first;
}

function nameParts(name: string): string[] {
  return name.split(/\s+[—–]\s+|\s+-\s+|:\s+|\s*\(/).map((p) => p.replace(/\)\s*$/, "").trim()).filter(Boolean);
}

/** Whether an entry's title names an entity: any entry outside the event, rule and tracker tags, and the
 *  protagonist's entry whatever its tag ("Player Character — Sam Reed" is a rules constant). Exported for tests. */
export function namesAnEntity(entry: { name: string; tag: string | null }): boolean {
  if (!entry.tag || !NON_ENTITY_TAGS.has(entry.tag)) return true;
  const parts = nameParts(entry.name);
  return parts.length > 1 && ENTRY_KIND_PREFIXES.has(nameWords(parts[0]!).join(" "));
}

export interface EntityIndex {
  /** Every lorebook entity's key and display name. */
  readonly names: ReadonlyMap<string, string>;
  /** The entity keys a text names, each once, in order of first mention. A one-word name counts only where the
   *  text capitalises it, so "the bill" never names Bill. */
  mentions(text: string): string[];
  /** The entity a name refers to: a lorebook entity's key, or a key of its own starting with "~" when the lorebook
   *  names no such entity. */
  resolve(name: string): string;
  displayName(key: string): string;
}

/** The names the lorebook gives its entities. An entity's key is its base name less any leading title; its aliases
 *  are a character's given and family names and the capitalised keys of its entries, each kept only while no other
 *  entity claims it. Many entries list the protagonist's or a ship's name as a key, so a key never outranks a name
 *  another entity is called by. */
export function buildEntityIndex(entries: ReadonlyArray<{ name: string; tag: string | null; keys: string }>): EntityIndex {
  const names = new Map<string, string>();
  const phrases = new Map<string, string>();
  const nameAliases: Array<{ phrase: string; key: string }> = [];
  const keyAliases: Array<{ phrase: string; key: string }> = [];
  for (const entry of entries) {
    if (!namesAnEntity(entry)) continue;
    const base = entityBaseName(entry.name);
    const words = nameWords(base);
    const keyWords = withoutLeadingWords(words);
    const key = keyWords.join(" ");
    if (key.replace(/ /g, "").length < 2) continue;
    const shown = names.get(key);
    if (shown === undefined || base.length < shown.length) names.set(key, base);
    if (!phrases.has(key)) phrases.set(key, key);
    if (words.length > keyWords.length && !phrases.has(words.join(" "))) phrases.set(words.join(" "), key);
    // The protagonist's entry is the one entry that names an entity under a rules or event tag. "Mara Hale's
    // Brother" is someone else, named through Mara: it lends no given or family name.
    const protagonist = entry.tag !== null && NON_ENTITY_TAGS.has(entry.tag);
    if ((protagonist || PERSON_TAGS.has(entry.tag ?? "")) && keyWords.length >= 2 && !/['’]s\s/u.test(base)) {
      nameAliases.push({ phrase: keyWords[0]!, key }, { phrase: keyWords[keyWords.length - 1]!, key });
    }
    let keys: unknown = [];
    try { keys = JSON.parse(entry.keys || "[]"); } catch { keys = []; }
    for (const raw of Array.isArray(keys) ? keys : []) {
      if (typeof raw !== "string" || !/^\p{Lu}/u.test(raw.trim())) continue;
      const phrase = withoutLeadingWords(nameWords(raw)).join(" ");
      if (phrase.replace(/ /g, "").length >= 3) keyAliases.push({ phrase, key });
    }
  }
  // Given and family names first, then entry keys. A name two characters share ("Bellefleur") stays unassigned in
  // both tiers.
  const shared = new Set<string>();
  for (const aliases of [nameAliases, keyAliases]) {
    const owners = new Map<string, Set<string>>();
    for (const { phrase, key } of aliases) {
      let set = owners.get(phrase);
      if (!set) owners.set(phrase, set = new Set());
      set.add(key);
    }
    for (const [phrase, keys] of owners) {
      if (keys.size !== 1) { shared.add(phrase); continue; }
      if (shared.has(phrase) || phrases.has(phrase) || phrase.length < 3 || COMMON_WORDS.has(phrase) || LEADING_WORDS.has(phrase)) continue;
      phrases.set(phrase, [...keys][0]!);
    }
  }
  const prefixes = new Set<string>();
  let longest = 1;
  for (const phrase of phrases.keys()) {
    const words = phrase.split(" ");
    longest = Math.max(longest, words.length);
    for (let i = 1; i <= words.length; i++) prefixes.add(words.slice(0, i).join(" "));
  }
  const scan = (tokens: NameToken[], needCapital: boolean, visit: (key: string, start: number, end: number) => void) => {
    for (let i = 0; i < tokens.length; i++) {
      let phrase = "";
      let best: { key: string; end: number } | null = null;
      for (let j = i; j < tokens.length && j - i < longest; j++) {
        phrase = j === i ? tokens[j]!.word : `${phrase} ${tokens[j]!.word}`;
        if (!prefixes.has(phrase)) break;
        const key = phrases.get(phrase);
        if (key !== undefined && (j > i || !needCapital || tokens[i]!.capital)) best = { key, end: j };
      }
      if (best) {
        visit(best.key, i, best.end);
        i = best.end;
      }
    }
  };
  return {
    names,
    mentions(text: string): string[] {
      const out: string[] = [];
      const seen = new Set<string>();
      scan(nameTokens(text), true, (key) => { if (!seen.has(key)) { seen.add(key); out.push(key); } });
      return out;
    },
    resolve(name: string): string {
      const words = nameWords(name);
      if (words.length === 0) return "~";
      const whole = phrases.get(words.join(" ")) ?? phrases.get(withoutLeadingWords(words).join(" "));
      if (whole !== undefined) return whole;
      // "Ada (captain)" and "Lena's crew": the longest lorebook name inside the words. Grouping two names
      // together only puts more claims side by side; leaving one entity's claims apart is what loses a comparison.
      const inside: Array<{ key: string; length: number }> = [];
      scan(words.map((word) => ({ word, capital: true })), false, (key, start, end) => { inside.push({ key, length: end - start + 1 }); });
      const best = inside.sort((a, b) => b.length - a.length)[0];
      return best ? best.key : `~${withoutLeadingWords(words).join(" ")}`;
    },
    displayName(key: string): string {
      return names.get(key) ?? (key.startsWith("~") ? key.slice(1) : key);
    },
  };
}

const entryCost = (e: { name: string; content: string }) => e.content.length + e.name.length + 80;

/** Packs entries into map clusters under `maxChars`, keeping the entries that name the same entities together. Each
 *  entry joins the group of its own entity (a character or place entry) or of the rarest entity it shares with
 *  another entry whose entries fit in one cluster; groups are then placed beside the groups they share the most
 *  entries with. Each entry still lands in exactly one cluster, so the map's cost is that of packing by tag. An
 *  oversized entry gets a cluster of its own. Exported for tests. */
export function clusterEntriesByEntity<T extends { id: string; name: string; tag: string | null; content: string }>(entries: readonly T[], index: EntityIndex, maxChars: number): T[][] {
  const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const mentionsOf = new Map<string, string[]>();
  const degree = new Map<string, number>();
  const weight = new Map<string, number>();
  for (const e of entries) {
    const named = index.mentions(`${e.name}\n${e.content}`);
    mentionsOf.set(e.id, named);
    for (const key of named) {
      degree.set(key, (degree.get(key) ?? 0) + 1);
      weight.set(key, (weight.get(key) ?? 0) + entryCost(e));
    }
  }
  const groups = new Map<string, T[]>();
  const primaryOf = new Map<string, string>();
  for (const e of entries) {
    let primary: string | null = null;
    if (namesAnEntity(e)) {
      const own = index.resolve(entityBaseName(e.name));
      if (!own.startsWith("~")) primary = own;
    }
    if (!primary) {
      const shared = mentionsOf.get(e.id)!.filter((key) => (degree.get(key) ?? 0) >= 2);
      const fits = shared.filter((key) => (weight.get(key) ?? 0) <= maxChars);
      const pool = (fits.length > 0 ? fits : shared).sort((a, b) => degree.get(a)! - degree.get(b)! || weight.get(a)! - weight.get(b)! || byKey(a, b));
      primary = pool[0] ?? `~tag:${e.tag ?? ""}`;
    }
    primaryOf.set(e.id, primary);
    let group = groups.get(primary);
    if (!group) groups.set(primary, group = []);
    group.push(e);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => (a.tag ?? "~").localeCompare(b.tag ?? "~") || a.name.localeCompare(b.name) || byKey(a.id, b.id));
  }
  const links = new Map<string, Map<string, number>>();
  const link = (a: string, b: string) => {
    for (const [x, y] of [[a, b], [b, a]] as const) {
      let row = links.get(x);
      if (!row) links.set(x, row = new Map());
      row.set(y, (row.get(y) ?? 0) + 1);
    }
  };
  for (const e of entries) {
    const primary = primaryOf.get(e.id)!;
    for (const key of mentionsOf.get(e.id)!) if (key !== primary && groups.has(key)) link(primary, key);
  }
  const groupCost = new Map([...groups].map(([key, list]) => [key, list.reduce((n, e) => n + entryCost(e), 0)] as const));
  const remaining = new Set(groups.keys());
  // When nothing pulls, the largest remaining group starts the next run of related groups (sorted once).
  const bySize = [...groups.keys()].sort((a, b) => groupCost.get(b)! - groupCost.get(a)! || byKey(a, b));
  let sizeAt = 0;
  const largest = () => {
    while (!remaining.has(bySize[sizeAt]!)) sizeAt++;
    return bySize[sizeAt]!;
  };
  const clusters: T[][] = [];
  let current: T[] = [];
  let size = 0;
  let members = new Set<string>();
  // How strongly each remaining group is tied to the cluster being filled (the sum of its links to the cluster's
  // groups), kept up to date as groups join, so a step reads only the groups tied to the cluster: a scan of every
  // group against every member took 20 s on 3,000 short entries.
  let pull = new Map<string, number>();
  const join = (key: string) => {
    if (members.has(key)) return;
    members.add(key);
    for (const [other, w] of links.get(key) ?? []) if (remaining.has(other)) pull.set(other, (pull.get(other) ?? 0) + w);
  };
  const close = () => {
    if (current.length > 0) clusters.push(current);
    current = [];
    size = 0;
    members = new Set();
    pull = new Map();
  };
  while (remaining.size > 0) {
    let next: string | null = null;
    let nextWeight = 0;
    for (const [key, w] of pull) {
      if (!remaining.has(key)) continue;
      if (w > nextWeight || (w === nextWeight && next !== null && byKey(key, next) < 0)) { next = key; nextWeight = w; }
    }
    const key = next ?? largest();
    remaining.delete(key);
    pull.delete(key);
    const cost = groupCost.get(key)!;
    // A group that fits in one cluster starts a fresh one rather than splitting across a nearly full one.
    if (size > 0 && size + cost > maxChars && cost <= maxChars && size >= 0.85 * maxChars) close();
    for (const e of groups.get(key)!) {
      const c = entryCost(e);
      if (size > 0 && size + c > maxChars) close();
      current.push(e);
      size += c;
      join(key);
    }
  }
  close();
  return clusters;
}

/** A map cluster's identity across attempts of one run: its entries and their versions. A resume reuses a cluster
 *  whose entries are unchanged and re-runs one that changed. Exported for tests. */
export function clusterSignature(cluster: ReadonlyArray<{ id: string; updatedAt?: string | null }>): string {
  return createHash("sha1").update(cluster.map((e) => `${e.id}@${e.updatedAt ?? ""}`).sort().join("\n")).digest("hex");
}

export function textSignature(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** Short ids for the entries one audit run shows the model ("e1", "e2", …): a 36-character id repeated in every
 *  ledger claim takes about a quarter of a long ledger. `id` turns what the model wrote back into an entry
 *  id: a short id, or an entry id written out in full, and only one of the ids that call was shown (`shown`). A
 *  slip such as "e21" for "e212" would otherwise name an unrelated entry, where a mistyped full id never matched
 *  anything. Exported for tests. */
export function entryAliases(ids: Iterable<string>) {
  const sorted = [...new Set(ids)].sort();
  const toAlias = new Map<string, string>(sorted.map((id, i) => [id, `e${i + 1}`]));
  const toId = new Map<string, string>(sorted.map((id, i) => [`e${i + 1}`, id]));
  const id = (written: unknown, shown?: ReadonlySet<string>): string | null => {
    if (typeof written !== "string") return null;
    const token = written.trim().replace(/^\[|\]$/g, "").replace(/^id\s*=\s*/i, "").trim();
    const found = toAlias.has(token) ? token : toId.get(token.toLowerCase()) ?? null;
    return found !== null && shown && !shown.has(found) ? null : found;
  };
  return {
    alias: (entryId: string) => toAlias.get(entryId) ?? entryId,
    id,
    ids: (written: unknown, shown?: ReadonlySet<string>): string[] => [...new Set((Array.isArray(written) ? written : []).map((w) => id(w, shown)).filter((x): x is string => x !== null))],
    /** A finding's text with the call's short ids written out as entry names: "the 'nine' in e447" means nothing on a
     *  flag the owner reads. Ids the call was not shown stay as they are. */
    named: (text: string, shown: ReadonlySet<string>, nameOf: (entryId: string) => string | undefined): string =>
      text.replace(/\b[eE](\d+)\b/g, (written) => {
        const entryId = toId.get(written.toLowerCase());
        const name = entryId && shown.has(entryId) ? nameOf(entryId) : undefined;
        return name ? `"${name}"` : written;
      }),
  };
}

/** A budget no call can meet: an entry, a cluster or an entity's claims larger than one call to the audit model can
 *  carry. It fails the run for good and settles the automatic trigger, whatever words its message holds; the
 *  worker's transient classifier matches words such as "503" or "network", which a size or a lorebook name can
 *  contain. */
export class AuditCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditCapacityError";
  }
}

export interface LedgerClaim { text: string; entryId: string }
export interface LedgerRow { entity: string; claims: LedgerClaim[] }
export interface GroupedClaim extends LedgerClaim { entity: string }
export interface ClaimGroup { key: string; name: string; own: GroupedClaim[]; borrowed: GroupedClaim[] }

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const claimId = (c: LedgerClaim) => `${c.entryId}|${oneLine(c.text).toLocaleLowerCase()}`;

/** Every ledger claim filed under the entity its row is about, and under each other entity its text names, so a
 *  claim such as "Mara swore fealty to Corin on June 2" is compared with the claims about Corin as well as Mara's.
 *  Groups come in order of first appearance; a group whose claims all come from one entry is dropped, since the map
 *  already read that entry whole. Exported for tests. */
export function groupLedgerClaims(rows: readonly LedgerRow[], index: EntityIndex): ClaimGroup[] {
  const groups = new Map<string, ClaimGroup & { ownIds: Set<string>; borrowedIds: Set<string> }>();
  const groupFor = (key: string, name: string) => {
    let group = groups.get(key);
    if (!group) groups.set(key, group = { key, name, own: [], borrowed: [], ownIds: new Set(), borrowedIds: new Set() });
    return group;
  };
  for (const row of rows) {
    const key = index.resolve(row.entity);
    const group = groupFor(key, key.startsWith("~") ? oneLine(row.entity) : index.displayName(key));
    for (const claim of row.claims) {
      const id = claimId(claim);
      const filed = { text: oneLine(claim.text), entryId: claim.entryId, entity: group.name };
      if (!group.ownIds.has(id)) { group.ownIds.add(id); group.own.push(filed); }
      for (const other of index.mentions(claim.text)) {
        if (other === key) continue;
        const target = groupFor(other, index.displayName(other));
        if (!target.borrowedIds.has(id)) { target.borrowedIds.add(id); target.borrowed.push(filed); }
      }
    }
  }
  const out: ClaimGroup[] = [];
  for (const group of groups.values()) {
    const borrowed = group.borrowed.filter((c) => !group.ownIds.has(claimId(c)));
    const sources = new Set([...group.own, ...borrowed].map((c) => c.entryId));
    if (sources.size < 2) continue;
    out.push({ key: group.key, name: group.name, own: group.own, borrowed });
  }
  return out;
}

export function renderClaimGroup(name: string, own: readonly GroupedClaim[], borrowed: readonly GroupedClaim[], alias: (entryId: string) => string): string {
  const lines = [`## ${name}`];
  for (const c of own) lines.push(`- [${alias(c.entryId)}] ${c.text}`);
  if (borrowed.length > 0) {
    lines.push(`Claims about other entities that name ${name}:`);
    for (const c of borrowed) lines.push(`- (${c.entity}) [${alias(c.entryId)}] ${c.text}`);
  }
  return lines.join("\n");
}

export interface ReduceShard { text: string; groups: string[]; entryIds: string[]; signature: string }

const SHARD_WRAPPER = "<sources>\n\n</sources>\n\n<ledger>\n\n</ledger>".length;

/** Packs claim groups into reduce calls under `targetChars`, each group whole in one call, with a sources list naming
 *  every entry the call cites. A group larger than a call is split into parts that each carry all of the entity's
 *  own claims and a share of the claims borrowed from other entities, so every claim about the entity still meets
 *  every other one. A part holds at most the target, or, when the own claims alone come near it, the own claims and
 *  half a target of borrowed ones, never more than `ceilingChars`. A group whose own claims exceed `ceilingChars`
 *  cannot be compared in one call and throws an AuditCapacityError naming the entity. Each shard is signed over the
 *  entry ids and claims it carries, so a resume reuses it even when the short ids moved. Exported for tests. */
export function packReduceShards(groups: readonly ClaimGroup[], opts: { targetChars: number; ceilingChars: number; alias: (entryId: string) => string; source: (entryId: string) => string }): ReduceShard[] {
  const shards: ReduceShard[] = [];
  const sourceCost = (entryId: string) => opts.source(entryId).length + 1;
  const render = (blocks: string[], entryIds: Set<string>) => {
    const sources = [...entryIds].sort((x, y) => Number(opts.alias(x).slice(1)) - Number(opts.alias(y).slice(1)) || (x < y ? -1 : 1)).map(opts.source).join("\n");
    return `<sources>\n${sources}\n</sources>\n\n<ledger>\n${blocks.join("\n\n")}\n</ledger>`;
  };
  const signOf = (key: string, own: readonly GroupedClaim[], borrowed: readonly GroupedClaim[]) =>
    [`## ${key}`, ...own.map((c) => `${c.entryId}|${c.text}`), ...borrowed.map((c) => `${c.entity}|${c.entryId}|${c.text}`)].join("\n");
  const newSourcesCost = (entryIds: Iterable<string>, into: ReadonlySet<string>) => {
    let cost = 0;
    const seen = new Set<string>();
    for (const id of entryIds) if (!into.has(id) && !seen.has(id)) { seen.add(id); cost += sourceCost(id); }
    return cost;
  };
  let blocks: string[] = [];
  let names: string[] = [];
  let signs: string[] = [];
  let ids = new Set<string>();
  let size = SHARD_WRAPPER;
  const close = () => {
    if (blocks.length > 0) shards.push({ text: render(blocks, ids), groups: names, entryIds: [...ids], signature: textSignature(signs.join("\n\n")) });
    blocks = [];
    names = [];
    signs = [];
    ids = new Set();
    size = SHARD_WRAPPER;
  };
  for (const group of groups) {
    const groupIds = [...group.own, ...group.borrowed].map((c) => c.entryId);
    const whole = renderClaimGroup(group.name, group.own, group.borrowed, opts.alias);
    if (SHARD_WRAPPER + whole.length + newSourcesCost(groupIds, new Set()) <= opts.targetChars) {
      if (blocks.length > 0 && size + whole.length + 2 + newSourcesCost(groupIds, ids) > opts.targetChars) close();
      size += whole.length + 2 + newSourcesCost(groupIds, ids);
      blocks.push(whole);
      names.push(group.name);
      signs.push(signOf(group.key, group.own, group.borrowed));
      for (const id of groupIds) ids.add(id);
      continue;
    }
    close();
    const ownIds = new Set(group.own.map((c) => c.entryId));
    const ownBlock = renderClaimGroup(group.name, group.own, [], opts.alias);
    const header = `\nClaims about other entities that name ${group.name}:`.length;
    const ownCost = SHARD_WRAPPER + ownBlock.length + header + newSourcesCost(ownIds, new Set());
    if (ownCost > opts.ceilingChars) {
      throw new AuditCapacityError(`the claims about ${group.name} come to ${ownCost} characters, more than one audit call can carry (${opts.ceilingChars}); the audit stopped rather than compare them in pieces`);
    }
    const budget = ownCost <= opts.targetChars * 0.8 ? opts.targetChars : Math.min(opts.ceilingChars, ownCost + Math.floor(opts.targetChars / 2));
    let part: GroupedClaim[] = [];
    let partIds = new Set(ownIds);
    let partCost = ownCost;
    const flush = () => {
      const text = renderClaimGroup(group.name, group.own, part, opts.alias);
      shards.push({ text: render([text], partIds), groups: [group.name], entryIds: [...partIds], signature: textSignature(signOf(group.key, group.own, part)) });
      part = [];
      partIds = new Set(ownIds);
      partCost = ownCost;
    };
    for (const claim of group.borrowed) {
      const line = `\n- (${claim.entity}) [${opts.alias(claim.entryId)}] ${claim.text}`.length + (partIds.has(claim.entryId) ? 0 : sourceCost(claim.entryId));
      if (part.length > 0 && partCost + line > budget) flush();
      part.push(claim);
      partIds.add(claim.entryId);
      partCost += line;
    }
    if (part.length > 0 || group.borrowed.length === 0) flush();
  }
  close();
  return shards;
}

/** The input, in characters, one audit call may carry for a model: its input window (the context less the reply it
 *  may write, the composer's rule) at the shared estimate of 3.5 characters a token, with the composer's 5% margin.
 *  A model with no known window keeps the 400,000 characters the audit used before. Exported for tests. */
export const DEFAULT_AUDIT_INPUT_CEILING_CHARS = 400_000;
export function auditInputCeilingChars(model: { ctx: number; maxOut: number } | null | undefined): number {
  if (!model || !Number.isFinite(model.ctx) || model.ctx <= 0) return DEFAULT_AUDIT_INPUT_CEILING_CHARS;
  const reply = model.maxOut > 0 && model.maxOut < model.ctx ? model.maxOut : 0;
  return Math.max(20_000, Math.floor((model.ctx - reply) * 0.95 * 3.5));
}

/** Runs `task` over `items` with at most `limit` running at once. The first failure stops new starts; the tasks
 *  already running finish, so their results reach the checkpoint, before the failure is rethrown. */
export async function runPool<T>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  let failure: unknown = null;
  const lane = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        await task(items[i]!, i);
      } catch (error) {
        if (!failed) { failed = true; failure = error; }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  if (failed) throw failure;
}
