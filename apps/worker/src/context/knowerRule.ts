// Who knows what, for the prompts that write lorebook entries.
//
// The renderer reads an entry with no knower list as known to everyone present, and one with a list as Scene
// Knowledge only when every present character is on it (contextRenderer.ts, knowers.ts). Two things kept going
// wrong in what the writers produced: knower lists named people in forms the scenes never use (a first name, a
// title, a surname), and a private fact written into an unscoped entry (a Now entry, a location, a faction) carried
// no inline marker, so the composer was told everyone present knew it. A rewrite also dropped markers a curator had
// placed. And a knowledge limit that listed several secrets ("she does not know A, B or C") either told everyone present
// all of them or, under one marker, named only the person who knew them all, so that a character who knew one of them
// read as not knowing it.

/** For prompts that author or rewrite entry content and knower lists. */
export const KNOWER_RULE = `
PRIVATE KNOWLEDGE: known_by and inline markers.
- known_by names each character by their full name exactly as the scene headers (scene_state) list them: "Bram Ryder", never "Bram"; never a title or a surname the scenes do not use. A character who has never been in a scene keeps the name their own entry uses.
- An entry with known_by null is read as known to everyone in the scene. A sentence in it that only some characters know ends with an inline marker, "(KNOWN ONLY TO <full names>)", placed before its full stop: "She hid the key under the bar (KNOWN ONLY TO Mara Venn and Bram Ryder)." To cover a whole paragraph, open the paragraph with "**KNOWN ONLY TO <full names>:**". A marker covers only the sentence it ends, so a private fact told in two sentences takes two markers or a paragraph marker.
- Name every character the story shows knowing the fact, and nobody else: naming someone who does not know is a leak, and a character left off a marker reads as not knowing the fact.
- Write what a character does not know by its subject, so the sentence holds no secret: "She does not know where Mara is held", never the hiding place itself. A sentence that must state a private fact states one fact, so its marker names exactly the characters who know it; facts known to different characters go in separate sentences.
- When you rewrite a sentence that carries a marker, keep its marker. When the turns show more characters learning a marked fact, widen its marker to name them, and drop the marker once the fact is public. Put a marker after a **CURRENT STATE** or **HISTORICAL** heading, never before one.
- A character knows their own core and Now entry: when one of them carries a known_by list, that character is on it.
- A character's Now entry and their Records companions keep the known_by of the character's core: leave known_by out of an operation on them, and give each of their private sentences its own marker.`;

/** For prompts that only name characters in a knower list (the world tick's offscreen events). */
export const KNOWER_NAMES_RULE = `Name every character in actors, knownBy and driveEffects by their full name exactly as their drive sheet and the scenes name them ("Bram Ryder", never "Bram"); an unnamed functionary stays a description ("the coroner").`;

/** For prompts that merge or condense entries: what the merge must keep. */
export const KNOWER_MERGE_RULE = `Keep every inline "KNOWN ONLY TO …" marker with the sentence it covers, word for word, and give a merged sentence the marker of the private sentence it absorbed.`;
