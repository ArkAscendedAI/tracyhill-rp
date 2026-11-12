// Knowledge markers in lorebook text. The renderer reads an entry with no knower list as known to everyone present
// (contextRenderer.ts), so a sentence in it that only some characters know ends with "(KNOWN ONLY TO <names>)", and a
// paragraph that only some characters know opens with "**KNOWN ONLY TO <names>:**" (or carries its marker at the end of
// its opening label, `paragraphMarkerNames`). This module holds what the writers
// of lorebook text share about them: the scan that finds sentences that read as private, the guarded insertion of
// a marker (only insertions: removing the markers gives back the original text), the names book the markers are
// written in, and the check that a rewrite kept the markers of the text it replaced.
import { characterNameKey, withoutLeadingTitles } from "../chat/characterNames";
import { PresenceResolver, type PresenceEntry } from "./characterPresence";
import { knowerNameKey, rosterPeople, rosterPersonFor } from "./knowers";

/** The names knower lists and markers are placed against: the roster's scene names, then the name of every characters
 *  entry that is a person (not a possessive topic such as "Mara's Spells") and not on the roster, a leading title
 *  dropped while two words remain ("Reverend Doran Ashe" is written "Doran Ashe", "Mrs. Kesh" stays). An entry name
 *  without a title that the roster already places is that roster person, as the presence resolver reads it: entries
 *  named "Hale" belong to the scenes' "Bram Hale". */
export interface KnowerNameBook {
  names: string[];
  /** Name key → the roster spelling, for the people who have been in a scene. */
  onStage: Map<string, string>;
  /** Characters entry id → the person's name as the book writes it. */
  subjectOf: Map<string, string>;
}

export interface KnowerBookEntry { id: string; name: string; tag: string | null; isEnabled: boolean; keys: string[] }

export function knowerNameBook(entries: readonly KnowerBookEntry[], roster: readonly string[], playerNames: readonly string[]): KnowerNameBook {
  const characters: PresenceEntry[] = entries.filter((e) => e.isEnabled && e.tag === "characters").map((e) => ({ id: e.id, name: e.name, tag: e.tag, keys: e.keys }));
  const resolver = new PresenceResolver(characters, { playerNames });
  const identities = resolver.identities.filter((i) => !i.possessive);
  const scenePeople = rosterPeople(roster);
  // Merged only without a title, as the resolver matches them: "Hale" is the scenes' "Bram Hale", while a
  // "Brother Doran" stays his own person beside a "Doran Ashe".
  const merges = (name: string) => withoutLeadingTitles(name) === name && rosterPersonFor(name, scenePeople) !== null;
  const people = rosterPeople([...roster, ...identities.map((i) => untitled(i.display)).filter((name) => !merges(name))]);
  const onStage = new Map(scenePeople.map((p) => [p.key, p.name]));
  const subjectOf = new Map<string, string>();
  for (const identity of identities) {
    const person = rosterPersonFor(untitled(identity.display), people);
    if (person) for (const id of identity.entryIds) subjectOf.set(id, person.name);
  }
  return { names: people.map((p) => p.name), onStage, subjectOf };
}

function untitled(name: string): string {
  const stripped = withoutLeadingTitles(name);
  return stripped.split(" ").length >= 2 ? stripped : name;
}

/** Titles and abbreviations whose full stop ends no sentence ("Mrs. Kesh", "St. Martin"). */
const TITLE = String.raw`\b(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|Lt|Sgt|Capt|Col|Gen|Rev|Prof|Mt|Ft|No|vs)`;
const ABBREVIATION = String.raw`${TITLE}\.`;

/** The marker text itself, in the cases writers use: an inline sentence marker is read in these three spellings. */
export const MARKER_WORDS = String.raw`(?:KNOWN ONLY TO|Known only to|known only to)`;
const INLINE = String.raw`\(${MARKER_WORDS} [^()\n]+\)`;

/** A held marker in a text being split ("\u0000<n>\u0000"): a knower list may hold an initial ("Mara T. Venn"), whose full
 *  stop ends no sentence, so markers are set aside while a text is split and put back after. */
const HELD = String.raw`\u0000\d+\u0000`;
/** What a sentence may open with: a capital, a quote mark (a single one before a capital: "'Gabe' said"), a parenthesis
 *  or a bold marker. */
const SENTENCE_OPENING = String.raw`(?=[\p{Lu}"“(*]|['‘]\p{Lu})`;
const SENTENCE_SPLIT = new RegExp(String.raw`(?<!${ABBREVIATION})(?<=[.!?]["”’']?\)?)\s+${SENTENCE_OPENING}|(?<=[.!?]["”’']?\)?\s${HELD})\s+${SENTENCE_OPENING}`, "gu");

/** A single quote that opens no quotation: a word cut short at its start, written lower case ("'em", "‘im", "rock 'n'
 *  roll"). */
const ELISION = /^['‘](?:em|im|er|ere|is|e|nother|cause|cos|til|till|tis|twas|bout|round|fraid|n|kay|sup)(?![\p{L}])/u;
/** A sentence end inside a stretch of text: a full stop, question or exclamation mark before whitespace and what a
 *  sentence opens with. A full stop after a title or an initial ("Mr. Hale", "R. Brink") ends none. */
const SENTENCE_END_IN = new RegExp(String.raw`(?:(?<!${TITLE}|(?<!\p{L})\p{Lu})\.|[!?])["”’']?\)?\s+(?:[\p{Lu}"“(*]|['‘]\p{Lu})`, "u");

/** A parenthesis or a quotation in a line: where it opens and closes, and which it is. */
type Span = [open: number, close: number, kind: "paren" | "quote"];

/**
 * The parentheses and quotations of a line: double or single quotes, straight or curly. A straight single quote opens a
 * quotation at the line's start or after a space, a bracket, a dash or another quote, before a letter, so an apostrophe
 * inside a word ("You're"), a year ("'16") and an elision ("'em") open none; one closes after a non-space, before a
 * space, punctuation or the line's end. A curly closing single quote between letters is an apostrophe ("don’t"). A
 * single quote after a letter and before a word ("the twins' bags", "goin' home") closes no quotation that runs past a
 * sentence end, so an elision the list lacks cannot swallow the sentences up to the next possessive. Straight double
 * quotes pair in order; when their count is odd, those after a digit are inch marks (5'9"), and when it is still odd
 * the line has no straight double-quoted span. An opening with no close on its line encloses nothing.
 */
function enclosedSpans(line: string): Span[] {
  const spans: Span[] = [];
  const parens: number[] = [];
  const curlyDouble: number[] = [];
  const curlySingle: number[] = [];
  const afterDigit = (i: number) => /\d/u.test(line[i - 1] ?? "");
  let all = 0;
  let notInches = 0;
  for (let i = 0; i < line.length; i++) if (line[i] === "\"") { all++; if (!afterDigit(i)) notInches++; }
  const inch = (i: number) => all % 2 === 1 && afterDigit(i);
  const pairDoubles = all % 2 === 0 || notInches % 2 === 0;
  /** A single quote shaped like a possessive or a dropped letter that would close a quotation across a sentence end. */
  const possessiveAcrossSentence = (open: number, i: number) => /\p{L}/u.test(line[i - 1] ?? "") && /\s/u.test(line[i + 1] ?? "")
    && /\p{L}/u.test(line[i + 2] ?? "") && SENTENCE_END_IN.test(line.slice(open, i));
  let straightDouble = -1;
  let straightSingle = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    const prev = i > 0 ? line[i - 1]! : "";
    const next = line[i + 1] ?? "";
    if (c === "(") parens.push(i);
    else if (c === ")") { const open = parens.pop(); if (open !== undefined) spans.push([open, i, "paren"]); }
    else if (c === "“") curlyDouble.push(i);
    else if (c === "”") { const open = curlyDouble.pop(); if (open !== undefined) spans.push([open, i, "quote"]); }
    else if (c === "‘") { if (!ELISION.test(line.slice(i))) curlySingle.push(i); }
    else if (c === "’") {
      const open = curlySingle[curlySingle.length - 1];
      if (open !== undefined && !/[\p{L}\p{N}]/u.test(next) && !possessiveAcrossSentence(open, i)) { curlySingle.pop(); spans.push([open, i, "quote"]); }
    } else if (c === "\"") {
      if (!pairDoubles || inch(i)) continue;
      if (straightDouble < 0) straightDouble = i;
      else { spans.push([straightDouble, i, "quote"]); straightDouble = -1; }
    } else if (c === "'") {
      const opens = (prev === "" || /[\s([{“"—–/-]/u.test(prev)) && /\p{L}/u.test(next) && !ELISION.test(line.slice(i));
      const closes = prev !== "" && !/\s/u.test(prev) && (next === "" || /[\s)\]}.,;:!?—–”"-]/u.test(next));
      if (straightSingle < 0 && opens) straightSingle = i;
      else if (straightSingle >= 0 && closes && !possessiveAcrossSentence(straightSingle, i)) { spans.push([straightSingle, i, "quote"]); straightSingle = -1; }
    }
  }
  return spans;
}

/** A time written "a.m." or "p.m." ending the text before a possible sentence end ("10:35 a.m.", "9a.m."). */
const TIME_END = /(?<![\p{L}])[AaPp]\.[Mm]\.$/u;
/** A day or a month after such a time, which it modifies ("at 9 a.m. Tuesday"). */
const DATE_WORD = /^\s*(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|January|February|March|April|June|July|August|September|October|November|December|May\s+\d)(?![\p{L}])/u;
/** A sentence that would be a time alone ("At 10:35 a.m.", "From 9 to 11 a.m."), after a bold label or list marker it
 *  opens with. */
const BARE_TIME = /^\s*(?:(?:[-*+•–—]|\d+[.)])\s+)?(?:\*\*[^*\n]*\*\*:?\s*)?(?:(?:[-*+•–—]|\d+[.)])\s+)?(?:(?:at|by|around|about|near|since|until|till|before|after|from|between|toward|towards|shortly|just|sometime|some time|roughly|nearly|almost|approximately|exactly|precisely)\s+)*(?:\d{1,2}(?::\d{2})?(?:\s*[ap]\.m\.)?\s*(?:to|and|until|till|-|–)\s*)?\d{1,2}(?::\d{2})?\s*[ap]\.m\.$/iu;
/** The text before a parenthesis, when it opens in the middle of a sentence: words of the sentence come before it (a
 *  list marker, a bold label and a held marker aside). */
const opensMidSentence = (lead: string) => /[\p{L}\p{N}]/u.test(lead.replace(/\u0000\d+\u0000/gu, "").replace(/^\s*(?:(?:[-*+•–—]|\d+[.)])\s+)?(?:\*\*[^*\n]*\*\*:?\s*)?(?:(?:[-*+•–—]|\d+[.)])\s+)?/u, ""));

/** Where the whitespace between two sentences starts in a line, and how long it is. */
interface Cut { at: number; length: number }

/**
 * A line's sentence ends: the cuts taken, and those passed over. A cut is passed over inside a quotation ("'Hold it.
 * Tell nobody,' Mara said"), inside a parenthesis that opens in the middle of a sentence ("… in the corridor ('Hold it.
 * Tell nobody') and left"), and after a time that the next word or the would-be sentence itself shows goes on. A
 * parenthesis that opens a sentence of its own is split inside like any text, so each of its sentences keeps a marker of
 * its own.
 */
function lineCuts(line: string): { cuts: Cut[]; passed: Cut[] } {
  const spans = enclosedSpans(line);
  const cuts: Cut[] = [];
  const passed: Cut[] = [];
  let start = 0;
  for (const m of line.matchAll(SENTENCE_SPLIT)) {
    const at = m.index!;
    const cut = { at, length: m[0].length };
    const before = line.slice(start, at);
    const enclosedMidSentence = spans.some(([open, close, kind]) => open < at && at < close && (kind === "quote" || opensMidSentence(line.slice(start, Math.max(start, open)))));
    if (enclosedMidSentence || (TIME_END.test(before) && (DATE_WORD.test(line.slice(at)) || BARE_TIME.test(before)))) { passed.push(cut); continue; }
    cuts.push(cut);
    start = at + cut.length;
  }
  return { cuts, passed };
}

/** The pieces of `line` between `cuts`, in order. */
function piecesAt(line: string, cuts: readonly Cut[]): string[] {
  const out: string[] = [];
  let start = 0;
  for (const cut of [...cuts].sort((a, b) => a.at - b.at)) { out.push(line.slice(start, cut.at)); start = cut.at + cut.length; }
  out.push(line.slice(start));
  return out;
}

/** `text` with each inline marker held while it is split, and the way to put the markers back. */
function holdMarkers(text: string): { masked: string; restore: (piece: string) => string } {
  const held: string[] = [];
  const masked = text.replace(new RegExp(INLINE, "gu"), (marker) => `\u0000${held.push(marker) - 1}\u0000`);
  return { masked, restore: (piece) => (held.length === 0 ? piece : piece.replace(/\u0000(\d+)\u0000/gu, (_whole, i: string) => held[Number(i)]!)) };
}

/** `line` with each inline marker held as a token of its own length, so offsets into it are offsets into `line`. */
const blankMarkers = (line: string) => line.replace(new RegExp(INLINE, "gu"), (m) => `\u0000${"0".repeat(Math.max(1, m.length - 2))}\u0000`);

/** Sentences of a paragraph, approximately: each line on its own (a list item or a heading line ends where its line
 *  does), split after a full stop, question or exclamation mark (a closing quote, straight or curly, or a closing
 *  parenthesis may follow) before whitespace and what a sentence opens with (`SENTENCE_OPENING`). Never after a title
 *  such as "Mrs." or inside a marker; never inside a quotation or a parenthesis that opens in the middle of a
 *  sentence; and never after "a.m." or "p.m." when a day or month follows or the sentence would be the time alone ("At
 *  10:35 a.m. Mara left" is one sentence). An inline marker belongs to the sentence it follows, whether a writer put it
 *  before the closing full stop or after it. */
export function sentencesOf(paragraph: string): string[] {
  const { masked, restore } = holdMarkers(paragraph);
  return masked.split("\n").flatMap((line) => piecesAt(line, lineCuts(line).cuts)).map((s) => restore(s).trim()).filter(Boolean);
}

/** A sentence of a text with who knows it: `bare` is the sentence without its markers; `names` lists the people its
 *  own inline marker names, else those of the marker that covers its paragraph or line (`covering`), else null (common
 *  knowledge); `mixed` says it holds several inline markers of its own (parts an earlier split ran together), whose
 *  names are left in `text` and `names` is null. */
export interface SentenceKnowers { text: string; bare: string; names: string[] | null; mixed: boolean }

/** The sentences of `text` (`sentencesOf`), each with the names that cover it. `covering` is the paragraph's or line's
 *  own marker (`paragraphMarkerOf`), which the caller has taken out of `text`. For a writer that moves a sentence to
 *  another place: put the marker back with `withInlineMarker(bare, names)`, so it goes with the sentence. */
export function sentencesWithKnowers(text: string, covering: readonly string[] | null = null): SentenceKnowers[] {
  const inline = new RegExp(String.raw`\(${MARKER_WORDS} ([^()\n]+)\)`, "gu");
  return sentencesOf(text).map((sentence) => {
    const own = [...sentence.matchAll(inline)].map((m) => markerNames(m[1]!));
    const bare = withoutMarkers(sentence).trim();
    if (own.length > 1) return { text: sentence, bare, names: null, mixed: true };
    const names = own[0] ?? (covering && covering.length > 0 ? [...covering] : null);
    return { text: sentence, bare, names, mixed: false };
  });
}

/** The finer pieces of a paragraph: split at every sentence end the pattern finds, the ones `sentencesOf` passes over
 *  included. For tests of wording that read a clause inside a parenthesis on its own; markers go on `sentencesOf`'s
 *  sentences. */
export function sentencePiecesOf(paragraph: string): string[] {
  const { masked, restore } = holdMarkers(paragraph);
  return masked.split("\n").flatMap((line) => { const { cuts, passed } = lineCuts(line); return piecesAt(line, [...cuts, ...passed]); })
    .map((s) => restore(s).trim()).filter(Boolean);
}

/** Whether `sentence`, found at `at` in `text`, starts or ends at a sentence end `sentencesOf` passes over: a fragment
 *  such as "He passed the key ('Hold it." whose marker would land inside the quotation, or a time alone. */
function endsAtPassedCut(text: string, at: number, sentence: string): boolean {
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  const lineEnd = text.indexOf("\n", at);
  const { passed } = lineCuts(blankMarkers(text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd)));
  const first = at - lineStart;
  const end = first + sentence.length;
  return passed.some((cut) => cut.at === end || cut.at + cut.length === first);
}

/** The paragraphs of an entry's text: blocks between blank lines. */
export function paragraphsOf(content: string): string[] {
  return content.split(/\n\s*\n/);
}

// A paragraph's own marker. Its forms are written in capitals, so prose such as "a tunnel (known only to smugglers):"
// never covers a paragraph.
/** "**KNOWN ONLY TO <names>:**" opening a paragraph, first or right after a bold heading (the colon may follow the bold). */
const CANONICAL_OPENING = /^(?:\*\*[^*\n]*\*\*\s*)?\*\*KNOWN ONLY TO\b ?([^\n]*?):?\*\*/u;
/** A bold label that ends with a marker and its colon, inside the bold or right after it: "**Told to Mara, 8 May
 *  (KNOWN ONLY TO …):**". */
const BOLD_LABEL_MARKER = /^\*\*(?:[^*\n]*?\S\s*)?\(KNOWN ONLY TO ([^()\n]+)\)\s*(?::\s*\*\*|\*\*\s*:)/u;
/** A bold heading a paragraph's marker may follow: bold text that ends with a colon (inside the bold or after it), or
 *  ends its line, and the space after it. A bold phrase inside a sentence is no heading. */
const LEADING_HEADING = /^\*\*[^*\n]*(?::\*\*|\*\*:)\s*|^\*\*[^*\n]*\*\*[ \t]*(?:\n\s*|$)/u;
/** A marker opening the paragraph's text, a colon and spacing after it, then the text: "(KNOWN ONLY TO …) The kata …". */
const OPENING_MARKER = /^\(KNOWN ONLY TO ([^()\n]+)\)[ \t]*:?\s+(?=[\p{L}\p{N}"“'‘*•–—-])/u;
/** A label on the paragraph's first line that ends with a marker and a colon: "The meeting, 8 May (KNOWN ONLY TO …): …". */
const LABEL_MARKER = /^([^\n]*?\S)\s*\(KNOWN ONLY TO ([^()\n]+)\)\s*:/u;
/** A list item's opening ("- ", "+ ", "* ", "1. ", "a) ", "(2) "). */
const LIST_OPENING = /^(?:[-*+•–—]|\(?(?:\d+|[a-z]|[ivx]+)[.)])\s/iu;
/** A later line of the paragraph that opens with a label of its own ("**Occupation:** …", "Occupation: …"): a block of
 *  labelled lines, where a marker in the first label is that line's. */
const LATER_LABEL = /\n[ \t]*(?:\*\*[^*\n]+(?::\*\*|\*\*:)|\p{L}[\p{L}\p{N} '’()-]{0,40}:(?:\s|$))/u;

/** Whether a label's text holds no sentence's end (a title's full stop and a.m. or p.m. aside). */
function labelHoldsNoSentenceEnd(label: string): boolean {
  const bare = label.replace(new RegExp(ABBREVIATION, "gu"), "").replace(/\b[ap]\.m\./giu, "");
  return !/[.!?]["”’)]?\s/u.test(bare);
}

/** A paragraph's own marker: the names it lists, the marker itself when it is written inline (in a label or before the
 *  text, so that it is no sentence's), and where the paragraph's text starts after it. */
export interface ParagraphMarker { names: string[]; own: string | null; end: number }

/**
 * The marker that covers a paragraph whole, or null when none does. Writers put a paragraph's marker in three places,
 * and the composer reads each as covering the paragraph (`buildKnowledgeEnforcementInstruction`), first or right after
 * the paragraph's bold heading:
 * - "**KNOWN ONLY TO <names>:**" (the convention the writers are taught);
 * - "(KNOWN ONLY TO <names>)" before the paragraph's text;
 * - "(KNOWN ONLY TO <names>)" ending the paragraph's opening label before its colon, inside the label's bold or not
 *   ("**Told to Mara, 8 May (KNOWN ONLY TO …):** …", "The meeting (KNOWN ONLY TO …): …").
 * An unbolded label holds no sentence's end, so a marker and colon further on are a sentence's. A paragraph that opens
 * with a list item, or whose later lines open with labels of their own, has no label of its own: each item's or line's
 * marker is its own. A marker before a colon at a paragraph's start covers the paragraph even when it closed a clause
 * there: the safer reading, since a character left off acts as if they never learned a fact, while one put on learns it.
 */
export function paragraphMarkerOf(paragraph: string): ParagraphMarker | null {
  const lead = paragraph.length - paragraph.trimStart().length;
  const body = paragraph.slice(lead);
  const canonical = CANONICAL_OPENING.exec(body);
  if (canonical) {
    const names = markerNames(canonical[1]!);
    return names.length > 0 ? { names, own: null, end: lead + canonical[0].length } : null;
  }
  if (LIST_OPENING.test(body) || LATER_LABEL.test(body)) return null;
  const boldLabel = BOLD_LABEL_MARKER.exec(body);
  if (boldLabel) return { names: markerNames(boldLabel[1]!), own: `(KNOWN ONLY TO ${boldLabel[1]})`, end: lead + boldLabel[0].length };
  const heading = LEADING_HEADING.exec(body)?.[0].length ?? 0;
  const rest = body.slice(heading);
  if (LIST_OPENING.test(rest)) return null;
  const opening = OPENING_MARKER.exec(rest);
  if (opening) return { names: markerNames(opening[1]!), own: `(KNOWN ONLY TO ${opening[1]})`, end: lead + heading + opening[0].length };
  const label = LABEL_MARKER.exec(rest);
  if (!label || !labelHoldsNoSentenceEnd(label[1]!)) return null;
  return { names: markerNames(label[2]!), own: `(KNOWN ONLY TO ${label[2]})`, end: lead + heading + label[0].length };
}

/** The names of the marker that covers a paragraph whole (`paragraphMarkerOf`), or null. */
export function paragraphMarkerNames(paragraph: string): string[] | null {
  return paragraphMarkerOf(paragraph)?.names ?? null;
}

/** A paragraph a marker covers whole (`paragraphMarkerOf`). */
export function paragraphMarked(paragraph: string): boolean {
  return paragraphMarkerOf(paragraph) !== null;
}

/** A sentence that tells who does or does not know something, or that something is kept secret: the kind a general
 *  entry marks. A shortlist for a writer's check and the marker pass, never a verdict: a model decides which of them are
 *  private. */
const PRIVATE_SIGNAL = new RegExp([
  String.raw`\b(?:does|do|did|has|have|had) not (?:yet )?(?:know|learn|learned|realize|realise|suspect|recognize|recognise)`,
  String.raw`\b(?:doesn't|don't|didn't|hasn't|haven't|hadn't) (?:yet )?(?:know|learn|realize|realise|suspect|recognize|recognise)`,
  String.raw`\bnot (?:been )?shown (?:learning|knowing|hearing|seeing|reading|witnessing|realizing|realising|recognizing|recognising|being told)\b`,
  String.raw`\bnot (?:been )?(?:told|informed)\b`,
  String.raw`\bnot (?:been )?(?:communicated|disclosed|revealed) to\b`,
  String.raw`\bprivately\b`, String.raw`\bin private\b`, String.raw`\bsecret(?:ly|s)?\b`, String.raw`\bconceal(?:ed|s|ing)?\b`,
  String.raw`\bunaware\b`, String.raw`\bwithout (?:telling|the knowledge of)\b`, String.raw`\bKNOWN TO\b`, String.raw`\bknown only to\b`,
].join("|"), "iu");

export function hasPrivateSignal(sentence: string): boolean {
  return PRIVATE_SIGNAL.test(sentence) && !hasMarker(sentence);
}

/** Whether text carries a marker, inline or bold, in any case: prose such as "a secret known only to the dean" is not
 *  one. The one test for "does this text hold a marker" before reading it with the parser. */
export function hasMarker(text: string): boolean {
  return /\(known only to |\*\*known only to /iu.test(text);
}

/** Whether `content` holds `body` followed by an inline marker, in any of the spellings the parser reads. */
export function hasInlineMarkerAfter(content: string, body: string): boolean {
  if (!body) return false;
  const escaped = body.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(String.raw`${escaped} \(${MARKER_WORDS} `, "u").test(content);
}

/** A sentence that says what a character knows, learned, was told, heard, realized or suspects ("she knows his true
 *  name"). In a general entry it states the fact itself to everyone present, so the shortlist takes it with the limits.
 *  A character's own scoped entry leaves it out: its subject knows what it says they know. A shortlist, never a
 *  verdict, like `PRIVATE_SIGNAL`. */
const KNOWLEDGE_SIGNAL = new RegExp([
  String.raw`\b(?:knows|knew)\b`,
  String.raw`\b(?:learns|learned|learnt)\b`,
  String.raw`\b(?:is|was|were|has been|had been) told\b`,
  String.raw`\b(?:is|was|are|were|became|becomes) aware\b`,
  String.raw`\b(?:hears|heard)\b`,
  String.raw`\b(?:realizes|realized|realises|realised)\b`,
  String.raw`\b(?:discovers|discovered)\b`,
  String.raw`\b(?:suspects|suspected)\b`,
  String.raw`\b(?:recognizes|recognized|recognises|recognised)\b`,
].join("|"), "iu");

export function hasKnowledgeSignal(sentence: string): boolean {
  return KNOWLEDGE_SIGNAL.test(sentence) && !hasMarker(sentence);
}

/** The unmarked sentences of an entry that carry a private signal (`hasPrivateSignal`), and with `knowledge` those
 *  that say what a character knows (`hasKnowledgeSignal`). */
export function unmarkedPrivateSentences(content: string, options: { knowledge?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const paragraph of paragraphsOf(content)) {
    if (paragraphMarked(paragraph)) continue;
    for (const sentence of sentencesOf(paragraph)) {
      if (hasPrivateSignal(sentence) || (options.knowledge === true && hasKnowledgeSignal(sentence))) out.push(sentence);
    }
  }
  return out;
}

/** A list of names as a marker writes it: "Mara", "Mara and Bram", "Mara, Bram and Doran". */
export function knowerListText(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** A sentence whose last full stop is an abbreviation's own, a closing quote or parenthesis after it or not: "9 a.m.",
 *  "etc.", "the U.S.", "(at 9 a.m.)". */
const ABBREVIATED_END = /(?<![\p{L}])(?:[AaPp]\.[Mm]|etc|(?:\p{Lu}\.)+\p{Lu})\.["”’)]*$/u;

/** `sentence` with an inline marker naming `names`, placed before its closing punctuation, or after it when that full
 *  stop is an abbreviation's ("at 9 a.m. (KNOWN ONLY TO …)"), so the abbreviation keeps it, or closes a quotation, so
 *  the marker stays outside it. */
export function withInlineMarker(sentence: string, names: readonly string[]): string {
  const marker = `(KNOWN ONLY TO ${knowerListText(names)})`;
  if (ABBREVIATED_END.test(sentence) || /["”’']\)?$/u.test(sentence)) return `${sentence} ${marker}`;
  const tail = /([.!?]["”’]?\)?)$/u.exec(sentence);
  return tail ? `${sentence.slice(0, sentence.length - tail[1]!.length)} ${marker}${tail[1]}` : `${sentence} ${marker}`;
}

/** An inline marker with the space before it, and a paragraph marker with what follows it (a space, or the line break
 *  when it stands on a line of its own above a list item). */
const INLINE_MARKER = new RegExp(String.raw` ?${INLINE}`, "gu");
// The names run to the first closing ":**" or "**:", so names with emphasis ("Mara *the elder* Venn") are removed as the
// parser reads them.
const PARAGRAPH_MARKER = /\*\*KNOWN ONLY TO [^\n]+?(?::\*\*|\*\*:)(?: |\n)?/gu;
/** A marker opening a line (a paragraph's own, before its text), with a colon and the spacing after it. */
const OPENING_INLINE = new RegExp(String.raw`(^|\n)([ \t]*)${INLINE}[ \t]*:?[ \t]*`, "gu");

/** `text` without its knowledge markers: what a marker insertion must leave unchanged. */
export function withoutMarkers(text: string): string {
  return text.replace(PARAGRAPH_MARKER, "").replace(OPENING_INLINE, "$1$2").replace(INLINE_MARKER, "");
}

const LIST_SPLIT = /\s*,\s*(?:and\s+)?|\s+and\s+/iu;

/** The names one marker lists. */
export function markerNames(list: string): string[] {
  return list.split(LIST_SPLIT).map((n) => n.trim()).filter(Boolean);
}

export interface ProposedMark { sentence?: unknown; knownBy?: unknown }

/** A model's proposed marks applied to an entry's text, with guards: a sentence must be one the scan flagged (when
 *  `flagged` is given), occur exactly once, stay on one line, end at a sentence's end (terminal punctuation, a line end
 *  or the text's end), carry no marker, sit outside a paragraph a bold marker covers, neither start nor end inside a
 *  quotation or parenthesis, not be a quotation standing alone, and not be a heading; each knower must be a person the book places whose name the entry
 *  mentions, or, when the book places nobody, a name the entry itself contains (a model may name fewer people, never
 *  invent one). The marker goes before the sentence's closing punctuation (after it when that full stop is an
 *  abbreviation's). Only insertions: removing the inserted markers gives back the original text.
 *  A pass reads only the flagged sentences: given a free choice it marks whole entries, the features every visitor
 *  sees and the general workings of things included, and each such marker makes the characters who know them act as
 *  if they never learned them. */
export interface ProposedMarkOptions {
  /** The entry's name, whose words count as mentions too: an entry about Bramwell that calls him "Bram" mentions him. */
  entryName?: string;
  /** Proposals checked against more than the entry (a curator's, or a writer's that read the turns): a knower the
   *  name book places is kept even when the entry never names them (the friend who stood by during the talk). A pass
   *  that reads only the entry leaves this off, so it names only people the entry mentions. */
  trustBookNames?: boolean;
  /** A sentence inside a paragraph a marker covers may take a marker of its own (a writer's narrower inner marker, put
   *  back or asked about); without this such a sentence is refused, since the paragraph's marker covers it. */
  allowMarkedParagraph?: boolean;
  /** A paragraph whose sentences carry markers of their own may still take a paragraph marker (a dropped paragraph
   *  marker put back around them). */
  allowInnerMarkers?: boolean;
}

/** A sentence that is one quotation and nothing else: its opening quote closes at its end. A sentence that reports
 *  speech in narration ('Mara told Rowan, "The heir is Bram."') is no quotation alone and may take a marker, which
 *  `withInlineMarker` puts outside the closing quote. */
const QUOTATION_ALONE = /^["“‘'][^"“”‘’]*["”’']\)?$/u;

/** Why `sentence` cannot take a marker in `text`, or null when it can. A fragment that starts or ends inside a
 *  quotation is refused by the passed-cut test. */
export function markRefusal(text: string, sentence: string, flagged?: ReadonlySet<string>, options: { allowMarkedParagraph?: boolean } = {}): string | null {
  const first = text.indexOf(sentence);
  return flagged && !flagged.has(sentence) ? "not a flagged sentence"
    : first < 0 ? "not found word for word"
    : text.indexOf(sentence, first + 1) >= 0 ? "occurs more than once"
      : hasMarker(sentence) || new RegExp(String.raw`^[ \t]*\(${MARKER_WORDS}\b`, "u").test(text.slice(first + sentence.length)) ? "already marked"
        : sentence.includes("\n") ? "spans more than one line"
        : new RegExp(`${ABBREVIATION}$`, "u").test(sentence) ? "ends at a title, not a sentence"
        : /\*\*\s*:?$/u.test(sentence) || /^#{1,6}\s/u.test(sentence) ? "a heading"
          : QUOTATION_ALONE.test(sentence) ? "a quotation alone"
          : endsAtPassedCut(text, first, sentence) ? "starts or ends inside a sentence (a quotation, a parenthesis or a time)"
          : !endsSentence(text, first + sentence.length, sentence) ? "does not end a sentence"
            : !startsSentence(text, first) ? "does not start a sentence"
              : !options.allowMarkedParagraph && paragraphMarked(paragraphAt(text, first)) ? "its paragraph is already marked"
                : null;
}

/** The knowers a proposal may name: placed against the book, kept when the entry mentions them (or, with
 *  `trustBookNames`, when the book places them), each person once. */
function placeKnowers(raw: readonly unknown[], content: string, bookNames: readonly string[], options: ProposedMarkOptions): { kept: string[]; lost: string[] } {
  const people = rosterPeople(bookNames);
  const words = new Set(`${options.entryName ?? ""}\n${content}`.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u));
  // A person counts as mentioned when a word of their name (a title aside, three letters or more) is a word of the entry
  // or of its name.
  const mentioned = (name: string) => characterNameKey(withoutLeadingTitles(name)).split(/[^\p{L}\p{N}]+/u).some((w) => w.length > 2 && words.has(w));
  const kept: string[] = [];
  const lost: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !value.trim()) continue;
    const person = rosterPersonFor(value, people);
    const name = person ? person.name : value.trim();
    if (!mentioned(name) && !(options.trustBookNames === true && person)) { lost.push(name); continue; }
    if (!kept.some((k) => knowerNameKey(k) === knowerNameKey(name))) kept.push(name);
  }
  return { kept, lost };
}

export function applyProposedMarks(content: string, marks: readonly ProposedMark[], bookNames: readonly string[], flagged?: ReadonlySet<string>, options: ProposedMarkOptions = {}): { text: string; applied: Array<{ sentence: string; knownBy: string[] }>; refused: Array<{ sentence: string; reason: string }>; dropped: Array<{ sentence: string; names: string[] }> } {
  let text = content;
  const applied: Array<{ sentence: string; knownBy: string[] }> = [];
  const refused: Array<{ sentence: string; reason: string }> = [];
  const dropped: Array<{ sentence: string; names: string[] }> = [];
  for (const mark of marks) {
    const sentence = typeof mark.sentence === "string" ? mark.sentence.trim() : "";
    if (!sentence) continue;
    const reason = markRefusal(text, sentence, flagged, { allowMarkedParagraph: options.allowMarkedParagraph });
    if (reason) { refused.push({ sentence, reason }); continue; }
    const { kept, lost } = placeKnowers(Array.isArray(mark.knownBy) ? mark.knownBy : [], content, bookNames, options);
    if (kept.length === 0) { refused.push({ sentence, reason: "no knower the entry mentions" }); continue; }
    if (lost.length > 0) dropped.push({ sentence, names: lost });
    const first = text.indexOf(sentence);
    text = `${text.slice(0, first)}${withInlineMarker(sentence, kept)}${text.slice(first + sentence.length)}`;
    applied.push({ sentence, knownBy: kept });
  }
  return { text, applied, refused, dropped };
}

/** A proposed paragraph marker: the paragraph's opening words, copied exactly, and who knows the paragraph. */
export interface ProposedParagraphMark { opening?: unknown; knownBy?: unknown }

const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)])\s/u;
/** A bold label a paragraph may open with: bold text that ends with a colon, inside the bold or right after it. */
const LEADING_LABEL = /^(\*\*[^*\n]*:\*\*|\*\*[^*\n]*\*\*:)/u;

/** A paragraph's text after its leading label and the whitespace after it. */
function afterLabel(paragraph: string): string {
  const body = paragraph.trimStart();
  const label = LEADING_LABEL.exec(body)?.[1];
  return label ? body.slice(label.length).trimStart() : body;
}

/** Paragraph markers for paragraphs that only some characters know throughout, with guards: the opening must start
 *  exactly one paragraph (its label or list marker included or not), the paragraph must carry no marker of its own or
 *  of its sentences, hold at least one flagged sentence (when `flagged` is given), be more than a heading and not open
 *  with a markdown heading; each knower is placed as for a sentence. The marker opens the paragraph: after a bold label
 *  and the space or line break that follows it, on a line of its own above a list item, or first when the label has
 *  nothing after it. Only insertions: removing the markers gives back the original text. */
export function applyParagraphMarks(content: string, marks: readonly ProposedParagraphMark[], bookNames: readonly string[], flagged?: ReadonlySet<string>, options: ProposedMarkOptions = {}): { text: string; applied: Array<{ opening: string; knownBy: string[] }>; refused: Array<{ opening: string; reason: string }>; dropped: Array<{ opening: string; names: string[] }> } {
  const paragraphs = paragraphsOf(content);
  const separators = content.match(/\n\s*\n/g) ?? [];
  const applied: Array<{ opening: string; knownBy: string[] }> = [];
  const refused: Array<{ opening: string; reason: string }> = [];
  const dropped: Array<{ opening: string; names: string[] }> = [];
  const unbulleted = (t: string) => t.replace(/^(?:[-*•]|\d+[.)])\s+/u, "");
  for (const mark of marks) {
    const opening = typeof mark.opening === "string" ? mark.opening.trim() : "";
    if (!opening) continue;
    const opens = (p: string) => [p.trimStart(), afterLabel(p), unbulleted(afterLabel(p))].some((t) => t.startsWith(opening));
    const matches = paragraphs.map((p, i) => [p, i] as const).filter(([p]) => opens(p));
    const at = matches.length === 1 ? matches[0]![1] : -1;
    const paragraph = at >= 0 ? paragraphs[at]! : "";
    const reason = matches.length === 0 ? "no paragraph opens with it"
      : matches.length > 1 ? "it opens more than one paragraph"
        : paragraphMarked(paragraph) || (!options.allowInnerMarkers && hasMarker(paragraph)) ? "the paragraph already carries a marker"
          : /^\s*#{1,6}\s/u.test(paragraph) ? "a markdown heading"
            : afterLabel(paragraph).trim().length === 0 ? "a heading"
              : flagged && !sentencesOf(paragraph).some((s) => flagged.has(s)) ? "holds no flagged sentence"
                : null;
    if (reason) { refused.push({ opening, reason }); continue; }
    const { kept, lost } = placeKnowers(Array.isArray(mark.knownBy) ? mark.knownBy : [], content, bookNames, options);
    if (kept.length === 0) { refused.push({ opening, reason: "no knower the entry mentions" }); continue; }
    if (lost.length > 0) dropped.push({ opening, names: lost });
    const marker = `**KNOWN ONLY TO ${knowerListText(kept)}:**`;
    const indent = /^\s*/u.exec(paragraph)![0];
    const body = paragraph.slice(indent.length);
    const label = LEADING_LABEL.exec(body)?.[1] ?? "";
    const tail = body.slice(label.length);
    const space = /^\s*/u.exec(tail)![0];
    const rest = tail.slice(space.length);
    paragraphs[at] = !label ? (LIST_ITEM.test(body) ? `${indent}${marker}\n${body}` : `${indent}${marker} ${body}`)
      : !space ? `${indent}${marker} ${body}`
        : LIST_ITEM.test(rest) ? `${indent}${label}${space}${marker}\n${rest}`
          : `${indent}${label}${space}${marker} ${rest}`;
    applied.push({ opening, knownBy: kept });
  }
  const text = paragraphs.map((p, i) => `${p}${separators[i] ?? ""}`).join("");
  return { text, applied, refused, dropped };
}

/** Whether a match at `at` starts a sentence: at a line's start, after a sentence's end (an inline marker after it
 *  included), after a bold label or after a list marker; never inside a sentence or a quotation. */
function startsSentence(text: string, at: number): boolean {
  if (at === 0) return true;
  const before = text.slice(Math.max(0, at - 600), at);
  return /(?:^|\n)[ \t]*$/u.test(before)
    || /[.!?]["”’']?\)?[ \t]+$/u.test(before)
    || new RegExp(String.raw`${INLINE}[.!?]?["”’']?[ \t]+$`, "u").test(before)
    || /\*\*[^*\n]*\*\*:?[ \t]+$/u.test(before)
    || /(?:^|\n)[ \t]*(?:[-*•]|\d+[.)])[ \t]+$/u.test(before);
}

function endsSentence(text: string, end: number, sentence: string): boolean {
  if (/[.!?]["”’']?\)?$/u.test(sentence)) return true;
  const next = text.slice(end, end + 1);
  return next === "" || next === "\n";
}

/** The paragraph of `text` that holds offset `at`, on the boundaries `paragraphsOf` uses. */
function paragraphAt(text: string, at: number): string {
  let start = 0;
  for (const boundary of text.matchAll(/\n\s*\n/gu)) {
    if (boundary.index! >= at) return text.slice(start, boundary.index);
    start = boundary.index! + boundary[0].length;
  }
  return text.slice(start);
}

const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();
/** A sentence without a bold label it opens with ("**CURRENT STATE — 3 May:** She knows …" is "She knows …"), so a
 *  label that changes (a re-dated heading) does not change the sentence. */
export const withoutLabel = (sentence: string) => sentence.replace(/^\*\*[^*\n]*:\*\*\s*|^\*\*[^*\n]*\*\*:\s*/u, "");

/** The markers of a text: each marked sentence (its text without the marker or a leading label, as a writer would leave
 *  it) and each marked paragraph (its text without the marker), with the names. */
export function markersOf(text: string): { sentences: Array<{ sentence: string; names: string[]; inParagraph?: true }>; paragraphs: Array<{ paragraph: string; names: string[] }> } {
  const sentences: Array<{ sentence: string; names: string[]; inParagraph?: true }> = [];
  const paragraphs: Array<{ paragraph: string; names: string[] }> = [];
  const inline = new RegExp(String.raw`\(${MARKER_WORDS} ([^()\n]+)\)`, "u");
  for (const paragraph of paragraphsOf(text)) {
    const marker = paragraphMarkerOf(paragraph);
    if (marker) paragraphs.push({ paragraph: withoutMarkers(paragraph).trim(), names: marker.names });
    // A marked paragraph's sentences may carry narrower markers of their own, kept like any other; the paragraph's own
    // marker, written in its label or before its text, is no sentence's.
    let scanned = paragraph;
    if (marker?.own) {
      const at = paragraph.indexOf(marker.own);
      scanned = `${paragraph.slice(0, at).replace(/ $/u, "")}${paragraph.slice(at + marker.own.length)}`;
    }
    for (const sentence of sentencesOf(scanned)) {
      // A marker before a full stop the sentence runs past (one an earlier split left inside a quotation or a
      // parenthesis) ends a part of its own, so a rewrite that drops it, or the marker after it, is seen; each part
      // takes the last marker in it, and a part with none marks nothing.
      let from = 0;
      const parts: Array<{ text: string; names: string[] }> = [];
      for (const m of sentence.matchAll(new RegExp(inline.source, "gu"))) {
        const rest = sentence.slice(m.index! + m[0].length);
        const stop = /^[.!?]["”’']?\)?(?=\s+\S)/u.exec(rest)?.[0];
        if (stop === undefined) continue;
        const to = m.index! + m[0].length + stop.length;
        parts.push({ text: sentence.slice(from, to), names: markerNames(m[1]!) });
        from = to;
      }
      const tail = sentence.slice(from);
      const last = [...tail.matchAll(new RegExp(inline.source, "gu"))].pop();
      if (last) parts.push({ text: tail, names: markerNames(last[1]!) });
      for (const part of parts) {
        const bare = withoutLabel(withoutMarkers(part.text)).trim();
        if (bare) sentences.push({ sentence: bare, names: part.names, ...(marker ? { inParagraph: true as const } : {}) });
      }
    }
  }
  return { sentences, paragraphs };
}

export interface MarkerChange {
  text: string; names: string[]; kind: "sentence" | "paragraph";
  /** A sentence marker inside a paragraph a marker covers: put back, or marked again, inside that paragraph. */
  inParagraph?: true;
}

/**
 * How a rewrite treated the markers of the text it replaced. A marked sentence or paragraph of `before` that `after`
 * still marks (whatever names it lists now, since a writer may widen one) is neither. One `after` keeps word for word
 * without its marker, where a marker could stand, is `dropped`: the writer may have made it public on purpose, so a
 * caller asks rather than putting it back. One `after` no longer holds word for word is `lost` (reworded, moved or cut).
 */
export function markerChanges(before: string, after: string): { dropped: MarkerChange[]; lost: MarkerChange[] } {
  const old = markersOf(before);
  const now = markersOf(after);
  const stillSentences = new Set(now.sentences.map((x) => normalize(x.sentence)));
  const stillParagraphs = new Set(now.paragraphs.map((x) => normalize(x.paragraph)));
  const dropped: MarkerChange[] = [];
  const lost: MarkerChange[] = [];
  for (const { paragraph, names } of old.paragraphs) {
    if (stillParagraphs.has(normalize(paragraph))) continue;
    // The paragraph's words compared without any marker: one whose sentences keep markers of their own is still it.
    const hits = paragraphsOf(after).filter((p) => normalize(withoutMarkers(p)) === normalize(paragraph));
    (hits.length === 1 && !paragraphMarked(hits[0]!) ? dropped : lost).push({ text: paragraph, names, kind: "paragraph" });
  }
  for (const { sentence, names, inParagraph } of old.sentences) {
    if (stillSentences.has(normalize(sentence))) continue;
    (markRefusal(after, sentence, undefined, { allowMarkedParagraph: inParagraph === true }) === null ? dropped : lost)
      .push({ text: sentence, names, kind: "sentence", ...(inParagraph ? { inParagraph } : {}) });
  }
  return { dropped, lost };
}

/** `text` with a marker naming `names` on `sentence`, or null when it cannot take one (`markRefusal`). */
export function putSentenceMarker(text: string, sentence: string, names: readonly string[], options: { allowMarkedParagraph?: boolean } = {}): string | null {
  if (markRefusal(text, sentence, undefined, options) !== null || names.length === 0) return null;
  const at = text.indexOf(sentence);
  return `${text.slice(0, at)}${withInlineMarker(sentence, names)}${text.slice(at + sentence.length)}`;
}

/** `text` with a marker naming `names` opening the one paragraph that is `paragraph` word for word, or null. */
export function putParagraphMarker(text: string, paragraph: string, names: readonly string[]): string | null {
  const hits = paragraphsOf(text).filter((p) => normalize(withoutMarkers(p)) === normalize(paragraph));
  if (hits.length !== 1 || names.length === 0 || paragraphMarked(hits[0]!)) return null;
  const result = applyParagraphMarks(text, [{ opening: hits[0]!.trimStart().slice(0, 120), knownBy: names }], names, undefined, { trustBookNames: true, allowInnerMarkers: true });
  return result.applied.length === 1 ? result.text : null;
}

/** The text before a marker that took a time's full stop ("At 10:35 a.m (KNOWN ONLY TO …). Mara …"). */
const TIME_CUT = /(?<![\p{L}])[AaPp]\.[Mm] $/u;

interface PlacedMarker { at: number; length: number; marker: string; names: string[]; sentence: string }

/** The paragraphs of `text` with where each starts, on the boundaries `paragraphsOf` uses. */
export function paragraphSpans(text: string): Array<{ start: number; text: string }> {
  const out: Array<{ start: number; text: string }> = [];
  let start = 0;
  for (const boundary of text.matchAll(/\n\s*\n/gu)) {
    out.push({ start, text: text.slice(start, boundary.index) });
    start = boundary.index! + boundary[0].length;
  }
  out.push({ start, text: text.slice(start) });
  return out;
}

/** The sentences of `text` (`sentencesOf`) with where each starts and ends. */
export function sentenceSpans(text: string): Array<{ start: number; end: number; text: string }> {
  const out: Array<{ start: number; end: number; text: string }> = [];
  for (const p of paragraphSpans(text)) {
    let cursor = 0;
    for (const s of sentencesOf(p.text)) {
      const at = p.text.indexOf(s, cursor);
      if (at < 0) continue;
      out.push({ start: p.start + at, end: p.start + at + s.length, text: s });
      cursor = at + s.length;
    }
  }
  return out;
}

/** Each marker of `text` that an earlier sentence split left inside its sentence (`misplacedMarkers`), with where it
 *  stands, the space before it included. A paragraph's own marker, in its label or before its text, is no sentence's. */
function misplacedAt(text: string): PlacedMarker[] {
  const out: PlacedMarker[] = [];
  const spans = sentenceSpans(text);
  for (const p of paragraphSpans(text)) {
    const own = paragraphMarkerOf(p.text)?.own ?? null;
    const ownAt = own ? p.start + p.text.indexOf(own) : -1;
    let lineStart = p.start;
    for (const line of p.text.split("\n")) {
      const { passed } = lineCuts(blankMarkers(line));
      for (const m of line.matchAll(new RegExp(String.raw`\(${MARKER_WORDS} ([^()\n]+)\)`, "gu"))) {
        const at = lineStart + m.index!;
        if (at === ownAt) continue;
        const before = line.slice(0, m.index!);
        const after = line.slice(m.index! + m[0].length);
        const stop = /^[.!?]["”’']?\)?/u.exec(after)?.[0] ?? "";
        // Before its sentence's full stop ("Hold it (KNOWN …). Tell"), or after it ("Hold it. (KNOWN …) Tell").
        const end = m.index! + m[0].length + stop.length;
        const afterStop = stop === "" && /[.!?]["”’']?\)?\s$/u.test(before);
        const beforePassedCut = (stop !== "" || afterStop) && passed.some((cut) => cut.at === end);
        if (!beforePassedCut && !(TIME_CUT.test(before) && after.startsWith("."))) continue;
        const space = before.endsWith(" ") ? 1 : 0;
        const sentence = spans.find((x) => x.start <= at && at < x.end)?.text ?? line.trim();
        out.push({ at: at - space, length: m[0].length + space, marker: m[0], names: markerNames(m[1]!), sentence });
      }
      lineStart += line.length + 1;
    }
  }
  return out;
}

/** The markers an earlier sentence split left inside a sentence: one before a sentence end `sentencesOf` passes over
 *  (it sat inside a quotation or a parenthesis that opens in the middle of a sentence, or after a time that goes on),
 *  and one that took the full stop of a time ("At 10:35 a.m (KNOWN ONLY TO …). Mara left."). Each with its sentence as
 *  the split reads it now. */
export function misplacedMarkers(content: string): Array<{ sentence: string; marker: string }> {
  return misplacedAt(content).map(({ sentence, marker }) => ({ sentence, marker }));
}

const sameNames = (a: readonly string[], b: readonly string[]) => {
  const key = (names: readonly string[]) => [...new Set(names.map((n) => n.trim().toLocaleLowerCase()))].sort().join("\n");
  return key(a) === key(b);
};

/**
 * `content` with each misplaced marker (`misplacedMarkers`) moved to the end of its sentence: taken out where it stands,
 * and put on the sentence's end unless a marker there already names the same people. When the end's marker names other
 * people the marker stays where it is and is listed for a hand decision, since moving it would widen or narrow what the
 * end's marker covers. Only markers move: `withoutMarkers` of the result is the original's.
 */
export function relocateMisplacedMarkers(content: string): { text: string; moved: number; held: Array<{ sentence: string; marker: string }> } {
  let text = content;
  let moved = 0;
  const held: Array<{ sentence: string; marker: string }> = [];
  const isHeld = (m: PlacedMarker) => held.some((h) => h.marker === m.marker && h.sentence === m.sentence);
  for (let step = 0; step < 500; step++) {
    const next = misplacedAt(text).find((m) => !isHeld(m));
    if (!next) break;
    const without = `${text.slice(0, next.at)}${text.slice(next.at + next.length)}`;
    const sentence = sentenceSpans(without).find((s) => s.start <= next.at && next.at <= s.end);
    if (!sentence) { held.push({ sentence: next.sentence, marker: next.marker }); continue; }
    const end = new RegExp(String.raw`\(${MARKER_WORDS} ([^()\n]+)\)[.!?]?["”’']?\)?$`, "u").exec(sentence.text);
    if (end) {
      if (sameNames(markerNames(end[1]!), next.names)) { text = without; moved++; }
      else held.push({ sentence: next.sentence, marker: next.marker });
      continue;
    }
    text = `${without.slice(0, sentence.start)}${withInlineMarker(sentence.text, next.names)}${without.slice(sentence.end)}`;
    moved++;
  }
  return { text, moved, held };
}

export const MARKER_PASS_SYSTEM = `You add inline knowledge markers to ONE entry of a roleplay campaign's lorebook. Every character present in a scene reads this entry as common knowledge, so a sentence that only some characters know needs a marker naming the characters who know it.

You receive the entry's text, the sentences a scan flagged as possibly private, and the characters' names as the scenes write them. You judge only the flagged sentences.

Return ONLY JSON: {"marks":[{"sentence":"<one flagged sentence, copied character for character>","knownBy":["<name>"]}],"paragraphs":[{"opening":"<the first eight or more words of a paragraph, copied character for character>","knownBy":["<name>"]}],"split":["<a flagged sentence to rewrite one fact at a time>"]}

Rules:
- Mark a flagged sentence only when it states a fact that only some characters know: a private conversation, decision or act; a secret; a hidden identity, plan or ability; a fact the sentence says a named character does not know or is not shown learning.
- A sentence that says who does NOT know something still states the secret: mark it with the characters the entry shows knowing it.
- A sentence that says what a character knows, learned, was told, heard or realized states the fact itself: mark it with every character the entry shows knowing that fact, the character it names among them, unless the fact is public.
- Leave unmarked: how something works in general (lore, the rules of the world, an ability's workings), what a place or a person looks like, anything a visitor, a crowd, a broadcast or a public record shows, and a sentence that only says the page has not shown something.
- Leave unmarked a sentence inside quotation marks.
- knownBy: the characters the entry shows knowing that sentence, by the names in the list you are given when they are on it. Leave out anyone the entry does not show knowing, and never name a character the entry does not mention. When unsure, name fewer people or leave the sentence unmarked: naming someone who does not know is a leak, and marking a fact others know makes them act as if they never learned it.
- A flagged sentence that lists several private facts known to different characters ("he does not know A, B or C", or "she knows A, B and C", where some know A and others know C): leave it unmarked and put it in "split". One marker would name only the characters who know every fact, and the others would read as not knowing the fact they do know.
- A paragraph holding a flagged sentence that only some characters know throughout (every sentence of it states their private fact, such as a private meeting's account or a secret told whole): give it once under "paragraphs" by its opening words, instead of marking its sentences one by one. A paragraph that mixes public and private sentences takes sentence marks.
- Copy each sentence exactly as the flagged list gives it. Never change the entry's wording; the markers are inserted for you.
- An empty list of marks is a good answer.`;

export function markerPassUserPrompt(entry: { name: string; tag: string | null; content: string }, sentences: readonly string[], bookNames: readonly string[]): string {
  return `<names>\n${bookNames.join("\n")}\n</names>\n\n<entry name="${entry.name.replace(/"/g, "'")}" tag="${entry.tag ?? ""}">\n${entry.content}\n</entry>\n\n<flagged_sentences>\n${sentences.map((s) => `- ${s}`).join("\n")}\n</flagged_sentences>`;
}
