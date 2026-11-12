import type { CodingPanelsResponse } from "@tracyhill-rp/contracts";

import { apiFetch } from "../shared/api/client";

// Each coding panel's state on this server (the panels connect to the coding-agent service, which is never set up
// automatically). Admin only, like the panels.

export const CODING_PANELS_QUERY_KEY = ["coding-panels"] as const;

export type CodingPanelId = keyof CodingPanelsResponse;

const PANEL_IDS: CodingPanelId[] = ["claudeCode", "codex", "kimi"];

export function getCodingPanels() {
  return apiFetch<CodingPanelsResponse>("/api/coding-panels", { method: "GET" });
}

const PANEL_NAMES: Record<CodingPanelId, string> = { claudeCode: "Claude Code", codex: "Codex", kimi: "Kimi (K3)" };

/**
 * A panel is greyed out only when this server has no connection for it or its service does not serve it. While the
 * states load, when they cannot be read, when its service does not answer and when the service lacks its sign-in or
 * key, the panel stays available: it reports its own errors, and a working server never flashes a greyed menu. A
 * missing sign-in never greys a panel out: Claude Code's sign-in file is rewritten on every token refresh and sign-in,
 * and the service's one-minute status read can land in that gap while nothing is wrong.
 */
export function codingPanelReady(status: CodingPanelsResponse | undefined, panel: CodingPanelId) {
  const state = status?.[panel]?.state;
  return state !== "not-configured" && state !== "not-offered";
}

/** Why a panel is greyed out or not ready, for its tooltip; undefined when there is nothing to say. */
export function codingPanelReason(status: CodingPanelsResponse | undefined, panel: CodingPanelId): string | undefined {
  const entry = status?.[panel];
  switch (entry?.state) {
    case "not-configured": return "Not set up on this server";
    case "not-offered": return "Its coding-agent service does not offer this panel";
    case "not-ready": return entry.detail ?? "Its coding-agent service cannot run this panel yet";
    default: return undefined;
  }
}

/** The note under the coding menu, or null when every panel is offered and ready. */
export function codingPanelsNote(status: CodingPanelsResponse | undefined): string | null {
  if (!status) return null;
  if (PANEL_IDS.every((panel) => status[panel]?.state === "not-configured")) {
    return "No coding panel is set up on this server. The panels connect to the coding-agent service, which runs outside the app; see Coding panels in the README to set it up.";
  }
  if (!PANEL_IDS.every((panel) => codingPanelReady(status, panel))) {
    return "Greyed-out panels are not available on this server; hover one for the reason, or see Admin: Server settings.";
  }
  // Open but not ready: the service's own words, so a missing sign-in is read here instead of greying the panel.
  const notReady = PANEL_IDS.filter((panel) => status[panel]?.state === "not-ready");
  if (!notReady.length) return null;
  return notReady.map((panel) => `${PANEL_NAMES[panel]}: ${codingPanelReason(status, panel)}`).join(" ");
}
