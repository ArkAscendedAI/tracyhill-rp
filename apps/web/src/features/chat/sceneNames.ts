// The scene's name rules are the server's own, from the shared contracts: the stored scene keeps the model's raw
// strings ("Ryn (unconscious)"), and every lookup by name (drive sheets, attire, the spotlight) goes through the
// normalized name ("Ryn").
import { normalizePresentNames } from "@tracyhill-rp/contracts";

export { normalizePresentNames, sanitizeCharacterName, splitNameList, splitOutsideParentheses } from "@tracyhill-rp/contracts";

/** The newest scene's present and present-unaware characters, as names, from the transcript's stored scene data. */
export function presentInScene(messages: ReadonlyArray<{ sceneData?: string | null }>): { present: string[]; unaware: string[] } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i]?.sceneData;
    if (!raw) continue;
    try {
      const s = JSON.parse(raw) as { present?: string[]; presentUnaware?: string[] };
      const present = normalizePresentNames(s.present ?? []);
      const unaware = normalizePresentNames(s.presentUnaware ?? []).filter((n) => !present.includes(n));
      return { present, unaware };
    } catch { /* keep scanning older scenes */ }
  }
  return { present: [], unaware: [] };
}
