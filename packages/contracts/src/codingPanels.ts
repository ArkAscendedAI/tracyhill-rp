import { z } from "zod";

// The state of each coding panel on this server. The panels need the coding-agent service, which runs outside this
// app and is never set up automatically:
//   ready          the service offers the panel and has its sign-in or key
//   not-configured this server has no connection settings for it (a host and a secret)
//   not-offered    its service does not serve this panel
//   not-ready      its service serves it but lacks the sign-in or key it needs
//   unreachable    its service gave no usable answer; the panel stays open and reports its own connection errors
export const codingPanelStateSchema = z.enum(["ready", "not-configured", "not-offered", "not-ready", "unreachable"]);

export const codingPanelModelSchema = z.object({ id: z.string(), label: z.string() });

export const codingPanelReadinessSchema = z.object({
  // The connection settings (host and secret) are present; it says nothing about whether the service answers.
  configured: z.boolean(),
  state: codingPanelStateSchema,
  // Why the panel is not ready, in plain words; null when there is nothing to add.
  detail: z.string().nullable(),
  // Where its connection comes from: the panel's own settings or the shared CODING_AGENT_* ones; null when unset.
  connection: z.enum(["panel", "shared"]).nullable(),
  // The service's model list and effort levels for the panel's pickers; null when the service does not report them.
  models: z.array(codingPanelModelSchema).nullable(),
  defaultModel: z.string().nullable(),
  efforts: z.array(z.string()).nullable(),
  defaultEffort: z.string().nullable(),
});

export const codingPanelsResponseSchema = z.object({
  claudeCode: codingPanelReadinessSchema,
  codex: codingPanelReadinessSchema,
  kimi: codingPanelReadinessSchema,
});

export type CodingPanelState = z.infer<typeof codingPanelStateSchema>;
export type CodingPanelModel = z.infer<typeof codingPanelModelSchema>;
export type CodingPanelReadiness = z.infer<typeof codingPanelReadinessSchema>;
export type CodingPanelsResponse = z.infer<typeof codingPanelsResponseSchema>;
