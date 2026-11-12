import type { IncomingMessage, ServerResponse } from "node:http";

import type {
  KimiServingInfoResponse,
  KimiServingMode,
  KimiServingProbeResponse,
  KimiServingSetResponse,
  ClaudeCodeAnswerRequest,
  ClaudeCodeCommandsResponse,
  ClaudeCodeContextResponse,
  ClaudeCodeDoctorResponse,
  ClaudeCodeForkRequest,
  ClaudeCodeForkResponse,
  ClaudeCodeFsTreeResponse,
  ClaudeCodeMemoryListResponse,
  ClaudeCodeMemoryReadResponse,
  ClaudeCodeMemoryWriteRequest,
  ClaudeCodeMemoryWriteResponse,
  ClaudeCodeMessagesResponse,
  ClaudeCodeModeRequest,
  ClaudeCodeOkResponse,
  ClaudeCodePatchRequest,
  ClaudeCodePatchResponse,
  ClaudeCodeRejectPlanRequest,
  ClaudeCodeRewindRequest,
  ClaudeCodeRewindResponse,
  ClaudeCodeSendRequest,
  ClaudeCodeSendResponse,
  ClaudeCodeSessionsResponse,
  ClaudeCodeStatusResponse,
  ClaudeCodeUploadRequest,
  ClaudeCodeUploadResponse,
} from "@tracyhill-rp/contracts";
import {
  claudeCodeAnswerRequestSchema,
  claudeCodeCommandsResponseSchema,
  claudeCodeContextResponseSchema,
  claudeCodeDoctorResponseSchema,
  claudeCodeForkRequestSchema,
  claudeCodeForkResponseSchema,
  claudeCodeFsTreeResponseSchema,
  claudeCodeMemoryListResponseSchema,
  claudeCodeMemoryReadResponseSchema,
  kimiServingInfoResponseSchema,
  kimiServingProbeResponseSchema,
  kimiServingSetResponseSchema,
  claudeCodeMemoryWriteRequestSchema,
  claudeCodeMemoryWriteResponseSchema,
  claudeCodeMessagesResponseSchema,
  claudeCodeModeRequestSchema,
  claudeCodeOkResponseSchema,
  claudeCodePatchRequestSchema,
  claudeCodePatchResponseSchema,
  claudeCodeRejectPlanRequestSchema,
  claudeCodeRewindRequestSchema,
  claudeCodeRewindResponseSchema,
  claudeCodeSendRequestSchema,
  claudeCodeSendResponseSchema,
  claudeCodeSessionsResponseSchema,
  claudeCodeStatusResponseSchema,
  claudeCodeUploadRequestSchema,
  claudeCodeUploadResponseSchema,
} from "@tracyhill-rp/contracts";

import {
  CODING_AGENT_PANEL_LABELS,
  CODING_AGENT_TIMEOUTS,
  CodingAgentClient,
  createPlainRelay,
  errorFromResponse,
  type CodingAgentClientConfig,
} from "../codingAgent/codingAgentClient";

/** The panels this bridge serves: Claude Code, and Kimi, its profile on the same engine. */
export type ClaudeCodePanel = "claude-code" | "kimi";

export type ClaudeCodeBridgeOptions = {
  panel?: ClaudeCodePanel;
  // Download name of a session export, `<prefix>-<first 8 of the id>.md` (default "claude-code", or "kimi-code" for
  // the Kimi panel).
  exportFilePrefix?: string;
};

/** A bridge reaches its service through a shared client, or through one of its own built from connection settings. */
export type ClaudeCodeBridgeConfig = (CodingAgentClientConfig | { client: CodingAgentClient }) & ClaudeCodeBridgeOptions;

export interface ClaudeCodeBridge {
  listSessions(): Promise<ClaudeCodeSessionsResponse>;
  getMessages(sessionId: string): Promise<ClaudeCodeMessagesResponse>;
  getStatus(sessionId: string): Promise<ClaudeCodeStatusResponse>;
  upload(payload: ClaudeCodeUploadRequest): Promise<ClaudeCodeUploadResponse>;
  send(payload: ClaudeCodeSendRequest): Promise<ClaudeCodeSendResponse>;
  interrupt(sessionId: string): Promise<ClaudeCodeOkResponse>;
  deleteSession(sessionId: string): Promise<ClaudeCodeOkResponse>;
  patchSession(sessionId: string, patch: ClaudeCodePatchRequest): Promise<ClaudeCodePatchResponse>;
  exportSession(sessionId: string, res: ServerResponse): Promise<void>;
  fsTree(path?: string): Promise<ClaudeCodeFsTreeResponse>;
  stream(sessionId: string, after: number, res: ServerResponse): Promise<void>;
  answer(sessionId: string, payload: ClaudeCodeAnswerRequest): Promise<ClaudeCodeOkResponse>;
  doctor(sessionId: string): Promise<ClaudeCodeDoctorResponse>;
  memoryList(): Promise<ClaudeCodeMemoryListResponse>;
  memoryRead(path: string): Promise<ClaudeCodeMemoryReadResponse>;
  memoryWrite(payload: ClaudeCodeMemoryWriteRequest): Promise<ClaudeCodeMemoryWriteResponse>;
  rewind(sessionId: string, payload: ClaudeCodeRewindRequest): Promise<ClaudeCodeRewindResponse>;
  // v2 control surface
  setMode(sessionId: string, payload: ClaudeCodeModeRequest): Promise<ClaudeCodeOkResponse>;
  approvePlan(sessionId: string): Promise<ClaudeCodeOkResponse>;
  rejectPlan(sessionId: string, payload: ClaudeCodeRejectPlanRequest): Promise<ClaudeCodeOkResponse>;
  context(sessionId: string): Promise<ClaudeCodeContextResponse>;
  compact(sessionId: string): Promise<ClaudeCodeOkResponse>;
  fork(sessionId: string, payload: ClaudeCodeForkRequest): Promise<ClaudeCodeForkResponse>;
  commands(sessionId?: string): Promise<ClaudeCodeCommandsResponse>;
  // Kimi-only serving control (the Claude/Codex agents don't implement these
  // routes; they're mounted only for the Kimi panel).
  servingInfo(): Promise<KimiServingInfoResponse>;
  servingProbe(mode: KimiServingMode): Promise<KimiServingProbeResponse>;
  setServing(sessionId: string, mode: KimiServingMode): Promise<KimiServingSetResponse>;
  isConfigured(): boolean;
  // Boot-time TLS diagnostics (optional so test mocks need not implement it) —
  // see ClaudeCodeBridgeService.configWarning.
  configWarning?(): string | null;
}

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-store",
  "X-Accel-Buffering": "no",
} as const;

// Frames the agent service emits as end-of-stream markers: `done` closes a
// turn (live or replayed) and `stream_end` closes an idle session's replay. A
// 200 stream that ends without either is an upstream failure, never a clean
// close. Matched at line starts only; `data:` lines are single-line JSON so a
// literal newline before "event:" can only be a frame boundary.
const TERMINAL_FRAME_AT_START = /^event: (?:done|stream_end)\r?\n/;
const TERMINAL_FRAME_AFTER_NEWLINE = /\nevent: (?:done|stream_end)\r?\n/;
const TERMINAL_CARRY_CHARS = 32;

export function writeSseErrorFrame(res: ServerResponse, message: string, upstreamStatus: number | null) {
  if (!res.headersSent) res.writeHead(200, SSE_HEADERS);
  // `type` is explicit even though the web parser defaults it from the SSE
  // event name — Android keys on the JSON body alone.
  res.write(`event: error\ndata: ${JSON.stringify({ type: "error", message, upstreamStatus, source: "bridge-proxy" })}\n\n`);
  res.end();
}

export type ClaudeCodeSseRelay = {
  attach(upstream: IncomingMessage): void;
  fail(error: Error, upstreamStatus?: number): void;
  browserClosed(): void;
  terminalSeen(): boolean;
  readonly done: Promise<void>;
};

/**
 * Byte-transparent SSE relay for the Claude Code protocol, split out so its failure paths are unit-testable against a
 * fake upstream. Its clients end a turn on a `done` frame, so a stream that broke without one would leave the panel at
 * "Working…" with no reconnect. A mid-stream upstream error, the proxy's own inactivity timeout and a clean upstream
 * close without a terminal frame therefore each emit an `event: error` frame (message and upstream status where known)
 * before the end, as a non-200 answer does. Codex's clients reconnect on any close and need no such frame.
 */
export function createClaudeCodeSseRelay(res: ServerResponse, label = "Claude Code"): ClaudeCodeSseRelay {
  let settled = false;
  let browserGone = false;
  let terminal = false;
  let carryAtStreamStart = true;
  let carry = "";
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  const finish = () => {
    if (settled) return;
    settled = true;
    resolveDone();
  };
  const fail = (error: Error, upstreamStatus?: number) => {
    if (settled) return;
    if (!browserGone) try { writeSseErrorFrame(res, error.message || `${label} bridge stream failed`, upstreamStatus ?? null); } catch {}
    finish();
  };
  const trackTerminal = (chunk: Buffer) => {
    if (terminal) return;
    const text = carry + chunk.toString("utf8");
    if (TERMINAL_FRAME_AFTER_NEWLINE.test(text) || (carryAtStreamStart && TERMINAL_FRAME_AT_START.test(text))) terminal = true;
    carryAtStreamStart = carryAtStreamStart && text.length <= TERMINAL_CARRY_CHARS;
    carry = text.slice(-TERMINAL_CARRY_CHARS);
  };
  const attach = (upstream: IncomingMessage) => {
    if (settled) { upstream.resume(); return; }
    if (upstream.statusCode !== 200) {
      const chunks: Buffer[] = [];
      upstream.on("data", (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      upstream.on("end", () => {
        const status = upstream.statusCode ?? 500;
        fail(errorFromResponse(status, Buffer.concat(chunks).toString("utf8"), label), status);
      });
      upstream.on("error", (error: Error) => fail(error, upstream.statusCode));
      return;
    }
    if (!browserGone) try { res.writeHead(200, SSE_HEADERS); } catch {}
    upstream.on("data", (chunk: Buffer) => {
      if (settled || browserGone) return;
      trackTerminal(chunk);
      let ok = true;
      try { ok = res.write(chunk); } catch { return; }
      // Backpressure to the browser (parity with the Codex proxy): a
      // WAN client slower than the LAN upstream throttles the pipe instead of
      // accumulating the replay in API memory.
      if (!ok) {
        upstream.pause();
        res.once("drain", () => { if (!browserGone && !settled) upstream.resume(); });
      }
    });
    upstream.on("end", () => {
      if (settled) return;
      if (!terminal) { fail(new Error(`${label} bridge closed the stream without a done frame`), 200); return; }
      if (!browserGone) try { res.end(); } catch {}
      finish();
    });
    upstream.on("error", (error: Error) => fail(error, 200));
    upstream.on("aborted", () => fail(new Error(`${label} bridge connection aborted`), 200));
    upstream.on("close", () => { if (!settled) fail(new Error(`${label} bridge connection closed`), 200); });
  };
  return {
    attach,
    fail,
    browserClosed: () => { browserGone = true; finish(); },
    terminalSeen: () => terminal,
    done,
  };
}

export class ClaudeCodeBridgeService implements ClaudeCodeBridge {
  readonly client: CodingAgentClient;
  private readonly panel: ClaudeCodePanel;
  private readonly label: string;
  private readonly exportFilePrefix: string;

  constructor(config: ClaudeCodeBridgeConfig) {
    const { panel = "claude-code", exportFilePrefix, ...connection } = config;
    this.client = "client" in connection ? connection.client : new CodingAgentClient({ source: "panel", ...connection });
    this.panel = panel;
    this.label = CODING_AGENT_PANEL_LABELS[panel];
    this.exportFilePrefix = exportFilePrefix ?? (panel === "kimi" ? "kimi-code" : "claude-code");
  }

  isConfigured() {
    return this.client.isConfigured();
  }

  configWarning(): string | null {
    return this.client.configWarning();
  }

  async listSessions() {
    return claudeCodeSessionsResponseSchema.parse(await this.call("GET", "/sessions"));
  }

  async getMessages(sessionId: string) {
    return claudeCodeMessagesResponseSchema.parse(await this.call("GET", `/sessions/${encodeURIComponent(sessionId)}/messages`));
  }

  async getStatus(sessionId: string) {
    return claudeCodeStatusResponseSchema.parse(await this.call("GET", `/sessions/${encodeURIComponent(sessionId)}/status`));
  }

  async upload(payload: ClaudeCodeUploadRequest) {
    return claudeCodeUploadResponseSchema.parse(await this.call("POST", "/upload", claudeCodeUploadRequestSchema.parse(payload)));
  }

  async send(payload: ClaudeCodeSendRequest) {
    return claudeCodeSendResponseSchema.parse(await this.call("POST", "/sessions", claudeCodeSendRequestSchema.parse(payload), CODING_AGENT_TIMEOUTS.workMs));
  }

  async interrupt(sessionId: string) {
    return claudeCodeOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/interrupt`));
  }

  async deleteSession(sessionId: string) {
    return claudeCodeOkResponseSchema.parse(await this.call("DELETE", `/sessions/${encodeURIComponent(sessionId)}`));
  }

  async patchSession(sessionId: string, patch: ClaudeCodePatchRequest) {
    return claudeCodePatchResponseSchema.parse(await this.call("PATCH", `/sessions/${encodeURIComponent(sessionId)}`, claudeCodePatchRequestSchema.parse(patch)));
  }

  async fsTree(path?: string) {
    const qs = path ? `?path=${encodeURIComponent(path)}` : "";
    return claudeCodeFsTreeResponseSchema.parse(await this.call("GET", `/fs/tree${qs}`));
  }

  async answer(sessionId: string, payload: ClaudeCodeAnswerRequest) {
    return claudeCodeOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/answer`, claudeCodeAnswerRequestSchema.parse(payload)));
  }

  async doctor(sessionId: string) {
    return claudeCodeDoctorResponseSchema.parse(await this.call("GET", `/sessions/${encodeURIComponent(sessionId)}/doctor`, undefined, CODING_AGENT_TIMEOUTS.workMs));
  }

  async memoryList() {
    return claudeCodeMemoryListResponseSchema.parse(await this.call("GET", "/memory"));
  }

  async memoryRead(path: string) {
    return claudeCodeMemoryReadResponseSchema.parse(await this.call("GET", `/memory/read?path=${encodeURIComponent(path)}`));
  }

  async memoryWrite(payload: ClaudeCodeMemoryWriteRequest) {
    return claudeCodeMemoryWriteResponseSchema.parse(await this.call("PUT", "/memory/write", claudeCodeMemoryWriteRequestSchema.parse(payload)));
  }

  async rewind(sessionId: string, payload: ClaudeCodeRewindRequest) {
    return claudeCodeRewindResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/rewind`, claudeCodeRewindRequestSchema.parse(payload), CODING_AGENT_TIMEOUTS.workMs));
  }

  async setMode(sessionId: string, payload: ClaudeCodeModeRequest) {
    return claudeCodeOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/mode`, claudeCodeModeRequestSchema.parse(payload)));
  }

  async approvePlan(sessionId: string) {
    return claudeCodeOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/approve-plan`));
  }

  async rejectPlan(sessionId: string, payload: ClaudeCodeRejectPlanRequest) {
    return claudeCodeOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/reject-plan`, claudeCodeRejectPlanRequestSchema.parse(payload)));
  }

  async context(sessionId: string) {
    return claudeCodeContextResponseSchema.parse(await this.call("GET", `/sessions/${encodeURIComponent(sessionId)}/context`));
  }

  async compact(sessionId: string) {
    return claudeCodeOkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/compact`, undefined, CODING_AGENT_TIMEOUTS.workMs));
  }

  async fork(sessionId: string, payload: ClaudeCodeForkRequest) {
    return claudeCodeForkResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/fork`, claudeCodeForkRequestSchema.parse(payload), CODING_AGENT_TIMEOUTS.workMs));
  }

  async commands(sessionId?: string) {
    const path = sessionId ? `/sessions/${encodeURIComponent(sessionId)}/commands` : "/commands";
    return claudeCodeCommandsResponseSchema.parse(await this.call("GET", path));
  }

  async servingInfo() {
    return kimiServingInfoResponseSchema.parse(await this.call("GET", "/serving"));
  }

  // The probe sends one short request to the serving mode's endpoint and waits for its answer.
  async servingProbe(mode: KimiServingMode) {
    return kimiServingProbeResponseSchema.parse(await this.call("POST", "/serving/probe", { mode }, CODING_AGENT_TIMEOUTS.workMs));
  }

  async setServing(sessionId: string, mode: KimiServingMode) {
    return kimiServingSetResponseSchema.parse(await this.call("POST", `/sessions/${encodeURIComponent(sessionId)}/serving`, { mode }));
  }

  async exportSession(sessionId: string, res: ServerResponse) {
    // The API names the download for the panel it serves.
    const id8 = sessionId.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, "");
    const relay = createPlainRelay(res, () => ({
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${this.exportFilePrefix}-${id8}.md"`,
    }), this.label);
    await this.client.relay(this.panel, `/sessions/${encodeURIComponent(sessionId)}/export`, res, relay, {
      idleTimeoutMs: CODING_AGENT_TIMEOUTS.downloadIdleMs,
      timeoutMessage: `${this.label} export timeout`,
    });
  }

  async stream(sessionId: string, after: number, res: ServerResponse) {
    await this.client.relay(this.panel, `/sessions/${encodeURIComponent(sessionId)}/stream?after=${after}`, res, createClaudeCodeSseRelay(res, this.label), {
      idleTimeoutMs: CODING_AGENT_TIMEOUTS.streamIdleMs,
      timeoutMessage: `${this.label} bridge timeout (no data for ${CODING_AGENT_TIMEOUTS.streamIdleMs / 1000} s)`,
    });
  }

  private call(method: string, path: string, body?: unknown, timeoutMs?: number) {
    return this.client.json(this.panel, method, path, { body, timeoutMs });
  }
}
