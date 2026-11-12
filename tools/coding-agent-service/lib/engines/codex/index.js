import { SETTINGS } from "../../core/settings.js";
import { AppServerClient } from "./appServerClient.js";
import { ComposerService } from "./composerService.js";
import { CODEX_BIN, COMPOSER_DIR, UPLOAD_DIR } from "./config.js";
import { EventStore } from "./eventStore.js";
import { PanelManifest } from "./manifest.js";
import { PanelService } from "./panelService.js";
import { cleanUploads, routeCodex } from "./routes.js";

// The Codex panel's engine: the official Codex App Server, signed in as the user
// that runs the service.
export async function createCodexEngine({ settings = SETTINGS } = {}) {
  const client = new AppServerClient({ command: CODEX_BIN });
  const manifest = new PanelManifest();
  const events = new EventStore();
  const panel = new PanelService({ client, manifest, events });
  await panel.start();
  const composerClient = new AppServerClient({
    command: CODEX_BIN,
    clientInfo: { name: "tracyhill-rp-codex-composer", title: "TracyHill RP CodexBridge Composer", version: "1.0.0" },
    args: [
      "app-server",
      "--strict-config",
      "-c", 'history.persistence="none"',
      "-c", 'web_search="disabled"',
      "-c", "project_doc_max_bytes=0",
      "-c", "memories.use_memories=false",
      "-c", "features.shell_tool=false",
      "-c", "features.unified_exec=false",
      "-c", "features.skill_mcp_dependency_install=false",
      "-c", "features.apps=false",
      "-c", "features.multi_agent=false",
      "-c", "features.hooks=false",
      "-c", "features.goals=false",
      "-c", "features.memories=false",
      "-c", "features.plugins=false",
    ],
  });
  const composer = new ComposerService({ client: composerClient, cwd: COMPOSER_DIR });

  // Timer callbacks are boundaries too: a throw inside setInterval has no
  // caller to catch it.
  const retentionTimer = setInterval(() => {
    try { events.prune((sessionId) => panel.isActive(sessionId)); }
    catch (error) {
      console.error(`[events] retention failed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
      panel.recordWarning(`Event-log retention failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, 6 * 3600_000);
  retentionTimer.unref();
  const uploadTimer = setInterval(() => cleanUploads(UPLOAD_DIR, { consumedAt: (path) => panel.uploadConsumedAt(path) }), 10 * 60_000);
  uploadTimer.unref();

  return {
    panels: ["codex"],
    // The Codex code exits on programming errors and relies on systemd to
    // restart it from a known state (lib/core/guards.js).
    exitOnProgrammingError: true,
    route: (_panel, req, res, url, path) => routeCodex(panel, composer, req, res, url, path, settings.maxBodyBytes),
    // The status starts the App Server when it is not running, so the account
    // check runs after it.
    status: async () => {
      const status = await panel.getStatus();
      const auth = await panel.getAuth();
      return { ...status, ready: auth !== "missing", auth };
    },
    describe: () => `Codex App Server (${CODEX_BIN})`,
    shutdown: async () => {
      clearInterval(retentionTimer);
      clearInterval(uploadTimer);
      await Promise.allSettled([panel.shutdown(), composer.shutdown()]);
    },
  };
}
