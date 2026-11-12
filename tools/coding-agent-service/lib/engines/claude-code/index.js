import { EVENTS_DIR, RETENTION_SWEEP_MS, sdkVersion } from "./config.js";
import { pruneEventsDir } from "./events.js";
import { handleSdkRejection } from "./guards.js";
import { cleanUploads } from "./handlers/misc.js";
import { recoverFromDisk } from "./recovery.js";
import { routeClaude } from "./routes.js";
import { activeQueries } from "./state.js";
import { panelStatus } from "./status.js";

// The Claude Code engine: the Claude Agent SDK and the Claude Code program it
// bundles. It serves the Claude Code panel, signed in as the user that runs the
// service (or with ANTHROPIC_API_KEY), and the Kimi panel, the same program
// pointed at Moonshot's endpoints with the keys in KIMI_API_KEY / KIMI_SUB_KEY.
export async function createClaudeEngine({ panels = ["claude-code", "kimi"] } = {}) {
  const uploadTimer = setInterval(cleanUploads, 600000);
  uploadTimer.unref();

  // Event-file retention: never prune a session that's still in activeQueries
  // (in-flight or within its post-turn reopen window). Sweep on startup + interval.
  const isActiveSession = (base) => activeQueries.has(base);
  const sweepEvents = () => { try { pruneEventsDir(isActiveSession); } catch (e) { console.error(`[events] prune sweep: ${e.message}`); } };
  const sweepTimer = setInterval(sweepEvents, RETENTION_SWEEP_MS);
  sweepTimer.unref();

  recoverFromDisk();
  sweepEvents(); // startup prune (after recovery, so active sessions are known)

  const activeCount = (panel) => [...activeQueries.values()].filter((s) => s.status === "running" && (s.panel || "claude-code") === panel).length;

  return {
    panels,
    // This engine logs and continues after uncaught exceptions; its sessions
    // recover from their event logs either way (lib/core/guards.js).
    exitOnProgrammingError: false,
    onRejection: handleSdkRejection,
    route: (panel, req, res, _url, path) => routeClaude(panel, req, res, path),
    status: async (panel) => panelStatus(panel, { activeSessions: activeCount(panel) }),
    describe: () => `Claude Agent SDK ${sdkVersion()} (${panels.join(", ")}) · events ${EVENTS_DIR}`,
    shutdown: async () => {
      clearInterval(uploadTimer);
      clearInterval(sweepTimer);
    },
  };
}
