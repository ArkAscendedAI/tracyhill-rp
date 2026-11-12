import { WIZARD_DOCUMENT_SECTIONS, type WizardDocument, type WizardDocumentResponse, type WizardDocumentSectionKey } from "@tracyhill-rp/contracts";

/** The text a section's editor starts from: its stored text, or "" when it has none. */
export type DocumentDrafts = Record<WizardDocumentSectionKey, string>;

export function documentDrafts(document: WizardDocument | undefined): DocumentDrafts {
  return Object.fromEntries(WIZARD_DOCUMENT_SECTIONS.map((section) => [section.key, document?.sections[section.key]?.content ?? ""])) as DocumentDrafts;
}

/** The sections whose draft differs from the stored text, each with its new text. */
export function changedSections(document: WizardDocument | undefined, drafts: DocumentDrafts): Partial<Record<WizardDocumentSectionKey, string>> {
  const stored = documentDrafts(document);
  const changed: Partial<Record<WizardDocumentSectionKey, string>> = {};
  for (const section of WIZARD_DOCUMENT_SECTIONS) {
    if (drafts[section.key].trim() !== stored[section.key].trim()) changed[section.key] = drafts[section.key];
  }
  return changed;
}

/** Who wrote a section last, as its label says it. */
export function sectionMark(document: WizardDocument | undefined, key: WizardDocumentSectionKey): string {
  const section = document?.sections[key];
  if (!section?.content.trim()) return "Not filled yet";
  return section.editedBy === "user" ? "Your edit" : "From the interview";
}

/** The stored time of a section, the mark an edit starts from: null for a section never written. */
export function sectionStamp(document: WizardDocument | undefined, key: WizardDocumentSectionKey): string | null {
  return document?.sections[key]?.updatedAt ?? null;
}

/** Whether the stored section changed after the person began editing it (`began`: its stored time then). */
export function rewrittenSince(document: WizardDocument | undefined, key: WizardDocumentSectionKey, began: string | null): boolean {
  return sectionStamp(document, key) !== began;
}

/**
 * The editing marks after a save answered: a section whose draft is still the text that was sent is saved and follows
 * the document again; a section typed into while the save ran keeps its mark, stamped with the saved document's time
 * (so the person's own save never reads as an interview rewrite); a section not sent keeps its mark as it was.
 */
export function editingAfterSave(
  editing: Partial<Record<WizardDocumentSectionKey, string | null>>,
  sent: Partial<Record<WizardDocumentSectionKey, string>>,
  drafts: DocumentDrafts,
  saved: WizardDocument | undefined,
): Partial<Record<WizardDocumentSectionKey, string | null>> {
  const next: Partial<Record<WizardDocumentSectionKey, string | null>> = {};
  for (const key of Object.keys(editing) as WizardDocumentSectionKey[]) {
    if (!(key in sent)) { next[key] = editing[key] ?? null; continue; }
    if (drafts[key] !== sent[key]) next[key] = sectionStamp(saved, key);
  }
  return next;
}

/** How long a lookup may wait for its results before the page stops reading the document again for it. */
export const LOOKUP_STALE_MS = 5 * 60_000;

/** Whether a lookup is still waiting for its results: one asked longer ago than any search takes has not finished
 *  and is not waited on. */
export function lookupsRunning(document: WizardDocument | undefined, now: number = Date.now()): boolean {
  return document?.lookups.some((lookup) => !lookup.ranAt && now - Date.parse(lookup.askedAt) < LOOKUP_STALE_MS) ?? false;
}

/** The facts the document still lists to verify: the lines of its Facts to Verify section. */
export function factsToVerifyCount(document: WizardDocument | undefined): number {
  const text = document?.sections.factsToVerify?.content.trim() ?? "";
  if (!text || /^none\b/i.test(text)) return 0;
  return text.split("\n").filter((line) => line.trim()).length;
}

/** The Wizard Flow panel's one line on the document. */
export function documentSummary(response: WizardDocumentResponse | undefined): string {
  if (!response) return "Campaign document: loading";
  const required = WIZARD_DOCUMENT_SECTIONS.filter((section) => section.required).length;
  const parts = [response.ready
    ? "Campaign document: complete"
    : `Campaign document: ${required - response.missing.length} of ${required} required sections`];
  const facts = factsToVerifyCount(response.document);
  if (facts > 0) parts.push(`${facts} ${facts === 1 ? "fact" : "facts"} to verify`);
  const running = response.document.lookups.filter((lookup) => !lookup.ranAt).length;
  if (running > 0) parts.push(`${running} ${running === 1 ? "lookup" : "lookups"} running`);
  return parts.join(" · ");
}
