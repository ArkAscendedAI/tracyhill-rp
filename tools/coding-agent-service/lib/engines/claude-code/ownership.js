import { panelOf } from "./kimi.js";
import { loadManifest } from "./manifest.js";
import { findQuery } from "./state.js";

// The panel that owns a session: the live session's, else its manifest entry's,
// else Claude Code (sessions from before the panels shared one engine). Each
// panel sees and controls only its own sessions.
export function sessionPanel(id) {
  const found = findQuery(id);
  if (found) return panelOf(found.session);
  return loadManifest()[id]?.panel === "kimi" ? "kimi" : "claude-code";
}

// The ids this engine gives sessions: the SDK's session UUID, or the key a new
// session has until the SDK names it. Ids name files, so nothing else passes.
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^pending-\d+$/i;
export function isSessionId(id) { return typeof id === "string" && SESSION_ID.test(id); }
