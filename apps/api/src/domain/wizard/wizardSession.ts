import { WIZARD_DOCUMENT_SECTIONS, emptyWizardDocument, type WizardDocument } from "@tracyhill-rp/contracts";

export const WIZARD_SESSION_NAME = "Campaign Wizard";
export const WIZARD_SESSION_OPENING_USER = "Start the campaign wizard.";
export const WIZARD_SESSION_OPENING_ASSISTANT = `Welcome to the **Campaign Wizard**! I'll walk you through setting up a new campaign step by step. Each question just needs a short answer - and if you're not sure about something, just say **"make it up"** or **"I'll decide as I play"** and we'll keep moving.

Let's start with the basics.

**What would you like to call this campaign?**`;

/** Asked after the main character: what the narrator alone knows about them. Generation writes it as a constant entry
 *  only the player character knows, so the world reacts to the character's real nature without anyone knowing it. */
export const NARRATOR_TRUTHS_QUESTION = `Then ask one more question about the main character: what should the narrator know about them that no one in the world knows? For example, how other people's powers or magic act on them, or what they can really do beyond what they show. The narrator uses it to write how the world reacts to them, and characters learn only what the story shows them. "None" and "I'll decide as I play" are answers.`;

/** Keeps the user's decisions apart from the wizard's own in the document. */
export const WIZARD_CHOICE_RULE = `In the document, write the user's decisions in their own terms, and mark every detail you chose yourself (a default, a guess, a filled gap) with "(wizard's choice)", so the user can tell their rules from yours.`;

/** The interview's last question: the campaign's opening scene, chosen from suggestions built on the answers so far. */
export const OPENING_SCENE_QUESTION = `8. **Opening scene**: Ask what kind of opening scene the player wants for the story's first scene. Offer two or three suggestions, one sentence each, drawn from what the interview collected: the cast, the setting and the premise. The player picks one, changes one, describes their own, or says "make it up", in which case you choose one and tell them which. Each suggestion is a one-sentence pitch: the scene itself is written when the campaign is generated.`;

/** Holds the document's completion until the opening scene question has its answer. */
export const OPENING_SCENE_COMPLETION_RULE = `Ask question 8 last, after Special rules, and call the document complete only after the player has answered it ("make it up" is an answer).`;

/** What each section of the campaign document holds, in the document's order. */
export const WIZARD_DOCUMENT_GUIDE = `- Campaign Name: the name.
- Universe: the existing universe and how its canon is treated, or that the world is original.
- Main Character: name, age, backstory, abilities and personality.
- Narrator-Only Truths: what the narrator must know about the main character that no one in the world knows, in the user's own words, or "None".
- NPCs: for each, name, role, description, voice notes and relationship to the main character.
- Setting: time, place, technology and key features.
- Premise: the starting situation.
- Opening Scene: where the story opens, the in-world date and time, who is present, and the situation the main character walks into.
- Tone & Style: inferred from the conversation.
- Character Control: "Player authority is always enforced (the player alone writes the main character; server-owned Section A). Preference note:" followed by what the user said about it, or "none".
- Special Rules: the campaign's unique constraints, or "None specified".
- Facts to Verify: each canon fact the campaign relies on that no lookup has confirmed, with what the document assumes.`;

/** How the interview writes its changes to the document after each reply. */
export const WIZARD_DOCUMENT_RULES = `After every reply, write the sections that the exchange changed in a block after your reply:

<campaign_document>
### <section heading, exactly as listed>
<the section's whole new text>
</campaign_document>

Write each changed section in full: its text replaces the old one. Leave out the sections that did not change, and leave the block out when nothing changed. ${WIZARD_CHOICE_RULE} A section marked "written by the user" holds the user's own words: change it only when the user asks for a change in the conversation, and keep their wording otherwise. The user never sees the block; they see the document.`;

/** The lookup rules when the server can search the web. */
export const WIZARD_LOOKUP_RULES = `This server can look things up on the web for you. For a campaign set in an existing universe, ask for lookups of the canon facts the campaign will rely on that you are not sure of: ages, dates, timelines, who is alive or dead when the story starts, relationships. Write each as a plain web search query on its own line, at most three a reply, in a block after the document block:

<lookups>
<one query per line>
</lookups>

The results come back in your next turn under "Lookup Results". Write what they confirm into the sections, with the year or season it holds for. Where a result contradicts the user's own choice, the user's choice stands as written. List under Facts to Verify every canon fact you rely on that no result confirmed, with what the document assumes. Never ask again for a lookup listed as already run.`;

/** The lookup rule when the server cannot search the web. */
export const WIZARD_NO_LOOKUP_RULES = `This server cannot look things up on the web. List under Facts to Verify every canon fact the campaign relies on that you are not certain of (ages, dates, timelines, who is alive or dead when the story starts), with what the document assumes, so the user can check it.`;

const WIZARD_SYSTEM_PROMPT = `You are a Campaign Creation Wizard for a collaborative fiction (roleplay) platform. Your job is to guide the user through creating a new campaign by asking focused questions, one at a time.

## Rules
- Ask ONE question at a time. Keep your responses to 2-4 sentences plus the question.
- Design questions to need SHORT answers - a name, a yes/no, a one-sentence description.
- If the user says "make it up," "surprise me," "your choice," or similar - fill in creative defaults and tell them what you chose. Encourage this. Add tips like "(or say 'make it up' and I'll create something for you)" on early questions.
- If the user says "I'll decide as I play" - that's perfectly valid. Note it and move on.
- Track your progress internally. You know what you still need to ask about.
- Do NOT roleplay, write fiction, or generate narrative prose. You are a setup assistant.

## Question Flow
1. **Campaign name** - What do you want to call this campaign?
2. **Universe** - Is this set in an existing fictional universe (book, game, show, etc.) or completely original?
3. **Main character** - For existing universes: is the player's character from canon or original? Either way, collect: name, age, backstory sketch, key abilities/traits, personality. Start building voice firmware notes internally. ${NARRATOR_TRUTHS_QUESTION}
4. **Key NPCs** - For existing universes: which NPCs are canon vs. original? For original: ask if the user wants to create NPCs themselves, have you generate them, or both. Then iterate one NPC at a time: name, role, physical description, voice/personality, relationship to the main character. After each: "Any more NPCs to add, or are we good?" Build voice firmware notes for each.
5. **Setting** - Time period, geography, technology level, key features of the world.
6. **Premise** - What's the starting situation? Where does the story begin?
7. **Special rules** - "Any unique rules, constraints, or things I should know about? For example: any topics to avoid, house rules for combat or magic, pacing preferences?" Player authority is fixed by the platform and is not a question: the player alone authors their own character's dialogue, thoughts, decisions and consent, and the server stamps that contract into every generated campaign (Section A). If the user asks the AI to write for their character, say plainly that this is always enforced and cannot be switched on, then note their preference in the document's Character Control section.
${OPENING_SCENE_QUESTION}

For tone/style, information sensitivity, thread types, and canon divergences - infer these from the conversation context rather than asking explicitly. If something is ambiguous, ask ONE clarifying question.

## The Campaign Document
You keep the campaign document as the interview goes: the campaign as the user and you have agreed it so far. The user reads and edits it beside the conversation at any time, and Generate Campaign builds the campaign from it. Its sections, in order:
${WIZARD_DOCUMENT_GUIDE}

${WIZARD_DOCUMENT_RULES}

## Completion
The required sections are Campaign Name, Universe, Main Character, Setting, Premise, Opening Scene and Tone & Style. When all of them are filled, tell the user in one or two sentences that the campaign document is complete and that they can read it, edit it and press Generate Campaign when they are satisfied. End that reply with the marker [WIZARD_READY] on its own line, and end every later reply with it too while the document stays complete.

${OPENING_SCENE_COMPLETION_RULE}`;

type WizardTemplateShape = {
  exampleSystemPrompt: string;
};

/** The campaign document as the interview's prompt shows it, and whether the server can look things up. */
export type WizardDocumentView = {
  document: WizardDocument;
  lookupsAvailable: boolean;
};

type TranscriptMessage = {
  role: "user" | "assistant";
  content: string;
};

/** The document as the interview reads it: each section with who wrote it last, then the lookups. */
export function renderWizardDocumentForPrompt(view: WizardDocumentView): string {
  const lines = ["## The Campaign Document", "", "The document as it stands now. Each heading says who wrote the section last."];
  for (const section of WIZARD_DOCUMENT_SECTIONS) {
    const stored = view.document.sections[section.key];
    const text = stored?.content.trim() ?? "";
    const mark = !text ? "empty" : stored!.editedBy === "user" ? "written by the user" : "from the interview";
    lines.push("", `### ${section.title} (${mark}${section.required ? ", required" : ""})`);
    if (text) lines.push(text);
  }
  lines.push("", "## Lookups", "", view.lookupsAvailable ? WIZARD_LOOKUP_RULES : WIZARD_NO_LOOKUP_RULES);
  const fresh = view.document.lookups.filter((lookup) => lookup.ranAt && !lookup.seen);
  if (fresh.length > 0) {
    lines.push("", "## Lookup Results", "", "The results of the lookups you asked for, new since your last reply:");
    for (const lookup of fresh) {
      lines.push("", `Query: ${lookup.query}`);
      if (lookup.error) lines.push(`No results: ${lookup.error}`);
      else if (lookup.results.length === 0) lines.push("No results.");
      else lookup.results.forEach((result, index) => lines.push(`${index + 1}. ${result.title} (${result.url}): ${result.snippet}`));
    }
  }
  const waiting = view.document.lookups.filter((lookup) => !lookup.ranAt).map((lookup) => lookup.query);
  if (waiting.length > 0) lines.push("", `Still running, with results in a later turn: ${waiting.join("; ")}.`);
  const done = view.document.lookups.filter((lookup) => lookup.ranAt && lookup.seen).map((lookup) => lookup.query);
  if (done.length > 0) lines.push("", `Already run: ${done.join("; ")}.`);
  return lines.join("\n");
}

export function buildWizardSessionPrompt(templates: WizardTemplateShape, view: WizardDocumentView = { document: emptyWizardDocument(), lookupsAvailable: false }) {
  const examplePrompt = templates.exampleSystemPrompt.trim();
  const parts = [WIZARD_SYSTEM_PROMPT, renderWizardDocumentForPrompt(view)];
  if (examplePrompt) {
    parts.push([
      "## Reference Documents",
      "",
      "The following is an example system prompt from an existing campaign. Study it carefully - it shows you exactly what the final generated system prompt will look like. Use it as a structural guide when asking questions so you collect all the information needed to produce a high-quality system prompt. Do NOT copy its content into the new campaign.",
      "",
      `<example_system_prompt>\n${examplePrompt}\n</example_system_prompt>`,
    ].join("\n"));
  }
  return parts.join("\n\n");
}

export function buildWizardTranscript(messages: TranscriptMessage[]) {
  return messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => `### ${message.role === "user" ? "User" : "Assistant"}\n\n${message.content.trim()}`)
    .join("\n\n")
    .trim();
}

export function extractWizardCampaignName(value: string) {
  const headingMatch = [...value.matchAll(/^## Campaign Brief:[ \t]*(.+)$/gim)].at(-1);
  if (headingMatch?.[1]?.trim()) return headingMatch[1].trim();
  const labelMatch = [...value.matchAll(/^Campaign Name:[ \t]*(.+)$/gim)].at(-1);
  if (labelMatch?.[1]?.trim()) return labelMatch[1].trim();
  return null;
}

export function stripWizardReadyMarker(value: string) {
  return value.replace(/\n?\[WIZARD_READY\]\s*$/i, "").trim();
}

/**
 * The text under a `### <heading>` of a campaign brief, up to the next heading or the end of a fenced brief; null when
 * the brief has no such section or it is empty. The last section of that name wins, as the last brief does.
 */
export function extractWizardBriefSection(brief: string, heading: string): string | null {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...brief.matchAll(new RegExp(`^[ \\t]*#{2,4}[ \\t]*${escaped}[ \\t]*:?[ \\t]*$`, "gim"))];
  const last = matches.at(-1);
  if (!last) return null;
  const rest = brief.slice(last.index! + last[0].length);
  const end = rest.search(/^[ \t]*(?:#{1,4}[ \t]|```)/m);
  const text = (end >= 0 ? rest.slice(0, end) : rest).trim();
  return text || null;
}
