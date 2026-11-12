import type { ScoredCandidate } from "./budgetPruner";
import { coresOfNowEntries } from "./characterNow";
import { knowerIndex, knowsEntry, matchingKnower, type KnowerRouting } from "./knowers";

/** `routing` (from the scoring job) lets a knower name match the present character it names in another form ("Mara"
 *  for "Mara Venn", "Hale" for "Bram Hale") and makes a present character a knower of their own character
 *  entries; without it, names match as written or by name key (knowers.ts). */
export function renderRetrievedContext(candidates: ScoredCandidate[], presentCharacters: string[], routing?: KnowerRouting | null): string | null {
  if (candidates.length === 0) return null;
  const index = knowerIndex(routing);

  const sceneKnowledge: ScoredCandidate[] = [];
  const narratorOnly: ScoredCandidate[] = [];

  for (const c of candidates) {
    const knownBy: string[] | null = c.entry.knownBy ?? null;
    if (!knownBy || knownBy.length === 0) {
      // Unrestricted entry — free scene knowledge regardless of who's present.
      sceneKnowledge.push(c);
      continue;
    }
    // Restricted entry. Free scene knowledge ONLY when EVERY present character is
    // a knower — otherwise a co-present non-knower would leak the secret. With an
    // empty scene we cannot establish that all present characters know it, so a
    // narrator-only entry must NOT be downgraded to free scene knowledge.
    const allPresentKnow = presentCharacters.length > 0
      && presentCharacters.every(p => knowsEntry(c.entry.id, knownBy, p, index));
    (allPresentKnow ? sceneKnowledge : narratorOnly).push(c);
  }

  const sections: string[] = [];

  if (sceneKnowledge.length > 0) {
    sections.push("# Scene Knowledge\n");
    sections.push("The following is established canon known by characters currently present, except the sentences and paragraphs marked KNOWN ONLY TO, which only the characters they name know. Use the rest freely in dialogue and reactions.\n");
    for (const c of sortByTagAndOrder(sceneKnowledge)) {
      const suffix = c.entry.tag && c.entry.tag !== "general" ? ` (${c.entry.tag})` : "";
      sections.push(`## ${c.entry.name}${suffix}`);
      sections.push(c.entry.content);
      sections.push("");
    }
  }

  if (narratorOnly.length > 0) {
    sections.push("# Narrator-Only Knowledge\n");
    sections.push("You need this to write the scene accurately, but characters NOT listed in KNOWN BY must not reference, react to, or hint at this information, beyond what the transcript shows them learning.\n");
    for (const c of sortByTagAndOrder(narratorOnly)) {
      const knownBy: string[] = c.entry.knownBy!;
      const notKnown = presentCharacters.filter(p => !knowsEntry(c.entry.id, knownBy, p, index));
      const suffix = c.entry.tag && c.entry.tag !== "general" ? ` (${c.entry.tag})` : "";
      sections.push(`## ${c.entry.name}${suffix}`);
      sections.push(`**KNOWN BY:** ${knowerLabels(c.entry.id, knownBy, presentCharacters, index).join(", ")} · **NOT KNOWN BY PRESENT:** ${notKnown.join(", ")}`);
      sections.push(c.entry.content);
      sections.push("");
    }
  }

  return sections.length > 0 ? sections.join("\n").trim() : null;
}

/** The knower list as the composer reads it: a knower who is present is written as the scene names them ("Mara" →
 *  "Mara Venn"), and a present character whose own entry this is joins the list. Everyone else keeps their name as
 *  written. */
function knowerLabels(entryId: string, knownBy: readonly string[], presentCharacters: readonly string[], index: ReturnType<typeof knowerIndex>): string[] {
  const labels = [...knownBy];
  for (const present of presentCharacters) {
    const matched = matchingKnower(knownBy, present, index);
    if (matched !== null) {
      const at = labels.indexOf(matched);
      if (at >= 0) labels[at] = present;
    } else if (index.owns(present, entryId)) {
      labels.push(present);
    }
  }
  return [...new Set(labels)];
}

function sortByTagAndOrder(candidates: ScoredCandidate[]): ScoredCandidate[] {
  return withNowAfterCore([...candidates].sort((a, b) => {
    const tagA = a.entry.tag || "general";
    const tagB = b.entry.tag || "general";
    if (tagA !== tagB) return tagA.localeCompare(tagB);
    return a.entry.insertionOrder - b.entry.insertionOrder;
  }));
}

/** Each character's Now entry directly after their core when both are in the list (`coresOfNowEntries`), so the
 *  composer reads the person in one place. Every other entry keeps its place. */
function withNowAfterCore(sorted: ScoredCandidate[]): ScoredCandidate[] {
  const coreOf = coresOfNowEntries(sorted.map((c) => c.entry));
  if (coreOf.size === 0) return sorted;
  const after = new Map<ScoredCandidate["entry"], ScoredCandidate[]>();
  for (const c of sorted) {
    const core = coreOf.get(c.entry);
    if (core) after.set(core, [...(after.get(core) ?? []), c]);
  }
  return sorted.flatMap((c) => (coreOf.has(c.entry) ? [] : [c, ...(after.get(c.entry) ?? [])]));
}
