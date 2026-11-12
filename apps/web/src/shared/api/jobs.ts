import {
  API_JOB_POLL_MS,
  IDEMPOTENCY_KEY_HEADER,
  apiJobListResponseSchema,
  apiJobResponseSchema,
  type ApiJob,
  type ApiJobKind,
  type ApiJobListQuery,
  type ApiJobOf,
} from "@tracyhill-rp/contracts";

import { ApiError, apiFetch } from "./client";

// Work that takes longer than a request should wait runs as a job on the server (/api/jobs): its start answers 202
// with the job at once, and the page follows it, reading it about once a second until it ends, done with its result,
// failed with a sentence that says why, or canceled. Leaving the page stops the reading, never the job. Every answer is
// read through the shared contract, so a body of another shape fails here instead of rendering wrong.

const BASE = "/api/jobs";
const part = encodeURIComponent;

/** A new idempotency key, one per action of the person (a press, a drop, a choice). */
export function newIdempotencyKey(): string {
  const random = globalThis.crypto;
  if (typeof random.randomUUID === "function") return random.randomUUID();
  // randomUUID exists only on secure pages (HTTPS or localhost); a server reached over plain HTTP still has this.
  const bytes = random.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The waits before each new try of a start whose answer never arrived. The same key makes a try safe: the server
 *  answers it with the job the first try started. */
export const START_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

/** No answer came from the API: the connection dropped (fetch rejects with a TypeError), or a proxy in between answered
 *  502 or 504 for it. The request may or may not have reached the server. */
export function isDroppedConnection(error: unknown): boolean {
  if (error instanceof ApiError) return error.status === 502 || error.status === 504;
  return error instanceof TypeError;
}

export function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** Resolves after `ms`; rejects with the signal's reason when it aborts first. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortReason(signal)); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortReason(signal!)); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The job, as the kind the caller asked for; an answer of another kind is the server's mistake and fails here. */
export function jobOfKind<K extends ApiJobKind>(kind: K, job: ApiJob): ApiJobOf<K> {
  if (job.kind !== kind) throw new Error(`The server answered with a job of another kind (${job.kind}, not ${kind}).`);
  return job as ApiJobOf<K>;
}

export type StartJobOptions = {
  /** The action's key; without one, the start makes a new one. A retry of the same action passes the same key. */
  key?: string;
  signal?: AbortSignal;
};

/**
 * Starts a job: POST `path` with `body` and the action's idempotency key, answered 202 `{ job }`. A start whose answer
 * never arrived is sent again with the same key (START_RETRY_DELAYS_MS), so it can never start the work twice. A
 * refusal (the server's HTTP status and sentence) comes back at once as an ApiError.
 */
export async function startJob<K extends ApiJobKind>(kind: K, path: string, body: unknown, options: StartJobOptions = {}): Promise<ApiJobOf<K>> {
  const key = options.key ?? newIdempotencyKey();
  for (let attempt = 0; ; attempt += 1) {
    try {
      const answer = await apiFetch<unknown>(path, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { [IDEMPOTENCY_KEY_HEADER]: key },
        signal: options.signal,
      });
      return jobOfKind(kind, apiJobResponseSchema.parse(answer).job);
    } catch (error) {
      const delay = START_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || options.signal?.aborted || !isDroppedConnection(error)) throw error;
      await wait(delay, options.signal);
    }
  }
}

/** One job, live while it runs. A job of another account, or one gone, is a 404. */
export async function getJob(jobId: string, signal?: AbortSignal): Promise<ApiJob> {
  return apiJobResponseSchema.parse(await apiFetch<unknown>(`${BASE}/${part(jobId)}`, { signal })).job;
}

/** The account's running jobs and those that ended in the last ten minutes, oldest first, of one kind and target. */
export async function listJobs<K extends ApiJobKind>(query: ApiJobListQuery & { kind: K }, signal?: AbortSignal): Promise<ApiJobOf<K>[]> {
  const params = new URLSearchParams();
  for (const [field, value] of Object.entries(query)) if (value !== undefined) params.set(field, value);
  const { jobs } = apiJobListResponseSchema.parse(await apiFetch<unknown>(`${BASE}?${params.toString()}`, { signal }));
  return jobs.filter((job): job is ApiJobOf<K> => job.kind === query.kind);
}

/** Stops a running job; an ended job comes back as it was. */
export async function cancelJob(jobId: string): Promise<ApiJob> {
  return apiJobResponseSchema.parse(await apiFetch<unknown>(`${BASE}/${part(jobId)}/cancel`, { method: "POST" })).job;
}

/** The longest wait between reads of a job while its reads fail. */
export const FOLLOW_RETRY_MAX_MS = 10_000;

export type FollowJobOptions<J extends ApiJob> = {
  /** Aborting stops the reading (an unmount, a newer request); the job runs on. */
  signal?: AbortSignal;
  /** Each read of the job, including the one that saw it end. */
  onUpdate?: (job: J) => void;
  pollMs?: number;
};

/**
 * Reads a running job every `pollMs` (API_JOB_POLL_MS) until it ends, and resolves with the ended job; a job that has
 * already ended (a start answered `done`) resolves at once, with no read. A read that gets no answer, or a server error,
 * is tried again, a little later each time, since the job runs on; a refusal (the job is gone, the account signed out)
 * rejects. Aborting the signal rejects with its AbortError and never cancels the job.
 */
export async function followJob<J extends ApiJob>(job: J, options: FollowJobOptions<J> = {}): Promise<J> {
  const pollMs = options.pollMs ?? API_JOB_POLL_MS;
  let current = job;
  let failures = 0;
  while (current.state === "running") {
    await wait(failures > 0 ? Math.min(pollMs * 2 ** failures, FOLLOW_RETRY_MAX_MS) : pollMs, options.signal);
    let next: ApiJob;
    try {
      next = await getJob(current.id, options.signal);
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) throw error;
      failures += 1;
      continue;
    }
    failures = 0;
    if (next.id !== current.id || next.kind !== current.kind) throw new Error("The server answered with another job.");
    current = next as J;
    options.onUpdate?.(current);
  }
  return current;
}

/** Whether `next` may replace `current`, two reads of one job: an ended job never goes back to running (a list read
 *  sent before a newer read can arrive after it), and otherwise the later update wins. */
export function newerJob(current: ApiJob | undefined, next: ApiJob): boolean {
  if (!current) return true;
  if (current.state !== "running" && next.state === "running") return false;
  if (current.state === "running" && next.state !== "running") return true;
  return next.updatedAt >= current.updatedAt;
}

/** A list with `job` in it: in place of its earlier read when newer, otherwise added, in the order the jobs started. */
export function upsertJob<J extends ApiJob>(jobs: readonly J[], job: J): J[] {
  const at = jobs.findIndex((candidate) => candidate.id === job.id);
  if (at >= 0) return newerJob(jobs[at], job) ? jobs.map((candidate, index) => (index === at ? job : candidate)) : [...jobs];
  return [...jobs, job].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

/** A fresh list read, with any job the page holds a newer read of kept as that read. A job missing from the read has
 *  aged out of the list (or is gone) and leaves it. */
export function mergeJobList<J extends ApiJob>(current: readonly J[] | undefined, fresh: readonly J[]): J[] {
  if (!current?.length) return [...fresh];
  const held = new Map(current.map((job) => [job.id, job]));
  return fresh.map((job) => {
    const mine = held.get(job.id);
    return mine && !newerJob(mine, job) ? mine : job;
  });
}

// ---- The jobs this tab waits on ------------------------------------------------------------------------------------

/**
 * The jobs this tab started or saw running whose end it has not taken in yet, each with what it gives back to the page
 * that takes it in. A page that finds one of them ended takes it in once, its result shown or its failure, and
 * the job is then forgotten here, so a result that was saved or discarded never comes back. A job this tab never saw
 * running (another device's, or one that ended before the page looked) is not taken in. Kept in the tab's
 * sessionStorage, so it survives a reload and never reaches another tab; in memory where the storage is unavailable.
 */
const LEDGER_KEY = "tracyhill-rp.awaited-jobs";
/** As long as the server keeps an ended job. */
const LEDGER_KEEP_MS = 24 * 60 * 60 * 1000;

type LedgerEntry = { at: number; payload?: unknown };
type Ledger = Record<string, LedgerEntry>;

let memoryLedger: Ledger = {};

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

function readLedger(): Ledger {
  const store = storage();
  if (!store) return memoryLedger;
  try {
    const parsed: unknown = JSON.parse(store.getItem(LEDGER_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Ledger) : {};
  } catch {
    return {};
  }
}

function writeLedger(ledger: Ledger): void {
  const cutoff = Date.now() - LEDGER_KEEP_MS;
  const kept: Ledger = {};
  for (const [id, entry] of Object.entries(ledger)) if (typeof entry?.at === "number" && entry.at >= cutoff) kept[id] = entry;
  const store = storage();
  if (!store) { memoryLedger = kept; return; }
  try {
    store.setItem(LEDGER_KEY, JSON.stringify(kept));
  } catch {
    memoryLedger = kept;
  }
}

/**
 * Waits on a job in this tab: a running job seen here, or one this tab started (`started`), even if its start already
 * answered it ended. `payload` is what the job gives back when it is taken in; a job already waited on keeps the payload
 * it has unless a new one is given.
 */
export function awaitJob(job: ApiJob, options: { payload?: unknown; started?: boolean } = {}): void {
  if (job.state !== "running" && !options.started) return;
  const ledger = readLedger();
  const known = ledger[job.id];
  if (known && options.payload === undefined) return;
  ledger[job.id] = { at: known?.at ?? Date.now(), ...(options.payload !== undefined ? { payload: options.payload } : known?.payload !== undefined ? { payload: known.payload } : {}) };
  writeLedger(ledger);
}

/** Whether this tab waits on the job. */
export function isAwaitedJob(jobId: string): boolean {
  return jobId in readLedger();
}

/** What a job waited on here gives back, without taking it in. */
export function awaitedPayload(jobId: string): unknown {
  return readLedger()[jobId]?.payload;
}

/**
 * Takes in an ended job this tab waits on, once: answers its entry (with the payload) and forgets it. Null for a job
 * still running, one taken in already, or one this tab never waited on.
 */
export function takeEndedJob(job: ApiJob): { payload: unknown } | null {
  if (job.state === "running") return null;
  const ledger = readLedger();
  const entry = ledger[job.id];
  if (!entry) return null;
  delete ledger[job.id];
  writeLedger(ledger);
  return { payload: entry.payload };
}

/** Hands each ended job of a list that this tab waits on to `onEnded`, once, with its payload (takeEndedJob). */
export function takeInEndedJobs<J extends ApiJob>(jobs: readonly J[], onEnded: (job: J, payload: unknown) => void): void {
  for (const job of jobs) {
    const taken = takeEndedJob(job);
    if (taken) onEnded(job, taken.payload);
  }
}

/** Forgets every job waited on: at sign-out, or when another account signs in, in this tab. */
export function clearAwaitedJobs(): void {
  memoryLedger = {};
  writeLedger({});
}
