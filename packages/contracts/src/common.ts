import { z } from "zod";

export const roleSchema = z.enum(["admin", "user"]);
export type Role = z.infer<typeof roleSchema>;

/** The role of a stored message: the player's turn, the composer's reply, or a campaign's opening scene. */
export const messageRoleSchema = z.enum(["user", "assistant", "cold-start"]);
export type MessageRole = z.infer<typeof messageRoleSchema>;

/** The longest campaign system prompt, in characters: what the campaign editor saves, and what wizard approval accepts. */
export const CAMPAIGN_SYSTEM_PROMPT_MAX = 200_000;
