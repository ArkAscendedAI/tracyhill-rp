import type { ServerResponse } from "node:http";

import type {
  CodexAnswerRequest,
  CodexDoctorResponse,
  CodexFileSearchResponse,
  CodexForkRequest,
  CodexForkResponse,
  CodexMcpResponse,
  CodexOkResponse,
  CodexPatchRequest,
  CodexReviewRequest,
  CodexSendRequest,
  CodexSendResponse,
  CodexSessionMetadata,
  CodexSessionResponse,
  CodexSessionsResponse,
  CodexSettingsRequest,
  CodexSettingsResponse,
  CodexShellRequest,
  CodexSkillsResponse,
  CodexStatusResponse,
  CodexSteerRequest,
  CodexUploadRequest,
  CodexUploadResponse,
} from "@tracyhill-rp/contracts";
import {
  codexAnswerRequestSchema,
  codexDoctorResponseSchema,
  codexFileSearchResponseSchema,
  codexForkRequestSchema,
  codexForkResponseSchema,
  codexMcpResponseSchema,
  codexOkResponseSchema,
  codexPatchRequestSchema,
  codexReviewRequestSchema,
  codexSendRequestSchema,
  codexSendResponseSchema,
  codexSessionMetadataSchema,
  codexSessionResponseSchema,
  codexSessionsResponseSchema,
  codexSettingsRequestSchema,
  codexSettingsResponseSchema,
  codexShellRequestSchema,
  codexSkillsResponseSchema,
  codexStatusResponseSchema,
  codexSteerRequestSchema,
  codexUploadRequestSchema,
  codexUploadResponseSchema,
} from "@tracyhill-rp/contracts";

import {
  CODING_AGENT_TIMEOUTS,
  CodingAgentClient,
  createPlainRelay,
  upstreamStatusOf,
  type CodingAgentClientConfig,
  type CodingAgentError,
} from "../codingAgent/codingAgentClient";

// The newest root turns, and turns per subagent thread, a session view carries (CODEX_TURN_LIMIT and
// CODEX_DESCENDANT_TURN_LIMIT, read by the config loader).
export type CodexTurnLimits = { turnLimit?: number; descendantTurnLimit?: number };

/** A bridge reaches its service through a shared client, or through one of its own built from connection settings. */
export type CodexBridgeConfig = (CodingAgentClientConfig | { client: CodingAgentClient }) & CodexTurnLimits;

// An error built from a non-2xx service answer carries that answer's status: the service answers 404 for a session it
// no longer has, and the routes pass exactly that on, so the web's stream stop condition (401/403/404) fires instead of
// retrying a deleted session forever. Transport failures carry no status.
export type CodexBridgeError = CodingAgentError;
export function codexUpstreamStatus(error: unknown): number | null {
  return upstreamStatusOf(error);
}

const DEFAULT_TURN_LIMIT = 40;
const DEFAULT_DESCENDANT_TURN_LIMIT = 4;

type LooseThread = { turns?: unknown[] } & Record<string, unknown>;

/**
 * Bound the turns a session response carries. Applied to the raw JSON before Zod parsing so an
 * un-upgraded sidecar's full-history payload never costs a 100k-turn schema walk, and so the
 * browser receives a bounded document either way. Newest turns are kept (the tail is what a
 * reader wants); `turnWindow` reports what was withheld so the UI can say so honestly.
 */
export function trimTurnWindow(raw: unknown, limit = DEFAULT_TURN_LIMIT, descendantLimit = DEFAULT_DESCENDANT_TURN_LIMIT): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const body = raw as { thread?: LooseThread; descendants?: LooseThread[]; turnWindow?: unknown };
  if (body.turnWindow) return raw; // sidecar already windowed it
  const rootTurns = Array.isArray(body.thread?.turns) ? body.thread!.turns! : [];
  const descendants = Array.isArray(body.descendants) ? body.descendants : [];
  const descendantTotal = descendants.reduce((sum, thread) => sum + (Array.isArray(thread?.turns) ? thread.turns!.length : 0), 0);
  const trimmedDescendants = descendants.map((thread) => {
    const turns = Array.isArray(thread?.turns) ? thread.turns! : [];
    return turns.length > descendantLimit ? { ...thread, turns: turns.slice(-descendantLimit) } : thread;
  });
  const descendantReturned = trimmedDescendants.reduce((sum, thread) => sum + (Array.isArray(thread?.turns) ? thread.turns!.length : 0), 0);
  const rootReturned = Math.min(rootTurns.length, limit);
  return {
    ...body,
    thread: body.thread ? { ...body.thread, turns: rootTurns.slice(-limit) } : body.thread,
    descendants: trimmedDescendants,
    turnWindow: {
      limit, descendantLimit,
      rootTotal: rootTurns.length, rootReturned,
      descendantTotal, descendantReturned,
      truncated: rootReturned < rootTurns.length || descendantReturned < descendantTotal,
    },
  };
}

export interface CodexBridge {
  isConfigured(): boolean;
  getStatus(): Promise<CodexStatusResponse>;
  upload(payload: CodexUploadRequest): Promise<CodexUploadResponse>;
  listSessions(): Promise<CodexSessionsResponse>;
  getSession(sessionId: string): Promise<CodexSessionResponse>;
  send(payload: CodexSendRequest): Promise<CodexSendResponse>;
  steer(sessionId: string, payload: CodexSteerRequest): Promise<CodexOkResponse>;
  updateSettings(sessionId: string, payload: CodexSettingsRequest): Promise<CodexSettingsResponse>;
  patchSession(sessionId: string, payload: CodexPatchRequest): Promise<CodexSessionMetadata>;
  interrupt(sessionId: string): Promise<CodexOkResponse>;
  deleteSession(sessionId: string): Promise<CodexOkResponse>;
  compact(sessionId: string): Promise<CodexOkResponse>;
  fork(sessionId: string, payload: CodexForkRequest): Promise<CodexForkResponse>;
  review(sessionId: string, payload: CodexReviewRequest): Promise<CodexSendResponse>;
  shell(sessionId: string, payload: CodexShellRequest): Promise<CodexOkResponse>;
  answer(sessionId: string, payload: CodexAnswerRequest): Promise<CodexOkResponse>;
  archive(sessionId: string): Promise<CodexOkResponse>;
  unarchive(sessionId: string): Promise<CodexOkResponse>;
  searchFiles(workspaceId: string, query: string): Promise<CodexFileSearchResponse>;
  listSkills(sessionId?: string): Promise<CodexSkillsResponse>;
  listMcp(sessionId?: string): Promise<CodexMcpResponse>;
  doctor(sessionId?: string): Promise<CodexDoctorResponse>;
  stream(sessionId: string, after: number, res: ServerResponse): Promise<void>;
  exportSession(sessionId: string, res: ServerResponse): Promise<void>;
  // Boot-time TLS diagnostics (optional so test mocks need not implement it).
  configWarning?(): string | null;
}

export class CodexBridgeService implements CodexBridge {
  readonly client: CodingAgentClient;
  private readonly turnLimit: number;
  private readonly descendantTurnLimit: number;

  constructor(config: CodexBridgeConfig) {
    const { turnLimit, descendantTurnLimit, ...connection } = config;
    this.client = "client" in connection ? connection.client : new CodingAgentClient({ source: "panel", ...connection });
    this.turnLimit = turnLimit ?? DEFAULT_TURN_LIMIT;
    this.descendantTurnLimit = descendantTurnLimit ?? DEFAULT_DESCENDANT_TURN_LIMIT;
  }

  isConfigured() { return this.client.isConfigured(); }

  configWarning(): string | null { return this.client.configWarning(); }

  async getStatus() { return codexStatusResponseSchema.parse(await this.call("GET", "/status")); }
  async upload(payload: CodexUploadRequest) {
    return codexUploadResponseSchema.parse(await this.call("POST", "/upload", codexUploadRequestSchema.parse(payload)));
  }
  async listSessions() { return codexSessionsResponseSchema.parse(await this.call("GET", "/sessions")); }
  async getSession(sessionId: string) {
    const query = `?turnLimit=${this.turnLimit}&descendantTurnLimit=${this.descendantTurnLimit}`;
    // A service that predates turnLimit serializes the whole thread, hence the longer bound; trimTurnWindow then bounds
    // what reaches the browser.
    const raw = await this.call("GET", `/sessions/${encodeURIComponent(sessionId)}${query}`, undefined, CODING_AGENT_TIMEOUTS.workMs);
    return codexSessionResponseSchema.parse(trimTurnWindow(raw, this.turnLimit, this.descendantTurnLimit));
  }
  async send(payload: CodexSendRequest) {
    return codexSendResponseSchema.parse(await this.call("POST", "/sessions", codexSendRequestSchema.parse(payload), CODING_AGENT_TIMEOUTS.workMs));
  }
  async steer(sessionId: string, payload: CodexSteerRequest) {
    return codexOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/steer`, codexSteerRequestSchema.parse(payload)));
  }
  async updateSettings(sessionId: string, payload: CodexSettingsRequest) {
    return codexSettingsResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/settings`, codexSettingsRequestSchema.parse(payload)));
  }
  async patchSession(sessionId: string, payload: CodexPatchRequest) {
    return codexSessionMetadataSchema.parse(await this.call("PATCH", `/sessions/${encodeURIComponent(sessionId)}`, codexPatchRequestSchema.parse(payload)));
  }
  async interrupt(sessionId: string) {
    return codexOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/interrupt`));
  }
  async deleteSession(sessionId: string) {
    return codexOkResponseSchema.parse(await this.call("DELETE", `/sessions/${encodeURIComponent(sessionId)}`));
  }
  async compact(sessionId: string) {
    return codexOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/compact`, undefined, CODING_AGENT_TIMEOUTS.workMs));
  }
  async fork(sessionId: string, payload: CodexForkRequest) {
    return codexForkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/fork`, codexForkRequestSchema.parse(payload), CODING_AGENT_TIMEOUTS.workMs));
  }
  async review(sessionId: string, payload: CodexReviewRequest) {
    return codexSendResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/review`, codexReviewRequestSchema.parse(payload), CODING_AGENT_TIMEOUTS.workMs));
  }
  async shell(sessionId: string, payload: CodexShellRequest) {
    return codexOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/shell`, codexShellRequestSchema.parse(payload), CODING_AGENT_TIMEOUTS.workMs));
  }
  async answer(sessionId: string, payload: CodexAnswerRequest) {
    return codexOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/answer`, codexAnswerRequestSchema.parse(payload)));
  }
  async archive(sessionId: string) {
    return codexOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/archive`));
  }
  async unarchive(sessionId: string) {
    return codexOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/unarchive`));
  }
  async searchFiles(workspaceId: string, query: string) {
    return codexFileSearchResponseSchema.parse(await this.call("GET", `/fs/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent(query)}`));
  }
  async listSkills(sessionId?: string) {
    return codexSkillsResponseSchema.parse(await this.call("GET", `/skills${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`));
  }
  async listMcp(sessionId?: string) {
    return codexMcpResponseSchema.parse(await this.call("GET", `/mcp${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`, undefined, CODING_AGENT_TIMEOUTS.workMs));
  }
  async doctor(sessionId?: string) {
    return codexDoctorResponseSchema.parse(await this.call("GET", `/doctor${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`, undefined, CODING_AGENT_TIMEOUTS.workMs));
  }

  // Codex's clients reconnect from their cursor on any close, so a broken stream simply ends; the routes turn a
  // failure before the headers into a status.
  async stream(sessionId: string, after: number, res: ServerResponse) {
    const relay = createPlainRelay(res, () => ({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-store",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    }), "Codex");
    await this.client.relay("codex", `/sessions/${encodeURIComponent(sessionId)}/stream?after=${after}`, res, relay, {
      idleTimeoutMs: CODING_AGENT_TIMEOUTS.streamIdleMs,
      timeoutMessage: "Codex event stream idle timeout",
    });
  }

  async exportSession(sessionId: string, res: ServerResponse) {
    // The API names the download for the panel it serves.
    const id8 = sessionId.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, "");
    const relay = createPlainRelay(res, () => ({
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="codex-${id8}.md"`,
    }), "Codex");
    await this.client.relay("codex", `/sessions/${encodeURIComponent(sessionId)}/export`, res, relay, {
      idleTimeoutMs: CODING_AGENT_TIMEOUTS.downloadIdleMs,
      timeoutMessage: "Codex export timeout",
    });
  }

  private call(method: string, path: string, body?: unknown, timeoutMs?: number) {
    return this.client.json("codex", method, path, { body, timeoutMs });
  }
}
