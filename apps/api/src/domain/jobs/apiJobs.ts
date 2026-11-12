import type { Logger } from "pino";

import {
  type ApiJob,
  type ApiJobCount,
  type ApiJobKind,
  type ApiJobListQuery,
  type ApiJobResult,
  type ApiJobState,
  type ApiJobTarget,
} from "@tracyhill-rp/contracts";

import { HttpError } from "../../lib/httpError";
import { createId } from "../../lib/ids";
import type { ApiJobRepository, ApiJobRow } from "./apiJobRepository";

/** A kind's limits: running jobs per target (409), per account and on the server (429), and how long one may run. */
export type ApiJobLimits = { perTarget: number; perAccount: number; total: number; deadlineMs: number };

const MINUTE = 60_000;

/**
 * Each kind's limits. A deadline is the work's own ceiling with a margin: a composer call has the 35-minute backstop
 * of every model call, and an embedding rebuild's deadline grows with its entries (the route passes it).
 */
export const API_JOB_LIMITS: Record<ApiJobKind, ApiJobLimits> = {
  "scene-resolve": { perTarget: 1, perAccount: 4, total: 16, deadlineMs: 40 * MINUTE },
  embeddings: { perTarget: 1, perAccount: 2, total: 4, deadlineMs: 30 * MINUTE },
  "world-embed": { perTarget: 1, perAccount: 4, total: 8, deadlineMs: 30 * MINUTE },
};

/** How long an ended job stays in the list route, and how long its row is kept. */
export const API_JOB_LISTED_MS = 10 * MINUTE;
export const API_JOB_KEPT_MS = 24 * 60 * MINUTE;

/** What a job that a stopped server left running says, at shutdown and at the next boot. */
export const RESTARTED_TEXT = "The server restarted while this was running.";

/** The target fields that tell two jobs of a kind apart for its per-target limit. */
const TARGET_KEY: Record<ApiJobKind, readonly string[]> = {
  "scene-resolve": ["sessionId", "messageId"],
  embeddings: ["campaignId"],
  "world-embed": ["campaignId", "runId"],
};

/** Each kind's sentences: what the work is doing, the per-target and per-account refusals, and a failure's lead. */
const KIND_TEXT: Record<ApiJobKind, { doing: string; perTarget: string; perAccount: string; failed: string }> = {
  "scene-resolve": {
    doing: "Resolving the scene",
    perTarget: "This scene is already being resolved.",
    perAccount: "Four scenes are already being resolved for this account.",
    failed: "The scene couldn't be resolved",
  },
  embeddings: {
    doing: "Rebuilding the embeddings",
    perTarget: "This campaign's embeddings are already being rebuilt.",
    perAccount: "Embeddings are already being rebuilt for two campaigns of this account.",
    failed: "The embeddings couldn't be rebuilt",
  },
  "world-embed": {
    doing: "Embedding the new entries",
    perTarget: "This tick's new entries are already being embedded.",
    perAccount: "New entries are already being embedded for four ticks of this account.",
    failed: "The new entries couldn't be embedded",
  },
};

const SERVER_BUSY = "The server is running as many of these as it can. Try again in a minute.";
const END_WRITE_ATTEMPTS = 5;
const END_WRITE_RETRY_MS = 3_000;
const SHUTTING_DOWN = "The server is shutting down. Try again in a minute.";
const KEY_REUSED = "This request's Idempotency-Key was already used for other work. Send a new key for a new action.";

/** What a job's work gets: its stop signal, and where it reports its step and how far it is. */
export type ApiJobContext = {
  jobId: string;
  /** Aborted when the job is canceled, reaches its deadline or the server shuts down. */
  signal: AbortSignal;
  /** The step the work is at, for the job's card; ignored once the job has ended. */
  stage(text: string | null): void;
  /** How far the counted work is. */
  progress(done: number, total: number): void;
};

/** A job in memory: its row's fields, live, while it runs in this process. */
type JobRecord = {
  id: string;
  userId: string;
  kind: ApiJobKind;
  target: Record<string, unknown>;
  idempotencyKey: string | null;
  state: ApiJobState;
  stage: string | null;
  progress: ApiJobCount | null;
  result: unknown;
  error: string | null;
  deadlineAt: string;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  controller: AbortController;
  deadline: ReturnType<typeof setTimeout> | null;
  startedMs: number;
};

type Ending =
  | { state: "done"; result: unknown }
  | { state: "failed"; error: string; reason?: "deadline" | "shutdown" }
  | { state: "canceled" };

/**
 * The API's jobs: work that answers its start at once (202) and runs on in this process, followed by the client
 * through GET /api/jobs/:jobId. A job's row (apiJobRepository.ts) is written when it starts and when it ends; while it
 * runs, its live step and progress are in memory, and reads take them from there. Each job logs `api job started` and
 * `api job ended` with its id and kind, and a deploy can count the running rows before it restarts the API. A row left running by a process
 * that stopped is marked failed at the next boot (recover), and rows go a day after their job ended (sweep).
 *
 * A start may carry the client's idempotency key: a second start of the same kind by the same account with the same
 * key answers with the first start's job, for as long as its row is kept. Every read is the account's own.
 */
export class ApiJobs {
  private readonly running = new Map<string, JobRecord>();
  /** Each job's work until it settles, which can be after the job has ended (a canceled call unwinding). */
  private readonly works = new Map<string, Promise<void>>();
  private readonly limits: Record<ApiJobKind, ApiJobLimits>;
  private readonly logger: Logger | null;
  private readonly now: () => number;
  private closed = false;

  constructor(
    private readonly repository: ApiJobRepository,
    options: { logger?: Logger | null; limits?: Partial<Record<ApiJobKind, Partial<ApiJobLimits>>>; now?: () => number } = {},
  ) {
    this.limits = Object.fromEntries(Object.entries(API_JOB_LIMITS).map(([kind, limits]) => [kind, { ...limits, ...options.limits?.[kind as ApiJobKind] }])) as Record<ApiJobKind, ApiJobLimits>;
    this.logger = options.logger ?? null;
    this.now = options.now ?? Date.now;
  }

  /** At boot: every job a stopped process left running is marked failed, so its client reads why. */
  recover(): number {
    const marked = this.repository.failRunning(RESTARTED_TEXT, this.iso());
    if (marked > 0) this.logger?.info({ jobs: marked }, "api jobs left running by a stopped process marked failed");
    return marked;
  }

  /** Deletes the rows of jobs that ended more than a day ago. */
  sweep(): number {
    return this.repository.deleteEndedBefore(new Date(this.now() - API_JOB_KEPT_MS).toISOString());
  }

  /**
   * The job a start with this key already began, or null. The same key for another target is a client's mistake
   * (409), never a reason to answer with the other target's job.
   */
  existing<K extends ApiJobKind>(userId: string, kind: K, idempotencyKey: string | null, target: ApiJobTarget<K>): ApiJob | null {
    if (!idempotencyKey) return null;
    const row = this.repository.findByKey(userId, kind, idempotencyKey);
    if (!row) return null;
    if (!sameTarget(parseJson(row.targetJson), target)) throw new HttpError(409, KEY_REUSED);
    return this.viewOf(row);
  }

  /**
   * Starts a job and returns it running: the work starts inside this call. Answers with the earlier job for a key
   * already used; refuses (409) past the kind's per-target limit, (429) past its per-account or server limit, and
   * (503) once the server is shutting down.
   */
  start<K extends ApiJobKind>(input: {
    userId: string;
    kind: K;
    target: ApiJobTarget<K>;
    idempotencyKey?: string | null;
    /** The job's own deadline, when its work's size sets one (an embedding rebuild's entries). */
    deadlineMs?: number;
    stage?: string | null;
    run(context: ApiJobContext): Promise<ApiJobResult<K>>;
  }): ApiJob {
    if (this.closed) throw new HttpError(503, SHUTTING_DOWN);
    const earlier = this.existing(input.userId, input.kind, input.idempotencyKey ?? null, input.target);
    if (earlier) return earlier;
    const limits = this.limits[input.kind];
    const target = input.target as Record<string, unknown>;
    // A record whose end is not written yet stays in memory but no longer counts.
    const ofKind = [...this.running.values()].filter((record) => record.kind === input.kind && record.state === "running");
    const mine = ofKind.filter((record) => record.userId === input.userId);
    const key = targetKey(input.kind, target);
    if (mine.filter((record) => targetKey(record.kind, record.target) === key).length >= limits.perTarget) throw new HttpError(409, KIND_TEXT[input.kind].perTarget);
    if (mine.length >= limits.perAccount) throw new HttpError(429, KIND_TEXT[input.kind].perAccount);
    if (ofKind.length >= limits.total) throw new HttpError(429, SERVER_BUSY);

    const startedMs = this.now();
    const createdAt = new Date(startedMs).toISOString();
    const deadlineMs = Math.max(1, Math.round(input.deadlineMs ?? limits.deadlineMs));
    const record: JobRecord = {
      id: createId(),
      userId: input.userId,
      kind: input.kind,
      target: { ...target },
      idempotencyKey: input.idempotencyKey ?? null,
      state: "running",
      stage: input.stage ?? null,
      progress: null,
      result: null,
      error: null,
      deadlineAt: new Date(startedMs + deadlineMs).toISOString(),
      createdAt,
      updatedAt: createdAt,
      endedAt: null,
      controller: new AbortController(),
      deadline: null,
      startedMs,
    };
    this.repository.insert({
      id: record.id, userId: record.userId, kind: record.kind, targetJson: JSON.stringify(record.target), idempotencyKey: record.idempotencyKey,
      state: "running", stage: record.stage, progressJson: null, resultJson: null, error: null, deadlineAt: record.deadlineAt,
      createdAt, updatedAt: createdAt, endedAt: null,
    });
    this.running.set(record.id, record);
    record.deadline = setTimeout(() => this.stop(record, "deadline"), deadlineMs);
    record.deadline.unref?.();
    this.logger?.info({ jobId: record.id, kind: record.kind }, "api job started");

    const live = () => record.state === "running";
    const context: ApiJobContext = {
      jobId: record.id,
      signal: record.controller.signal,
      stage: (text) => {
        if (!live() || text === record.stage) return;
        record.stage = text;
        record.updatedAt = this.iso();
        try { this.repository.setStage(record.id, text, record.updatedAt); } catch (error) { this.logger?.warn({ jobId: record.id, err: error }, "api job stage not written"); }
      },
      progress: (done, total) => {
        if (!live()) return;
        record.progress = { done: Math.max(0, Math.floor(done)), total: Math.max(0, Math.floor(total)) };
        record.updatedAt = this.iso();
      },
    };
    // The work starts now, inside this call; a run that throws at once ends like one that rejects.
    const work: Promise<void> = (async () => input.run(context))()
      .then(
        (result) => this.end(record, { state: "done", result }),
        (error: unknown) => {
          if (!live()) return;
          const text = failureText(record.kind, error);
          if (!(error instanceof HttpError)) this.logger?.error({ jobId: record.id, kind: record.kind, err: error }, "api job failed");
          this.end(record, { state: "failed", error: text });
        },
      )
      .finally(() => { this.works.delete(record.id); });
    this.works.set(record.id, work);
    return view(record);
  }

  /** The account's job, live while it runs; null for no such job of the account. */
  get(userId: string, jobId: string): ApiJob | null {
    const record = this.running.get(jobId);
    if (record) return record.userId === userId ? view(record) : null;
    const row = this.repository.find(userId, jobId);
    return row ? this.viewOf(row) : null;
  }

  /** The account's running jobs and those that ended in the last ten minutes, oldest first, by kind and target. */
  list(userId: string, query: ApiJobListQuery): ApiJob[] {
    const endedSince = new Date(this.now() - API_JOB_LISTED_MS).toISOString();
    const filters = Object.entries(query).filter(([field, value]) => field !== "kind" && value !== undefined);
    return this.repository.listRecent(userId, query.kind, endedSince)
      .map((row) => this.viewOf(row))
      .filter((job) => filters.every(([field, value]) => (job.target as Record<string, unknown>)[field] === value));
  }

  /** Stops a running job at once; an ended job comes back unchanged. Null for no such job of the account. */
  cancel(userId: string, jobId: string): ApiJob | null {
    const record = this.running.get(jobId);
    if (record && record.userId === userId) {
      this.stop(record, "canceled");
      return view(record);
    }
    return this.get(userId, jobId);
  }

  /** How many jobs run in this process. */
  runningCount(): number {
    return [...this.running.values()].filter((record) => record.state === "running").length;
  }

  /** Resolves once the job's work has settled, or, without an id, the work of every job started so far. */
  async settled(jobId?: string): Promise<void> {
    if (jobId !== undefined) {
      await this.works.get(jobId);
      return;
    }
    while (this.works.size > 0) await Promise.allSettled([...this.works.values()]);
  }

  /** Refuses new jobs, marks every running one failed (the server is restarting) and stops its work, then waits up to
   *  `waitMs` for the work to unwind. */
  async shutdown(waitMs = 5_000): Promise<void> {
    this.closed = true;
    for (const record of [...this.running.values()]) this.stop(record, "shutdown");
    for (const record of [...this.running.values()]) this.writeEnd(record);
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([this.settled(), new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
    if (timer) clearTimeout(timer);
  }

  private stop(record: JobRecord, reason: "canceled" | "deadline" | "shutdown") {
    if (record.state !== "running") return;
    const minutes = Math.round((Date.parse(record.deadlineAt) - record.startedMs) / MINUTE);
    if (reason === "canceled") this.end(record, { state: "canceled" });
    else if (reason === "deadline") this.end(record, { state: "failed", reason, error: `${KIND_TEXT[record.kind].doing} took longer than ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so it was stopped.` });
    else this.end(record, { state: "failed", reason, error: RESTARTED_TEXT });
    // The default abort reason, an AbortError, is what every network call recognizes as a stop.
    record.controller.abort();
  }

  private end(record: JobRecord, ending: Ending) {
    if (record.state !== "running") return;
    if (record.deadline) clearTimeout(record.deadline);
    record.deadline = null;
    const endedMs = this.now();
    record.state = ending.state;
    record.endedAt = new Date(endedMs).toISOString();
    record.updatedAt = record.endedAt;
    if (ending.state === "done") record.result = ending.result;
    if (ending.state === "failed") record.error = ending.error;
    this.writeEnd(record);
    this.logger?.info({
      jobId: record.id,
      kind: record.kind,
      state: record.state,
      ...(ending.state === "failed" && ending.reason ? { reason: ending.reason } : {}),
      ms: endedMs - record.startedMs,
    }, "api job ended");
  }

  /**
   * Writes an ended job's row, and then forgets the record. A write that fails (the database busy past its timeout)
   * keeps the ended record in memory, so this process still answers it as ended, and tries again in a few seconds, up
   * to five times; the row's deadline bounds how long it counts as running meanwhile.
   */
  private writeEnd(record: JobRecord, attempt = 1) {
    if (record.state === "running" || !this.running.has(record.id)) return;
    try {
      this.repository.end(record.id, {
        state: record.state,
        stage: record.stage,
        progressJson: record.progress ? JSON.stringify(record.progress) : null,
        resultJson: record.state === "done" ? JSON.stringify(record.result ?? null) : null,
        error: record.error,
        endedAt: record.endedAt ?? this.iso(),
      });
      this.running.delete(record.id);
    } catch (error) {
      this.logger?.error({ jobId: record.id, attempt, err: error }, "api job end not written");
      if (attempt >= END_WRITE_ATTEMPTS || this.closed) return;
      const retry = setTimeout(() => this.writeEnd(record, attempt + 1), END_WRITE_RETRY_MS);
      retry.unref?.();
    }
  }

  /** A row as the client reads it, live from memory while its job runs in this process. */
  private viewOf(row: ApiJobRow): ApiJob {
    const record = this.running.get(row.id);
    if (record) return view(record);
    return {
      id: row.id,
      kind: row.kind,
      state: row.state,
      stage: row.stage,
      progress: row.progressJson ? parseJson(row.progressJson) : null,
      target: parseJson(row.targetJson),
      result: row.resultJson ? parseJson(row.resultJson) : null,
      error: row.error,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      endedAt: row.endedAt,
    } as ApiJob;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}

function view(record: JobRecord): ApiJob {
  return {
    id: record.id,
    kind: record.kind,
    state: record.state,
    stage: record.stage,
    progress: record.progress ? { ...record.progress } : null,
    target: { ...record.target },
    result: record.state === "done" ? record.result : null,
    error: record.error,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    endedAt: record.endedAt,
  } as ApiJob;
}

function targetKey(kind: ApiJobKind, target: Record<string, unknown>): string {
  return JSON.stringify(TARGET_KEY[kind].map((field) => target[field] ?? null));
}

function sameTarget(stored: unknown, target: unknown): boolean {
  return JSON.stringify(sortKeys(stored)) === JSON.stringify(sortKeys(target));
}

function sortKeys(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A notice's sentence: the lead, then the detail with its own final punctuation replaced by one period. */
export function noticeSentence(lead: string, detail: string): string {
  const text = detail.trim().replace(/[.!?\s]+$/, "");
  return text ? `${lead}: ${text}.` : `${lead}.`;
}

/**
 * What a failed job says. A refusal's own sentence, or a provider's or backend's words, reach the person; a fault of
 * the server itself (the database, the disk) is logged and the person reads only the kind's lead, since its message
 * names the server's internals.
 */
function failureText(kind: ApiJobKind, error: unknown): string {
  if (error instanceof HttpError) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^(SQLITE_|E[A-Z]{2,}$)/.test(code)) return `${KIND_TEXT[kind].failed}.`;
  return noticeSentence(KIND_TEXT[kind].failed, errorText(error));
}
