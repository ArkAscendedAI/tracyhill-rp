// The coding-agent service: one HTTPS service for TracyHill RP's coding panels
// (Claude Code, Kimi and Codex). Run it on the machine the agents should work
// on, as the user whose sign-ins and folders they should use. PANELS chooses
// which panels this instance serves; the rest of the settings are in
// lib/core/settings.js and each engine's own settings module.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { installProcessGuards } from "./lib/core/guards.js";
import { createAgentServer } from "./lib/core/router.js";
import { SETTINGS, packageVersion } from "./lib/core/settings.js";

export async function main(settings = SETTINGS) {
  if (!settings.secret) throw new Error("AGENT_SECRET is not set: the service will not start without a shared secret");
  const tls = { key: readFileSync(settings.tlsKey), cert: readFileSync(settings.tlsCert) };

  // The guards go in first, so an engine that fails while starting is handled
  // like any later failure. Engines add their rejection handlers as they load.
  const onRejection = [];
  installProcessGuards({ exitOnProgrammingError: settings.panels.includes("codex"), onRejection });

  const engines = {};
  const loaded = [];
  const claudePanels = settings.panels.filter((panel) => panel === "claude-code" || panel === "kimi");
  if (claudePanels.length) {
    const { createClaudeEngine } = await import("./lib/engines/claude-code/index.js");
    const engine = await createClaudeEngine({ settings, panels: claudePanels });
    for (const panel of engine.panels) engines[panel] = engine;
    if (engine.onRejection) onRejection.push(engine.onRejection);
    loaded.push(engine);
  }
  if (settings.panels.includes("codex")) {
    const { createCodexEngine } = await import("./lib/engines/codex/index.js");
    const engine = await createCodexEngine({ settings });
    engines.codex = engine;
    loaded.push(engine);
  }

  const servers = [];
  const listen = (port, legacyPanel, listener = null) => new Promise((resolveListen, reject) => {
    const listenerTls = listener?.tlsKey ? { key: readFileSync(listener.tlsKey), cert: readFileSync(listener.tlsCert) } : tls;
    const listenerSettings = listener?.secret ? { ...settings, secret: listener.secret } : settings;
    const server = createAgentServer({ settings: listenerSettings, engines, panels: settings.panels, legacyPanel, tls: listenerTls });
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => { server.off("error", reject); servers.push(server); resolveListen(server); });
  });
  await listen(settings.port, settings.legacyPanel);
  for (const listener of settings.legacyListeners) await listen(listener.port, listener.panel, listener);

  console.log(`Coding agent service ${packageVersion()} listening on https://0.0.0.0:${settings.port}`);
  console.log(`Panels: ${settings.panels.join(", ")}${settings.legacyPanel ? ` · old paths on ${settings.port}: ${settings.legacyPanel}` : ""}`);
  for (const listener of settings.legacyListeners) console.log(`Old paths of ${listener.panel} on https://0.0.0.0:${listener.port}${listener.secret ? " (own secret)" : ""}${listener.tlsCert ? " (own certificate)" : ""}`);
  for (const engine of loaded) console.log(`Engine: ${engine.describe()}`);
  console.log(`Data: ${settings.dataDir} · uploads: ${settings.uploadRoot} · allowed addresses: ${settings.allowedIps.join(", ")}`);

  const shutdown = async () => {
    for (const server of servers) server.close();
    await Promise.allSettled(loaded.map((engine) => engine.shutdown()));
  };
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => shutdown().finally(() => process.exit(0)));
  return { servers, engines, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : error);
    process.exit(1);
  });
}
