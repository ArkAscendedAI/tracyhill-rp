import { existsSync } from "node:fs";
import { join } from "node:path";

import { CLAUDE_HOME, DEFAULT_CWD, sdkVersion } from "./config.js";
import { DEFAULT_SERVING, servingModes } from "./kimi.js";

// The models and effort levels each panel offers, reported on the service route
// so the app's pickers list what this service runs. The Claude Code panel hands
// the chosen model to Claude Code unchanged; the Kimi panel's model is fixed by
// its serving mode (kimi.js), so it offers effort levels only.
export const CLAUDE_CODE_MODELS = [
  { id: "claude-fable-5-2", label: "Fable 5.2" },
  { id: "claude-fable-5-1", label: "Fable 5.1" },
  { id: "claude-fable-5", label: "Fable 5" },
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-opus-5", label: "Opus 5" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-sonnet-5", label: "Sonnet 5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "claude-opus-4-8", label: "Opus 4.8" },
  { id: "claude-opus-4-7", label: "Opus 4.7" },
  { id: "claude-opus-4-6", label: "Opus 4.6" },
  { id: "claude-sonnet-4-6", label: "Sonnet 4.6" },
  { id: "claude-haiku-4-5", label: "Haiku 4.5" },
];
export const CLAUDE_CODE_DEFAULT_MODEL = "claude-opus-4-8";
export const CLAUDE_CODE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const KIMI_EFFORTS = ["low", "high", "max"];
export const DEFAULT_EFFORT = "max";

// Whose sign-in Claude Code runs under: an Anthropic API key, the service
// user's own Claude Code sign-in, or neither.
export function claudeCodeAuth(env = process.env) {
  if (env.ANTHROPIC_API_KEY) return "api-key";
  return existsSync(join(CLAUDE_HOME, ".credentials.json")) ? "sign-in" : "missing";
}

// One panel's entry on the service route.
export function panelStatus(panel, { activeSessions = 0 } = {}) {
  const base = { protocol: "claude-agent-sdk", sdkVersion: sdkVersion(), defaultCwd: DEFAULT_CWD, activeSessions };
  if (panel === "kimi") {
    const modes = servingModes();
    return {
      ...base,
      ready: modes.some((mode) => mode.configured),
      servingModes: modes,
      defaultServing: DEFAULT_SERVING,
      efforts: KIMI_EFFORTS,
      defaultEffort: DEFAULT_EFFORT,
    };
  }
  const auth = claudeCodeAuth();
  return {
    ...base,
    ready: auth !== "missing",
    auth,
    models: CLAUDE_CODE_MODELS,
    defaultModel: CLAUDE_CODE_DEFAULT_MODEL,
    efforts: CLAUDE_CODE_EFFORTS,
    defaultEffort: DEFAULT_EFFORT,
  };
}
