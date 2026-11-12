import { codingPanelModelSchema, type CodingPanelModel, type CodingPanelReadiness, type CodingPanelsResponse } from "@tracyhill-rp/contracts";

import type { CodingAgentClient, CodingAgentPanel, CodingAgentServicePanel } from "./codingAgentClient";

// What a panel needs when its service serves it but cannot run it yet.
const NOT_READY_DETAIL: Record<CodingAgentPanel, string> = {
  "claude-code": "Claude Code is not signed in for the service's user, and the service has no ANTHROPIC_API_KEY.",
  kimi: "The service has no Kimi key (KIMI_API_KEY or KIMI_SUB_KEY).",
  codex: "Codex is not signed in for the service's user.",
};

/** One panel's state, from its connection settings and its service's route. */
export async function panelReadiness(panel: CodingAgentPanel, client: CodingAgentClient): Promise<CodingPanelReadiness> {
  const empty = { detail: null, models: null, defaultModel: null, efforts: null, defaultEffort: null };
  if (!client.isConfigured()) return { ...empty, configured: false, state: "not-configured", connection: null };
  const base = { ...empty, configured: true, connection: client.config.source ?? "panel" };
  const status = await client.serviceStatus();
  if (status.kind === "unreachable") return { ...base, state: "unreachable", detail: status.error };
  if (status.kind === "legacy") {
    // An older service answers one panel's old paths and cannot say more about it.
    if (client.config.source !== "shared") return { ...base, state: "ready" };
    return { ...base, state: "unreachable", detail: `The service at ${client.describe()} has no service route, so it is not the coding-agent service.` };
  }
  const entry = status.panels.find((candidate) => candidate.id === panel);
  if (!entry) return { ...base, state: "not-offered", detail: `The service at ${client.describe()} does not serve this panel.` };
  if (entry.ok === false) return { ...base, state: "not-ready", detail: entry.error ?? NOT_READY_DETAIL[panel] };
  if (entry.ready === false) return { ...base, state: "not-ready", detail: NOT_READY_DETAIL[panel] };
  return {
    ...base,
    state: "ready",
    models: modelsOf(entry),
    defaultModel: entry.defaultModel ?? null,
    efforts: entry.efforts?.length ? entry.efforts : null,
    defaultEffort: entry.defaultEffort ?? null,
  };
}

/** Every panel's state; panels that share a connection share one read of its service route. */
export async function codingPanelsReadiness(clients: { claudeCode: CodingAgentClient; codex: CodingAgentClient; kimi: CodingAgentClient }): Promise<CodingPanelsResponse> {
  const [claudeCode, codex, kimi] = await Promise.all([
    panelReadiness("claude-code", clients.claudeCode),
    panelReadiness("codex", clients.codex),
    panelReadiness("kimi", clients.kimi),
  ]);
  return { claudeCode, codex, kimi };
}

// The picker's list: entries with an id and a label. Codex reports richer model objects that its own panel reads
// from its status route, so it has none here.
function modelsOf(entry: CodingAgentServicePanel): CodingPanelModel[] | null {
  if (!Array.isArray(entry.models)) return null;
  const models = entry.models.flatMap((model) => {
    const parsed = codingPanelModelSchema.safeParse(model);
    return parsed.success ? [parsed.data] : [];
  });
  return models.length ? models : null;
}
