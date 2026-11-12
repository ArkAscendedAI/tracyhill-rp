import type { ChatMessage } from "@tracyhill-rp/contracts";

type Role = ChatMessage["role"];

/** The card label of a cold-start row: the campaign's opening scene, the session's first message. */
export const OPENING_SCENE_LABEL = "Opening scene";

/** The label above a message in the transcript. */
export function messageRoleLabel(role: Role): string {
  if (role === "user") return "You";
  if (role === "cold-start") return OPENING_SCENE_LABEL;
  return "Assistant";
}

/**
 * The replay a message's action bar offers besides Copy, Edit, Cut and Delete: Resend on the player's message, Regen
 * (with the variant arrows) on a reply, and none on the opening scene, which no request produced.
 */
export function messageReplay(role: Role): "resend" | "regenerate" | null {
  if (role === "user") return "resend";
  if (role === "cold-start") return null;
  return "regenerate";
}

/** How the Delete confirmation names the message. */
export function deleteTargetLabel(role: Role): string {
  if (role === "user") return "this user message";
  if (role === "cold-start") return "the opening scene";
  return "this assistant message";
}

/** How the Cut confirmation names the message the cut keeps. */
export function cutTargetLabel(role: Role): string {
  if (role === "user") return "this turn";
  if (role === "cold-start") return "the opening scene";
  return "this response";
}

/** Whether a message's scene divider offers Edit scene: the narrator's messages, the replies and the opening scene. */
export function sceneEditable(role: Role): boolean {
  return role === "assistant" || role === "cold-start";
}
