import { createServer } from "node:https";

import { checkAuth, httpError, sendJson } from "./http.js";
import { PANEL_IDS, packageVersion } from "./settings.js";

// The routes every instance answers:
//   GET  /v2/service          which panels this instance serves, and each one's status
//   ANY  /v2/<panel>/<route>  a panel's own routes (<panel> is claude-code, kimi or codex)
// and, when the listener names a legacy panel, the paths that panel's service
// answered before the panels shared one service: root paths for Claude Code and
// Kimi (/sessions, /upload …), /v2/<route> for Codex.

const PANEL_PATH = /^\/v2\/(claude-code|kimi|codex)(\/.*)?$/;

// Picks the panel and the panel-relative path for a request path, or null.
export function resolveRoute(path, legacyPanel) {
  const match = path.match(PANEL_PATH);
  if (match) return { panel: match[1], subpath: match[2] || "/" };
  if (!legacyPanel) return null;
  if (legacyPanel === "codex") {
    if (path === "/v2" || path.startsWith("/v2/")) return { panel: "codex", subpath: path.slice(3) || "/" };
    return null;
  }
  return { panel: legacyPanel, subpath: path };
}

// `engines` maps each served panel to its engine ({ route, status }).
export async function serviceStatus(engines, panels) {
  const out = {};
  await Promise.all(panels.map(async (panel) => {
    try { out[panel] = { ok: true, ...(await engines[panel].status(panel)) }; }
    catch (error) { out[panel] = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  }));
  return {
    ok: true,
    service: "coding-agent",
    version: packageVersion(),
    panels: PANEL_IDS.filter((panel) => panels.includes(panel)).map((panel) => ({ id: panel, ...out[panel] })),
  };
}

export function createAgentServer({ settings, engines, panels, legacyPanel = null, tls }) {
  return createServer(tls, async (req, res) => {
    try {
      if (!checkAuth(req, res, settings)) return;
      const url = new URL(req.url, "https://localhost");
      if (req.method === "GET" && url.pathname === "/v2/service") {
        return sendJson(res, 200, await serviceStatus(engines, panels));
      }
      const route = resolveRoute(url.pathname, legacyPanel);
      if (!route) throw httpError(404, "Not found");
      const engine = engines[route.panel];
      if (!engine) throw httpError(404, `This service does not serve the ${route.panel} panel`);
      await engine.route(route.panel, req, res, url, route.subpath);
    } catch (error) {
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      if (!res.headersSent) sendJson(res, statusCode, { error: error instanceof Error ? error.message : "Coding agent error" });
      else try { res.end(); } catch {}
    }
  });
}
