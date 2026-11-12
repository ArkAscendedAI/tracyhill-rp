// The Kimi panel's profile: the same Claude Code program and engine as the
// Claude Code panel, pointed at Moonshot's Anthropic-compatible endpoints. Two
// serving modes, each a complete wire identity (endpoint + key + model ids +
// context window), injected into the CLI subprocess env per query:
//
//   "api"          — Moonshot open platform, pay-per-token, Anthropic dialect
//                    at api.moonshot.ai/anthropic. Bare `kimi-k3` id: the
//                    documented `kimi-k3[1m]` alias answered 404 on a platform
//                    key when this was written. A 400K-token prompt has run on
//                    this dialect.
//   "subscription" — Kimi For Coding flat-rate at api.kimi.com/coding.
//                    Model `k3` (262K) or `k3[1m]` (1M, Allegretto tier+) —
//                    set KIMI_SUB_MODEL/KIMI_SUB_CONTEXT once the tier is known.
//
// A mode without a key is UNAVAILABLE: queries against it fail loudly with a
// 409. There is NO fallback between modes and NO fallback to the host user's
// OAuth login — the injected env is the subprocess's only identity.
const MODES = {
  api: {
    id: "api",
    label: "API (pay-per-token)",
    base: process.env.KIMI_API_BASE || "https://api.moonshot.ai/anthropic",
    key: process.env.KIMI_API_KEY || "",
    model: process.env.KIMI_API_MODEL || "kimi-k3",
    smallModel: process.env.KIMI_API_SMALL_MODEL || process.env.KIMI_API_MODEL || "kimi-k3",
    contextWindow: parseInt(process.env.KIMI_API_CONTEXT || "1048576"),
  },
  subscription: {
    id: "subscription",
    label: "Kimi For Coding (subscription)",
    base: process.env.KIMI_SUB_BASE || "https://api.kimi.com/coding",
    key: process.env.KIMI_SUB_KEY || "",
    model: process.env.KIMI_SUB_MODEL || "k3",
    smallModel: process.env.KIMI_SUB_SMALL_MODEL || process.env.KIMI_SUB_MODEL || "k3",
    contextWindow: parseInt(process.env.KIMI_SUB_CONTEXT || "262144"),
  },
};

export const DEFAULT_SERVING = process.env.KIMI_DEFAULT_MODE === "subscription" ? "subscription" : "api";

export function normalizeServingMode(raw) {
  return raw === "subscription" ? "subscription" : "api";
}

// Never expose `key` — this shape goes to clients.
export function servingModes() {
  return Object.values(MODES).map((m) => ({
    id: m.id, label: m.label, configured: !!m.key, model: m.model, contextWindow: m.contextWindow,
  }));
}

export function resolveServing(mode) {
  const m = MODES[normalizeServingMode(mode)];
  return m.key ? m : null;
}

// Env for the CLI subprocess. Spread over process.env (SDK does NOT merge).
// Every model slot is pinned per Moonshot's Claude Code guide — the endpoint
// 404s any Claude model name a default slot would otherwise request (that
// includes subagents and the small/fast background model). ENABLE_TOOL_SEARCH
// must be off (endpoint limitation).
//
// COMPACTION IS FULLY DISABLED: Moonshot's gateway uses
// POSITIONAL tool ids (`Bash_57` = the model's own running count), not unique
// toolu_* ids. Compaction rewrites history, desyncs that counter from the ids
// retained verbatim, and a collision can hit a stable fixpoint where the model
// goes blind to its own tool calls/results and loops the same call forever.
// The CLI's AUTO_COMPACT_WINDOW env is clamped
// to the MODEL's known window — kimi-k3 is unknown → 200K → compacts at ~167K
// regardless — so the honored override pair is used instead:
// DISABLE_COMPACT + CLAUDE_CODE_MAX_CONTEXT_TOKENS makes the CLI treat the
// serving window as the real context size and never compact. Sessions run to
// the full window, then fail loudly — start a new session (/clear), never
// /compact, on this endpoint.
//
// Kimi sessions share the service's environment with Claude Code sessions, so
// two of Claude Code's settings get their own Kimi values: the output cap
// (KIMI_MAX_OUTPUT_TOKENS) and the to-do tools (off unless KIMI_ENABLE_TODO_TOOLS).
export function servingEnvFor(m) {
  const base = { ...process.env };
  if (process.env.KIMI_MAX_OUTPUT_TOKENS) base.CLAUDE_CODE_MAX_OUTPUT_TOKENS = process.env.KIMI_MAX_OUTPUT_TOKENS;
  if (!process.env.KIMI_ENABLE_TODO_TOOLS) delete base.CLAUDE_CODE_ENABLE_TODO_TOOLS;
  return {
    ...base,
    ANTHROPIC_BASE_URL: m.base,
    ANTHROPIC_API_KEY: m.key,
    ANTHROPIC_AUTH_TOKEN: "",
    ANTHROPIC_MODEL: m.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: m.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: m.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: m.smallModel,
    ANTHROPIC_DEFAULT_FABLE_MODEL: m.model,
    ANTHROPIC_SMALL_FAST_MODEL: m.smallModel,
    CLAUDE_CODE_SUBAGENT_MODEL: m.model,
    DISABLE_COMPACT: "true",
    DISABLE_AUTO_COMPACT: "1",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(m.contextWindow),
    ENABLE_TOOL_SEARCH: "false",
  };
}

// The panel a session belongs to. Sessions from before the panels shared one
// engine carry no panel and are Claude Code's.
export function panelOf(session) {
  return session?.panel === "kimi" ? "kimi" : "claude-code";
}

export function isKimi(session) {
  return panelOf(session) === "kimi";
}
