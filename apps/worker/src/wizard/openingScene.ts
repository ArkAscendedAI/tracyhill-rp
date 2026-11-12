import { buildSceneTrackingInstruction } from "../../../api/src/domain/chat/sceneParser";
import { extractInlineThinking } from "../../../api/src/domain/chat/inlineThinking";
import { extractWizardBriefSection } from "../../../api/src/domain/wizard/wizardSession";
import type { LorebookCorpusEntry } from "../../../api/src/domain/wizard/wizardRunRepository";
import { WIZARD_V3_OPENING_SCENE_PROMPT } from "./wizardV3Prompts";
import { knowerListText } from "../../../api/src/domain/context/knowerMarkers";

/** What the generator is asked to open on: the brief's Opening Scene section, else its Premise, else the brief. */
export function requestedOpening(brief: string): { text: string; from: "opening" | "premise" | "brief" } {
  const opening = extractWizardBriefSection(brief, "Opening Scene");
  if (opening) return { text: opening, from: "opening" };
  const premise = extractWizardBriefSection(brief, "Premise");
  if (premise) return { text: `No opening scene was chosen. Open on the premise:\n${premise}`, from: "premise" };
  return { text: "No opening scene was chosen. Open on the campaign brief, the setting and the cast.", from: "brief" };
}

// The entries an opening leans on most come first: the always-on entries (the player character's presentation, the
// tone rules), then the cast and the places.
const TAG_ORDER = ["characters", "locations", "factions", "events", "lore", "rules"];

/** The corpus as the generator reads it, whole entries within `budgetChars`, a private entry's heading naming who
 *  knows it; the names of any left out close it. */
export function formatCorpusForOpening(entries: readonly LorebookCorpusEntry[], budgetChars: number): string {
  const rank = (entry: LorebookCorpusEntry) => (entry.isConstant ? -1 : TAG_ORDER.indexOf(entry.tag ?? "") === -1 ? TAG_ORDER.length : TAG_ORDER.indexOf(entry.tag ?? ""));
  const ordered = entries.map((entry, index) => ({ entry, index })).sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index);
  const parts: string[] = [];
  const left: string[] = [];
  let used = 0;
  for (const { entry } of ordered) {
    const knowers = (entry.knownBy ?? []).filter((name) => name.trim() !== "");
    const block = `### ${entry.name}${entry.tag ? ` (${entry.tag})` : ""}${knowers.length > 0 ? `, known only to ${knowerListText(knowers)}` : ""}\n${entry.content.trim()}`;
    if (used + block.length + 2 > budgetChars) { left.push(entry.name); continue; }
    parts.push(block);
    used += block.length + 2;
  }
  if (left.length > 0) parts.push(`(${left.length} more entries are not shown here: ${left.join("; ")})`);
  return parts.join("\n\n");
}

/** The one request that writes the opening scene. */
export function buildOpeningScenePrompt(input: { campaignName: string; brief: string; systemPrompt: string; corpus: readonly LorebookCorpusEntry[]; corpusBudgetChars: number }): string {
  const corpus = formatCorpusForOpening(input.corpus, input.corpusBudgetChars);
  return [
    WIZARD_V3_OPENING_SCENE_PROMPT,
    "",
    `<campaign_name>\n${input.campaignName}\n</campaign_name>`,
    "",
    `<system_prompt>\n${input.systemPrompt.trim()}\n</system_prompt>`,
    "",
    `<lorebook>\n${corpus || "No lorebook entries."}\n</lorebook>`,
    "",
    `<scene_format>\n${buildSceneTrackingInstruction()}\n</scene_format>`,
    "",
    `<campaign_brief>\n${input.brief.trim() || "No brief was recorded."}\n</campaign_brief>`,
    "",
    `<requested_opening>\n${requestedOpening(input.brief).text}\n</requested_opening>`,
  ].join("\n");
}

/** The generated text as the review shows it: inline thinking dropped, as a reply's is. */
export function cleanOpeningScene(text: string): string {
  return extractInlineThinking(text).content.trim();
}

/** The deterministic opening the explicit mock runtime (MOCK_PROVIDER) returns. */
export function stubOpeningScene(campaignName: string): string {
  return [
    "[SCENE]",
    `location: The gates of ${campaignName}`,
    "present:",
    "[/SCENE]",
    "",
    `The story of ${campaignName} begins at its gates. Someone is waiting there for an answer.`,
  ].join("\n");
}
