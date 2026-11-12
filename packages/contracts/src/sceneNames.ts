// The scene block's name rules, shared by the API and the clients. The stored scene keeps the model's raw strings
// ("Ryn (unconscious)"), and every lookup by name (roster, drive sheets, attire, the spotlight) goes through the
// sanitized name ("Ryn"). Pure functions: no I/O, no state.

/** Model-written "nothing here" tokens for a list field, compared in lower case. */
const SCENE_NULL_LIST_TOKENS: ReadonlySet<string> = new Set(["none", "nobody", "no one", "no-one", "n/a", "na", "nil", "null", "empty", "—", "-", "--"]);

// Date and time words that are never a character's name on their own, even bare ("Monday"). Month names and "dawn"
// are deliberately not here: May Ryder, Dawn Hale and a character called June are plausible cast names. Their
// compound date forms ("June 11", "May, 2024") are refused anyway, since a digit or a comma is never name punctuation.
const NEVER_NAME_WORDS: ReadonlySet<string> = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "today", "tomorrow", "yesterday", "morning", "afternoon", "evening", "night", "midnight", "noon", "dusk",
]);

/**
 * A comma list split at commas outside parentheses: "Serena (Cell 6, behind glass), Mara" is two people. A list whose
 * parentheses do not balance, or nest (the name cleaner strips one level), splits at every comma, so an odd note never
 * swallows the names after it. The parts are not trimmed.
 */
export function splitOutsideParentheses(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") {
      if (++depth > 1) return text.split(",");
    } else if (ch === ")") {
      if (depth === 0) return text.split(",");
      depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0) return text.split(",");
  parts.push(text.slice(start));
  return parts;
}

/** A list field's entries: split at commas outside parentheses, trimmed, the null tokens, blanks and repeats dropped.
 *  Each entry is kept as written (notes included); `sanitizeCharacterName` makes a name of it. */
export function splitNameList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed || SCENE_NULL_LIST_TOKENS.has(trimmed.toLowerCase())) return [];
  return [...new Set(splitOutsideParentheses(trimmed).map((s) => s.trim()).filter((s) => s && !SCENE_NULL_LIST_TOKENS.has(s.toLowerCase())))];
}

/**
 * A scene entry as a character's name, or null when it is not one. The scene block is model-written, so date and time
 * fragments and null tokens must never become roster rows or drive sheets.
 *
 * Cleaning: each parenthetical note is replaced by one space ("Ryn (dead)" is "Ryn", "John (Jack) Reese" is
 * "John Reese"), runs of white space become one space, typographic single quotes fold to the ASCII apostrophe
 * ("T’Vara" and "T'Vara" are one character), and trailing periods are list punctuation ("Mara." is "Mara"; an inner
 * period is an abbreviation, "Dr. Ash").
 *
 * Refused: empty or over 100 characters, any digit, a `date:` or `time:` prefix, a bare date or time word, a null
 * token ("None", "Nobody"), punctuation other than ' . - and space (which refuses "May, 2024"), or a first letter that
 * is not a capital (a group description, "two guards"). A name led by a date word ("May Ryder") passes.
 */
export function sanitizeCharacterName(raw: string): string | null {
  const cleaned = raw.replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").replace(/[‘’]/g, "'").trim().replace(/\.+$/, "").trim();
  if (!cleaned || cleaned.length > 100) return null;
  const lower = cleaned.toLocaleLowerCase();
  if (/^(?:date|time)\s*:/i.test(cleaned)) return null;
  if (/\d/.test(cleaned)) return null;
  if (NEVER_NAME_WORDS.has(lower)) return null;
  if (SCENE_NULL_LIST_TOKENS.has(lower)) return null;
  if (!/^[\p{L}][\p{L}\p{M}'.\- ]*$/u.test(cleaned)) return null;
  if (!/^\p{Lu}/u.test(cleaned)) return null;
  return cleaned;
}

/**
 * The present lists as character names, for every comparison and lookup: each entry's sanitized name, or the entry's
 * trimmed text when it is not a name ("two guards"), so a lookup never silently loses an entry; blanks and repeats
 * dropped, first occurrence kept. Comparing raw against sanitized names once put "Ryn (unconscious)" in PRESENT and
 * "Ryn" in NOT PRESENT at once and made every lookup by name miss the character.
 */
export function normalizePresentNames(names: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const text = String(raw ?? "").trim();
    if (!text) continue;
    const name = sanitizeCharacterName(text) ?? text;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}
