import { readFileSync } from "node:fs";
import * as https from "node:https";

import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

/** The three coding panels, by the names the coding-agent service routes them under. */
export type CodingAgentPanel = "claude-code" | "kimi" | "codex";

export const CODING_AGENT_PANEL_LABELS: Record<CodingAgentPanel, string> = {
  "claude-code": "Claude Code",
  kimi: "Kimi",
  codex: "Codex",
};

export type CodingAgentClientConfig = {
  host: string;
  port: number;
  secret: string;
  servername: string;
  caPath?: string;
  /**
   * "panel" when the panel's own settings name this service, "shared" for the CODING_AGENT_* connection. Only a
   * panel's own connection may lead to a service from before the panels shared one: such a service has no service
   * route and answers its one panel's old paths.
   */
  source?: "panel" | "shared";
};

/** One timeout policy for every panel. */
export const CODING_AGENT_TIMEOUTS = {
  /** A JSON call that reads a session or changes its settings. */
  requestMs: 30_000,
  /** A JSON call that starts or reshapes work on the service: a turn, a fork, a compaction, a review, diagnostics. */
  workMs: 120_000,
  /** A stream with no bytes for this long is dead: the service writes a keepalive every 10 seconds. */
  streamIdleMs: 120_000,
  /** A download (a session export) with no bytes for this long. */
  downloadIdleMs: 60_000,
  /** The service route, read for the coding menu and the path style. */
  statusMs: 15_000,
} as const;

// An error from the service carries the HTTP status it answered with; a transport failure carries none. A plain
// property rather than a subclass, so test doubles can throw `Object.assign(new Error(…), { upstreamStatus: 404 })`.
export type CodingAgentError = Error & { upstreamStatus?: number; upstreamBody?: Record<string, unknown> };

export function codingAgentError(message: string, upstreamStatus?: number): CodingAgentError {
  const error: CodingAgentError = new Error(message);
  if (upstreamStatus) error.upstreamStatus = upstreamStatus;
  return error;
}

export function upstreamStatusOf(error: unknown): number | null {
  const status = (error as { upstreamStatus?: unknown } | null)?.upstreamStatus;
  return typeof status === "number" ? status : null;
}

/** The JSON object the service answered with on a failure, for a route that relays a failure's body as it is. */
export function upstreamBodyOf(error: unknown): Record<string, unknown> | null {
  const body = (error as { upstreamBody?: unknown } | null)?.upstreamBody;
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

/** The error for an answer of 400 or more: the service's own message when it sent one. */
export function errorFromResponse(status: number, raw: string, label: string): CodingAgentError {
  // The app's secret or address was refused: never the browser's sign-in, so say whose setting it is.
  if (status === 401) return codingAgentError(`The ${label} service refused the secret this server sends`, status);
  if (status === 403) return codingAgentError(`The ${label} service refused this server's address`, status);
  let message = `${label} bridge error (${status})`;
  let body: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
      if (typeof body.error === "string" && body.error) message = body.error;
    }
  } catch {}
  const error = codingAgentError(message, status);
  if (body) error.upstreamBody = body;
  return error;
}

const servicePanelSchema = z.object({
  id: z.string(),
  ok: z.boolean().optional(),
  ready: z.boolean().optional(),
  auth: z.string().optional(),
  error: z.string().optional(),
  models: z.array(z.unknown()).optional(),
  defaultModel: z.string().optional(),
  efforts: z.array(z.string()).optional(),
  defaultEffort: z.string().optional(),
}).passthrough();

const serviceStatusSchema = z.object({
  version: z.string().optional(),
  panels: z.array(servicePanelSchema),
}).passthrough();

export type CodingAgentServicePanel = z.infer<typeof servicePanelSchema>;

/** What the service route says: the panels a coding-agent service offers, an older service, or why it gave no answer. */
export type CodingAgentServiceStatus =
  | { kind: "service"; version: string | null; panels: CodingAgentServicePanel[] }
  | { kind: "legacy" }
  | { kind: "unreachable"; error: string; upstreamStatus: number | null };

const STATUS_TTL_MS = 60_000;
const UNREACHABLE_TTL_MS = 10_000;

/** Receives one upstream answer and turns it into the browser's response; settles `done` when that is over. */
export type UpstreamRelay = {
  attach(upstream: IncomingMessage): void;
  fail(error: Error, upstreamStatus?: number): void;
  browserClosed(): void;
  readonly done: Promise<void>;
};

/**
 * Relays a 200 answer to the browser byte for byte, with backpressure. Any other answer, and a failure before or
 * after the headers, rejects `done` for the route to report.
 */
export function createPlainRelay(res: ServerResponse, headers: (upstream: IncomingMessage) => Record<string, string>, label: string): UpstreamRelay {
  let settled = false;
  let browserGone = false;
  let resolveDone!: () => void;
  let rejectDone!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // The route awaits `done` only after the request is open; a failure before then must not count as unhandled.
  done.catch(() => {});
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    if (error) rejectDone(error);
    else resolveDone();
  };
  return {
    attach(upstream) {
      if (settled) { upstream.resume(); return; }
      const status = upstream.statusCode ?? 500;
      if (status !== 200) {
        const chunks: Buffer[] = [];
        upstream.on("data", (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        upstream.on("end", () => finish(errorFromResponse(status, Buffer.concat(chunks).toString("utf8"), label)));
        upstream.on("error", (error: Error) => finish(error));
        return;
      }
      if (!browserGone) try { res.writeHead(200, headers(upstream)); } catch {}
      upstream.on("data", (chunk: Buffer) => {
        if (settled || browserGone) return;
        let ok = true;
        try { ok = res.write(chunk); } catch { return; }
        // A browser slower than the service throttles the pipe instead of buffering it in API memory.
        if (!ok) {
          upstream.pause();
          res.once("drain", () => { if (!browserGone && !settled) upstream.resume(); });
        }
      });
      upstream.on("end", () => {
        if (settled) return;
        if (!browserGone) try { res.end(); } catch {}
        finish();
      });
      upstream.on("error", (error: Error) => finish(error));
      upstream.on("close", () => { if (!settled) finish(codingAgentError(`${label} bridge connection closed`)); });
    },
    fail: (error) => finish(error),
    browserClosed: () => { browserGone = true; finish(); },
    done,
  };
}

/**
 * The app's connection to one coding-agent service: its TLS certificate, secret and timeouts, the same for every
 * panel it serves. It learns from the service route which panels the service offers and which paths to use: a
 * coding-agent service answers each panel under /v2/<panel>/, and a service from before the panels shared one answers
 * its panel's old paths.
 */
export class CodingAgentClient {
  private readonly ca?: Buffer;
  private readonly caError: string | null = null;
  private cached: { status: CodingAgentServiceStatus; at: number } | null = null;
  private inflight: Promise<CodingAgentServiceStatus> | null = null;

  constructor(readonly config: CodingAgentClientConfig, private readonly now: () => number = Date.now) {
    // An unreadable CA must not take the API down at boot for an admin-only panel: configWarning() reports it, and
    // every request fails with that reason instead of a bare TLS error.
    if (config.caPath) {
      try { this.ca = readFileSync(config.caPath); }
      catch (error) { this.caError = `CA file unreadable (${config.caPath}): ${error instanceof Error ? error.message : String(error)}`; }
    }
  }

  isConfigured() {
    return Boolean(this.config.host && this.config.port && this.config.secret);
  }

  /** Where the service listens, for messages. */
  describe() {
    return `${this.config.host}:${this.config.port}`;
  }

  // isConfigured() ignores the CA, but with the CA path unset or unreadable every TLS handshake to the self-signed
  // service fails at request time. createApp records this as a warning at boot.
  configWarning(): string | null {
    if (!this.isConfigured()) return null;
    if (this.caError) return this.caError;
    if (!this.config.caPath) return `CA path is unset: TLS handshakes to the self-signed service at ${this.describe()} will fail unless its certificate is in the system trust store`;
    return null;
  }

  /** The service route's answer, kept for a minute (ten seconds after a failure). */
  async serviceStatus(options: { force?: boolean } = {}): Promise<CodingAgentServiceStatus> {
    const cached = this.cached;
    const ttl = cached?.status.kind === "unreachable" ? UNREACHABLE_TTL_MS : STATUS_TTL_MS;
    if (!options.force && cached && this.now() - cached.at < ttl) return cached.status;
    this.inflight ??= this.fetchServiceStatus()
      .then((status) => { this.cached = { status, at: this.now() }; return status; })
      .finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** One panel's JSON call. */
  async json(panel: CodingAgentPanel, method: string, path: string, options: { body?: unknown; timeoutMs?: number } = {}): Promise<unknown> {
    const label = CODING_AGENT_PANEL_LABELS[panel];
    this.ensureConfigured(label);
    return this.rawJson(method, await this.panelPath(panel, path), options.body, options.timeoutMs ?? CODING_AGENT_TIMEOUTS.requestMs, label);
  }

  /** One panel's stream or download, handed to `relay`; resolves when the relay is done. */
  async relay(panel: CodingAgentPanel, path: string, res: ServerResponse, relay: UpstreamRelay, options: { idleTimeoutMs: number; timeoutMessage: string }) {
    this.ensureConfigured(CODING_AGENT_PANEL_LABELS[panel]);
    let browserGone = false;
    let request: ClientRequest | null = null;
    // Registered before the path is known: a browser that leaves meanwhile must not leave a stream open upstream.
    res.once("close", () => {
      browserGone = true;
      relay.browserClosed();
      try { request?.destroy(); } catch {}
    });
    const fullPath = await this.panelPath(panel, path);
    if (browserGone) return;
    request = this.open("GET", fullPath, (upstream) => relay.attach(upstream));
    request.on("error", (error) => relay.fail(error));
    // The relay hears the timeout before the destroy, so the browser sees this message rather than a bare abort.
    request.setTimeout(options.idleTimeoutMs, () => {
      relay.fail(codingAgentError(options.timeoutMessage));
      request?.destroy();
    });
    request.end();
    await relay.done;
  }

  /** The request path for one panel's route on this service. */
  async panelPath(panel: CodingAgentPanel, path: string): Promise<string> {
    const status = await this.serviceStatus();
    if (status.kind !== "legacy") return `/v2/${panel}${path}`;
    if (this.config.source === "shared") {
      throw codingAgentError(`The service at ${this.describe()} has no service route, so it is not the coding-agent service; run tools/coding-agent-service there`);
    }
    return panel === "codex" ? `/v2${path}` : path;
  }

  private async fetchServiceStatus(): Promise<CodingAgentServiceStatus> {
    if (!this.isConfigured() || this.caError) {
      return { kind: "unreachable", error: this.caError ?? "Not set up", upstreamStatus: null };
    }
    try {
      const parsed = serviceStatusSchema.safeParse(await this.rawJson("GET", "/v2/service", undefined, CODING_AGENT_TIMEOUTS.statusMs, "coding-agent"));
      if (!parsed.success) return { kind: "unreachable", error: `The service at ${this.describe()} answered its service route with an unexpected body`, upstreamStatus: null };
      return { kind: "service", version: parsed.data.version ?? null, panels: parsed.data.panels };
    } catch (error) {
      const upstreamStatus = upstreamStatusOf(error);
      if (upstreamStatus === 404) return { kind: "legacy" };
      return { kind: "unreachable", error: error instanceof Error ? error.message : String(error), upstreamStatus };
    }
  }

  private rawJson(method: string, path: string, body: unknown, timeoutMs: number, label: string) {
    const payload = body === undefined ? null : JSON.stringify(body);
    return new Promise<unknown>((resolve, reject) => {
      const request = this.open(method, path, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        response.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const status = response.statusCode ?? 500;
          if (status >= 400) { reject(errorFromResponse(status, raw, label)); return; }
          try { resolve(raw ? JSON.parse(raw) : {}); }
          catch { reject(codingAgentError(`${label} bridge returned invalid JSON`)); }
        });
        response.on("error", reject);
      }, payload);
      request.on("error", reject);
      request.setTimeout(timeoutMs, () => request.destroy(codingAgentError(`${label} bridge timeout`)));
      if (payload) request.write(payload);
      request.end();
    });
  }

  private open(method: string, path: string, handler: (response: IncomingMessage) => void, payload?: string | null) {
    return https.request({
      // A fresh connection for every call. The API can pause its event loop during synchronous work; a pooled socket
      // may expire on the service meanwhile, and reusing it resets the call. Mutating calls are never retried, so a
      // reset would surface as a misleading transport error. A fresh connection keeps the pinned CA and name checks.
      agent: false,
      hostname: this.config.host,
      port: this.config.port,
      path,
      method,
      ca: this.ca,
      // TLS hostname verification uses Node's default (the certificate's CN/SAN against servername).
      servername: this.config.servername,
      headers: {
        Authorization: `Bearer ${this.config.secret}`,
        "Content-Type": "application/json",
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
      },
    }, handler);
  }

  private ensureConfigured(label: string) {
    if (!this.isConfigured()) throw codingAgentError(`${label} bridge unavailable`);
    if (this.caError) throw codingAgentError(`${label} bridge unavailable: ${this.caError}`);
  }
}
