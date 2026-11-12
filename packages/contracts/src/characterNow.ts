// A character's Now entry, by name (2026-10-09). A character is kept in two "characters" entries: the core ("<Name>")
// and the Now entry ("<Name> — Now"), which holds the present tense. These are the name rules every reader shares (the
// API, the worker and the wizard's lint); the forms and caps are in the API's characterNow.ts.

/** The separator between a characters entry's name and its annotation; the same rule presence resolution reads. */
const ANNOTATION_SPLIT = /\s+[—–-]\s+/;
/** The annotation that marks a character's Now entry. */
export const NOW_ANNOTATION = "Now";

/** The name a characters entry is filed under: its name before the first annotation, as written. */
export function characterBaseName(name: string): string {
  return String(name ?? "").split(ANNOTATION_SPLIT)[0]!.trim();
}

/** The Now entry's name for the character whose entry is named `name`. */
export function nowEntryName(name: string): string {
  return `${characterBaseName(name)} — ${NOW_ANNOTATION}`;
}

/** Whether an entry is a character's Now entry: a "characters" entry whose annotation is exactly "Now". */
export function isNowEntry(entry: { name: string; tag: string | null | undefined }): boolean {
  if (entry.tag?.trim() !== "characters") return false;
  const parts = String(entry.name ?? "").split(ANNOTATION_SPLIT);
  return parts.length === 2 && parts[0]!.trim().length > 0 && parts[1]!.trim().toLowerCase() === NOW_ANNOTATION.toLowerCase();
}
