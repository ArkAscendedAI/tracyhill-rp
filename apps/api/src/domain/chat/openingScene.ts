import { extractInlineThinking } from "./inlineThinking";
import { computeNotPresent, parseSceneBlock, serializeSceneData, stripSpotlightMarkers, updateCharacterRoster, type SceneState } from "./sceneParser";
import { parseInWorldDate, serializeWorldClock } from "../world/worldClock";

/**
 * A campaign's opening scene is its session's first message, stored with the role `cold-start`: the story's first
 * scene. The composer reads it as an assistant turn, the canon writers read it once the player has answered it, and
 * turn counting leaves it out (it is turn 0).
 */
export const OPENING_SCENE_ROLE = "cold-start";

/** True for a narrated row: an assistant reply or the opening scene. */
export function isNarrationRole(role: string): boolean {
  return role === "assistant" || role === OPENING_SCENE_ROLE;
}

/**
 * The user turn ahead of the opening scene when the composer's transcript starts with it. The provider APIs expect a
 * transcript to open with a user turn, and the opening scene is an assistant turn.
 */
export const OPENING_SCENE_LEAD = "Begin the story.";

export interface OpeningSceneRead {
  /** The prose, with the scene metadata stripped. */
  content: string;
  sceneState: SceneState | null;
  /** The scene state as a reply stores it in `scene_data`, NOT PRESENT included; null when no scene block parsed. */
  sceneData: string | null;
  /** The roster with the scene's names added; null when the scene adds none. */
  roster: string[] | null;
}

/**
 * An opening scene read the way a completed reply is read: inline thinking and mimicked spotlight markers dropped,
 * every scene block parsed off the prose (the last one wins), the scene's names added to the roster and the NOT
 * PRESENT list computed against it.
 */
export function readOpeningScene(text: string, roster: readonly string[] = []): OpeningSceneRead {
  const { content: prose } = extractInlineThinking(text);
  const { cleanContent, sceneState } = parseSceneBlock(stripSpotlightMarkers(prose));
  if (!sceneState) return { content: cleanContent, sceneState: null, sceneData: null, roster: null };
  const updatedRoster = updateCharacterRoster([...roster], sceneState);
  const notPresent = computeNotPresent(updatedRoster ?? [...roster], sceneState);
  return { content: cleanContent, sceneState, sceneData: serializeSceneData(sceneState, notPresent), roster: updatedRoster };
}

/**
 * The world clock an opening scene seeds, in the clock's own stored shape: its date and time when that label parses,
 * its date alone when only the date parses, and null when neither is a calendar date.
 */
export function openingSceneWorldClock(scene: SceneState | null): string | null {
  if (!scene?.date) return null;
  const labels = scene.time ? [`${scene.date} ${scene.time}`, scene.date] : [scene.date];
  const label = labels.find((candidate) => parseInWorldDate(candidate) != null);
  return label ? serializeWorldClock(label) : null;
}
