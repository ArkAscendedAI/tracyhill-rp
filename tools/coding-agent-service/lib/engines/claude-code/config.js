import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { PACKAGE_ROOT, dataDirFor, uploadDirFor } from "../../core/settings.js";

// The Claude Code engine's own settings. The ones every panel shares (port,
// secret, allowed addresses, TLS, the data folder) are in lib/core/settings.js.
// The engine serves two panels: Claude Code, and Kimi (the same Claude Code
// program pointed at Moonshot's endpoints, see kimi.js).

export const HOME = homedir();

// Sessions do not load the account's claude.ai connectors: an unauthorized one puts a notice into the model's
// context on every turn. Setting ENABLE_CLAUDEAI_MCP_SERVERS in the service's environment overrides this.
if (process.env.ENABLE_CLAUDEAI_MCP_SERVERS === undefined) process.env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
// Where a session starts when the panel names no folder, and the root of the @-file browser.
export const DEFAULT_CWD = process.env.DEFAULT_CWD || HOME;

const DATA_DIR = dataDirFor("claude-code");
// One manifest and one event-log folder for both panels; a Kimi session's
// manifest entry carries `panel: "kimi"`.
export const MANIFEST = join(DATA_DIR, "sessions.json");
export const EVENTS_DIR = join(DATA_DIR, "events");
export const UPLOAD_DIRS = { "claude-code": uploadDirFor("claude-code"), kimi: uploadDirFor("kimi") };

// The Claude Code program the SDK runs, through the stdin wrapper.
export const CLI_WRAPPER = join(PACKAGE_ROOT, "bin", "claude-cli-wrapper.sh");

// Event-file retention. Files are compacted (deltas stripped) when a query ends,
// then the folder is swept on startup and every RETENTION_SWEEP_MS: files whose
// mtime is older than RETENTION_DAYS are deleted, and if the folder still
// exceeds EVENTS_MAX_MB the oldest are deleted until under the cap. Active
// sessions are never touched. The SDK session store stays authoritative, so a
// pruned session still loads via /messages.
export const RETENTION_DAYS = parseInt(process.env.EVENTS_RETENTION_DAYS || "30");
export const EVENTS_MAX_MB = parseInt(process.env.EVENTS_MAX_MB || "750");
export const RETENTION_SWEEP_MS = parseInt(process.env.RETENTION_SWEEP_MS || String(6 * 60 * 60 * 1000));

if (!existsSync(EVENTS_DIR)) mkdirSync(EVENTS_DIR, { recursive: true });

// Claude Code's configuration folder: its sign-in, the SDK's session store
// (projects/) and the memory files.
export const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || join(HOME, ".claude");
export const SDK_PROJECTS_ROOT = join(CLAUDE_HOME, "projects");

// The files the panel's memory browser may read and write.
export const MEMORY_ROOTS = [
  join(HOME, "CLAUDE.md"),
  join(CLAUDE_HOME, "memory"),
  SDK_PROJECTS_ROOT,
  join(HOME, "projects"),
  "/tmp",
];

export function sdkVersion() {
  try {
    return JSON.parse(readFileSync(join(PACKAGE_ROOT, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"), "utf8")).version;
  } catch {
    return "unknown";
  }
}
