/** One top-level section of a campaign system prompt: its "## " heading line and the text after it up to the next
 *  such heading, with the line breaks that end it. */
export interface PromptSection {
  heading: string;
  text: string;
}

const HEADING = /^ {0,3}##[ \t]+\S/;
const FENCE_OPENER = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const SUBHEADING = /^ {0,3}###[ \t]+\S/;
const SEPARATOR = /\n[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
/** A short line wrapped in brackets, parentheses or an HTML comment, or opening with an ellipsis: the shapes a model
 *  writes for text it left out. */
const WRAPPED_LINE = /^[ \t]*(?:\[(.*)\]|\((.*)\)|<!--(.*)-->|((?:\.{3}|…).*))[ \t]*$/;
const PLACEHOLDER_WORDS = /\b(?:unchanged|omitted|as before|same as|remain(?:s|ing)?|rest of|truncated|elided|not shown)\b/i;
const CLOSING_SEPARATOR = /(\s*\n)([ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*)$/;

/** Whether a line stands for text it left out ("[Rest of section unchanged]", "<!-- rules unchanged -->"). */
function placeholderLine(line: string): boolean {
  if (line.trim().length > 80) return false;
  const wrapped = WRAPPED_LINE.exec(line);
  if (!wrapped) return false;
  const inner = (wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? wrapped[4] ?? "").trim();
  return PLACEHOLDER_WORDS.test(inner) || /^(?:\.{3}|…)|(?:\.{3}|…)$/.test(inner) && !/[a-z]{3}/i.test(inner.replace(/\.{3}|…/g, ""));
}

const ELISION = /^[ \t]*(?:\[?(?:\.{3}|…)\]?|\(?(?:the )?(?:rest|remainder|remaining [a-z ]+|other [a-z ]+|everything else)(?: of [a-z ]+)?(?: is| are| stays?| remains?)? unchanged\.?\)?|\(?same as before\.?\)?)[ \t]*$/im;

/** The indexes of the lines inside a fenced code block: an opener of three or more backticks (with no backtick after
 *  them on its line) or tildes, through the first later line of the same character at least as long with nothing
 *  else on it. An opener that never closes is ordinary text. */
function fencedLines(lines: readonly string[]): Set<number> {
  const inside = new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    const open = lines[index]!.match(FENCE_OPENER);
    if (!open) continue;
    const fence = open[1]!;
    if (fence[0] === "`" && open[2]!.includes("`")) continue;
    const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`);
    let end = -1;
    for (let next = index + 1; next < lines.length; next += 1) {
      if (close.test(lines[next]!)) { end = next; break; }
    }
    if (end < 0) continue;
    for (let line = index; line <= end; line += 1) inside.add(line);
    index = end;
  }
  return inside;
}

/** A prompt split at its top-level "## " heading lines. A "###" line is not one, and neither is a "## " line inside a
 *  fenced code block. `preamble` is the text before the first heading. Joining the preamble and every section's text
 *  gives the prompt back unchanged. */
export function promptSections(prompt: string): { preamble: string; sections: PromptSection[] } {
  const lines = prompt.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const bare = lines.map((line) => line.replace(/\r?\n$/, ""));
  const fenced = fencedLines(bare);
  let preamble = "";
  const sections: PromptSection[] = [];
  lines.forEach((line, index) => {
    if (!fenced.has(index) && HEADING.test(bare[index]!)) {
      sections.push({ heading: bare[index]!.trim(), text: line });
      return;
    }
    if (sections.length === 0) preamble += line;
    else sections[sections.length - 1]!.text += line;
  });
  return { preamble, sections };
}

/** A heading compared without its "##", emphasis marks, its case, or differences in spacing, quote marks and dashes. */
export function headingKey(heading: string): string {
  return heading
    .replace(/^\s*##\s+/, "")
    .replace(/[*_`]/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, "\"")
    .replace(/[‐‑‒–—]/g, "-")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase();
}

/** Every "## " heading line of a text in order, code blocks or not, by `headingKey`. */
function headingLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => HEADING.test(line)).map(headingKey);
}

/** The "###" heading lines of a text, as written. */
export function subheadings(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => SUBHEADING.test(line)).map((line) => line.trim());
}

/** A section's heading line with its line break, and the text under it. */
function splitHeading(text: string): { headingLine: string; body: string } {
  const lineEnd = text.indexOf("\n");
  return lineEnd < 0 ? { headingLine: `${text}\n`, body: "" } : { headingLine: text.slice(0, lineEnd + 1), body: text.slice(lineEnd + 1) };
}

/** Text compared without differences in whitespace. */
function sameText(a: string, b: string): boolean {
  return a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
}

export interface SectionChange {
  heading: string;
  before: number;
  after: number;
  /** "###" headings the section had that its new text lacks. */
  droppedSubheadings: string[];
}

export type SectionSplice =
  | { ok: true; prompt: string; changed: SectionChange[] }
  | { ok: false; reason: string };

/** `current` with each section of `edits` in place of the section under the same heading. The heading line stays as
 *  `current` writes it, and so do the blank lines after it, the line breaks at the section's end and the prompt's line
 *  endings. Every other section, and the text before the first heading, stays as it was. Text in `edits` before its
 *  first heading belongs to no section and is left out, and so is a separator line ("---") ending a returned section
 *  whose original does not end with one. A returned section that differs from the original only in whitespace is no
 *  change. Refused when `edits` has no section, names a heading `current` lacks or holds twice, names one heading
 *  twice, gives a section nothing under its heading, stands a line for elided text ("…", "rest unchanged"), or would
 *  leave the prompt with other "## " headings than it had. */
export function spliceSections(current: string, edits: string): SectionSplice {
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const base = promptSections(current);
  const update = promptSections(edits.replace(/\r\n/g, "\n"));
  if (update.sections.length === 0) return { ok: false, reason: "the update returned no section" };
  const indexByKey = new Map<string, number[]>();
  base.sections.forEach((section, index) => {
    const key = headingKey(section.heading);
    indexByKey.set(key, [...(indexByKey.get(key) ?? []), index]);
  });
  const next = base.sections.map((section) => section.text);
  const seen = new Set<string>();
  const changed: SectionChange[] = [];
  for (const edit of update.sections) {
    const key = headingKey(edit.heading);
    const at = indexByKey.get(key);
    if (!at) return { ok: false, reason: `the update returned a section the prompt does not have: "${edit.heading}"` };
    if (at.length > 1) return { ok: false, reason: `the prompt has ${at.length} sections headed "${edit.heading}"` };
    if (seen.has(key)) return { ok: false, reason: `the update returned "${edit.heading}" twice` };
    seen.add(key);
    const original = base.sections[at[0]!]!;
    const { headingLine, body: originalBody } = splitHeading(original.text);
    let body = splitHeading(edit.text).body.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
    if (SEPARATOR.test(`\n${body}`) && !SEPARATOR.test(`\n${originalBody.replace(/\s+$/, "")}`)) {
      body = `\n${body}`.replace(SEPARATOR, "").replace(/^\n/, "").replace(/\s+$/, "");
    }
    if (!body.trim()) return { ok: false, reason: `the update returned "${edit.heading}" with nothing under it` };
    if (ELISION.test(body) || body.split("\n").some(placeholderLine)) return { ok: false, reason: `the update left part of "${edit.heading}" out, with a line standing for it` };
    // A section that closed with a separator line keeps it when the update leaves it off.
    const closing = CLOSING_SEPARATOR.exec(originalBody.replace(/\s+$/, ""));
    if (closing && !SEPARATOR.test(`\n${body}`)) body = `${body}${closing[1]!.replace(/\r\n/g, "\n")}${closing[2]}`;
    if (sameText(body, originalBody)) continue;
    const blank = originalBody.trim() === "";
    const lead = blank ? "\n" : originalBody.match(/^(?:[ \t]*\r?\n)*/)![0];
    const ending = blank ? (at[0]! < base.sections.length - 1 ? "\n\n" : "\n") : originalBody.match(/\s*$/)![0];
    next[at[0]!] = `${headingLine}${lead}${body.replace(/\n/g, eol)}${ending}`;
    changed.push({
      heading: original.heading,
      before: originalBody.trim().length,
      after: body.trim().length,
      droppedSubheadings: subheadings(originalBody).filter((heading) => !subheadings(body).includes(heading)),
    });
  }
  const prompt = base.preamble + next.join("");
  const was = headingLines(current);
  const now = headingLines(prompt);
  if (was.join("\n") !== now.join("\n")) {
    const lost = was.filter((heading) => !now.includes(heading));
    return { ok: false, reason: lost.length ? `the update would lose the prompt's sections ${lost.map((h) => `"${h}"`).join(", ")}` : "the update would change the prompt's \"## \" headings" };
  }
  return { ok: true, prompt, changed };
}
