import { z } from "zod";

// The campaign wizard's document: the campaign as its interview has agreed it so far, kept beside the conversation of
// a wizard session. After each answer the interview rewrites the sections the answer changes, the person can edit any
// section, Generate Campaign reads the whole document, and the web lookups the interview asks for keep their results in
// it. The interview writes its changes in blocks after its reply, which the server takes out of the reply before anyone
// sees it.

/** The document's sections in order: each one's key, its heading, and whether Generate Campaign needs it filled. */
export const WIZARD_DOCUMENT_SECTIONS = [
  { key: "campaignName", title: "Campaign Name", required: true },
  { key: "universe", title: "Universe", required: true },
  { key: "mainCharacter", title: "Main Character", required: true },
  { key: "narratorTruths", title: "Narrator-Only Truths", required: false },
  { key: "npcs", title: "NPCs", required: false },
  { key: "setting", title: "Setting", required: true },
  { key: "premise", title: "Premise", required: true },
  { key: "openingScene", title: "Opening Scene", required: true },
  { key: "toneStyle", title: "Tone & Style", required: true },
  { key: "characterControl", title: "Character Control", required: false },
  { key: "specialRules", title: "Special Rules", required: false },
  { key: "factsToVerify", title: "Facts to Verify", required: false },
] as const;

export type WizardDocumentSectionKey = (typeof WIZARD_DOCUMENT_SECTIONS)[number]["key"];

const SECTION_KEYS = WIZARD_DOCUMENT_SECTIONS.map((section) => section.key) as [WizardDocumentSectionKey, ...WizardDocumentSectionKey[]];
export const wizardDocumentSectionKeySchema = z.enum(SECTION_KEYS);

/** The longest a section may be. */
export const WIZARD_DOCUMENT_SECTION_MAX_CHARS = 20_000;
/** The most lookups one reply may ask for. */
export const WIZARD_LOOKUPS_PER_REPLY = 3;
/** The most lookups a document keeps; the oldest go first. */
export const WIZARD_LOOKUPS_KEPT = 30;
/** The most results a lookup keeps. */
export const WIZARD_LOOKUP_RESULTS = 5;
/** The longest query a lookup runs. */
export const WIZARD_LOOKUP_QUERY_MAX_CHARS = 200;

export const wizardDocumentSectionSchema = z.object({
  content: z.string(),
  // Who wrote it last: the interview, or the person in the document.
  editedBy: z.enum(["wizard", "user"]),
  updatedAt: z.string(),
});
export type WizardDocumentSection = z.infer<typeof wizardDocumentSectionSchema>;

export const wizardLookupResultSchema = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string(),
});
export type WizardLookupResult = z.infer<typeof wizardLookupResultSchema>;

export const wizardLookupSchema = z.object({
  id: z.string(),
  query: z.string(),
  askedAt: z.string(),
  // When it ran; null while it waits to.
  ranAt: z.string().nullable(),
  results: z.array(wizardLookupResultSchema),
  // Why it has no results, in the words the person is shown; null when it ran.
  error: z.string().nullable(),
  // Whether the interview has been shown its results.
  seen: z.boolean(),
});
export type WizardLookup = z.infer<typeof wizardLookupSchema>;

export const wizardDocumentSchema = z.object({
  sections: z.record(wizardDocumentSectionKeySchema, wizardDocumentSectionSchema).default({}),
  lookups: z.array(wizardLookupSchema).default([]),
});
export type WizardDocument = z.infer<typeof wizardDocumentSchema>;

export const wizardDocumentResponseSchema = z.object({
  sessionId: z.string(),
  document: wizardDocumentSchema,
  // Every required section is filled, so Generate Campaign can start.
  ready: z.boolean(),
  // The headings of the required sections still empty.
  missing: z.array(z.string()),
  // Whether this server can look things up on the web.
  lookupsAvailable: z.boolean(),
});
export type WizardDocumentResponse = z.infer<typeof wizardDocumentResponseSchema>;

/** The person's edit: the sections it changes, each with its whole new text. */
export const updateWizardDocumentRequestSchema = z.object({
  sections: z.record(wizardDocumentSectionKeySchema, z.string().max(WIZARD_DOCUMENT_SECTION_MAX_CHARS)),
});
export type UpdateWizardDocumentRequest = z.infer<typeof updateWizardDocumentRequestSchema>;

/** An empty document. */
export function emptyWizardDocument(): WizardDocument {
  return { sections: {}, lookups: [] };
}

/** A section's text, trimmed; "" when it has none. */
export function wizardDocumentText(document: WizardDocument, key: WizardDocumentSectionKey): string {
  return document.sections[key]?.content.trim() ?? "";
}

/** The headings of the required sections that are still empty. */
export function wizardDocumentMissing(document: WizardDocument): string[] {
  return WIZARD_DOCUMENT_SECTIONS.filter((section) => section.required && !wizardDocumentText(document, section.key)).map((section) => section.title);
}

/** Whether the document holds anything at all. */
export function wizardDocumentHasContent(document: WizardDocument): boolean {
  return WIZARD_DOCUMENT_SECTIONS.some((section) => wizardDocumentText(document, section.key));
}

/**
 * The document as the campaign brief generation reads: "## Campaign Brief: <name>", then each other section under its
 * `###` heading, an empty one reading "(not decided)". These are the brief's own headings, so whatever reads a brief's
 * campaign name or opening scene reads the document's.
 */
export function renderWizardDocumentBrief(document: WizardDocument): string {
  const name = wizardDocumentText(document, "campaignName") || "Untitled";
  const lines = [`## Campaign Brief: ${name}`];
  for (const section of WIZARD_DOCUMENT_SECTIONS) {
    if (section.key === "campaignName") continue;
    lines.push(`### ${section.title}`, wizardDocumentText(document, section.key) || "(not decided)");
  }
  return lines.join("\n");
}

/** A heading as written, folded for matching: case, "&" against "and", and anything not a letter or digit. */
function headingKey(title: string): string {
  return title.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
}

const SECTION_BY_HEADING = new Map<string, WizardDocumentSectionKey>(WIZARD_DOCUMENT_SECTIONS.map((section) => [headingKey(section.title), section.key]));

/** The section a heading names, or null. */
export function wizardDocumentSectionForHeading(title: string): WizardDocumentSectionKey | null {
  return SECTION_BY_HEADING.get(headingKey(title.replace(/:\s*$/, ""))) ?? null;
}

export const WIZARD_DOCUMENT_TAG = "campaign_document";
export const WIZARD_LOOKUPS_TAG = "lookups";
const BLOCK_TAGS = [WIZARD_DOCUMENT_TAG, WIZARD_LOOKUPS_TAG];

/** A reply of the interview, split: what the person reads, the sections it rewrites and the lookups it asks for. */
export interface ParsedWizardReply {
  visible: string;
  sections: Array<{ key: WizardDocumentSectionKey; content: string }>;
  /** Headings in the document block that name no section. */
  unknownHeadings: string[];
  lookups: string[];
}

/** The text inside each `<tag>…</tag>` of `text` (an unclosed one runs to the end), and the text with them taken out. */
function takeBlocks(text: string, tag: string): { inner: string[]; rest: string } {
  const inner: string[] = [];
  let rest = text;
  for (;;) {
    const open = rest.search(new RegExp(`<${tag}>`, "i"));
    if (open < 0) break;
    const afterOpen = open + tag.length + 2;
    const closeMatch = new RegExp(`</${tag}>`, "i").exec(rest.slice(afterOpen));
    const end = closeMatch ? afterOpen + closeMatch.index : rest.length;
    inner.push(rest.slice(afterOpen, end));
    rest = rest.slice(0, open) + rest.slice(closeMatch ? end + closeMatch[0].length : rest.length);
  }
  return { inner, rest };
}

/** The line an interview reply ends with while the document is complete; a client from before the document gates on it. */
export const WIZARD_READY_MARKER = "[WIZARD_READY]";

/**
 * Splits an interview reply. Each `<campaign_document>` block holds sections under `### <heading>` lines (or `##`),
 * each the section's whole new text; each `<lookups>` block holds one web search query per line (a leading "- " is
 * dropped). The visible reply is everything outside the blocks.
 */
export function parseWizardReply(text: string): ParsedWizardReply {
  const documentBlocks = takeBlocks(text, WIZARD_DOCUMENT_TAG);
  const lookupBlocks = takeBlocks(documentBlocks.rest, WIZARD_LOOKUPS_TAG);
  const sections = new Map<WizardDocumentSectionKey, string>();
  const unknownHeadings: string[] = [];
  // The completion marker belongs to the reply the person reads, wherever the reply put it.
  let markerInBlock = false;
  for (const block of documentBlocks.inner) {
    let heading: string | null = null;
    let body: string[] = [];
    const flush = () => {
      if (heading === null) return;
      const key = wizardDocumentSectionForHeading(heading);
      if (key) sections.set(key, body.join("\n").trim());
      else if (heading.trim()) unknownHeadings.push(heading.trim());
    };
    for (const line of block.split("\n")) {
      if (line.trim() === WIZARD_READY_MARKER) {
        markerInBlock = true;
        continue;
      }
      const match = /^\s*#{2,4}\s+(.+?)\s*$/.exec(line);
      if (match) {
        flush();
        heading = match[1]!;
        body = [];
      } else if (heading !== null) {
        body.push(line);
      }
    }
    flush();
  }
  const lookups: string[] = [];
  for (const block of lookupBlocks.inner) {
    for (const line of block.split("\n")) {
      const query = line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").trim();
      if (query === WIZARD_READY_MARKER) {
        markerInBlock = true;
        continue;
      }
      if (query && !lookups.some((known) => known.toLowerCase() === query.toLowerCase())) lookups.push(query);
    }
  }
  let visible = lookupBlocks.rest.replace(/\n{3,}/g, "\n\n").trim();
  if (markerInBlock && !visible.includes(WIZARD_READY_MARKER)) visible = visible ? `${visible}\n\n${WIZARD_READY_MARKER}` : WIZARD_READY_MARKER;
  return {
    visible,
    sections: [...sections].map(([key, content]) => ({ key, content })),
    unknownHeadings,
    lookups,
  };
}

/**
 * The part of a streaming interview reply the person may see so far: everything before the first block, less any
 * trailing text that could still become a block's opening tag ("<camp", "<look"). `final`: the reply is complete, so
 * nothing is held back but the blocks.
 */
export function wizardVisiblePrefix(text: string, final = false): string {
  let cut = text.length;
  for (const tag of BLOCK_TAGS) {
    const at = text.toLowerCase().indexOf(`<${tag}>`);
    if (at >= 0 && at < cut) cut = at;
  }
  if (cut < text.length || final) return text.slice(0, cut);
  const lastOpen = text.lastIndexOf("<");
  if (lastOpen >= 0) {
    const tail = text.slice(lastOpen + 1).toLowerCase();
    if (BLOCK_TAGS.some((tag) => `${tag}>`.startsWith(tail))) return text.slice(0, lastOpen);
  }
  return text;
}
