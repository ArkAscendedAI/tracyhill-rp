import { z } from "zod";

import { embeddingRebuildResponseSchema } from "./context";

// Work that takes longer than a request should wait runs as a job: its start route answers 202 `{ job }` at once, and
// the client follows the job (GET /api/jobs/:jobId about once a second) until it ends, done with its result, failed
// with a sentence that says why, or canceled (POST /api/jobs/:jobId/cancel). Every job belongs to one account; another
// account's job is not found. A job is kept for a day after it ends.
//
// A client sends an Idempotency-Key header with each start, one new value per action of the person (a press, a drop):
// a retry of the same start (a dropped connection, a second tap) answers with the job the first one started instead of
// starting another.

/** The header a start route reads its idempotency key from: a short plain token, such as a UUID. */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** How often a client reads a running job. */
export const API_JOB_POLL_MS = 1_000;

/** The kinds of job. A world event's embedding is started by the apply route itself, never by a client. */
export const API_JOB_KINDS = [
  "scene-resolve",
  "embeddings",
  "world-embed",
] as const;
export const apiJobKindSchema = z.enum(API_JOB_KINDS);
export type ApiJobKind = z.infer<typeof apiJobKindSchema>;

export const apiJobStateSchema = z.enum(["running", "done", "failed", "canceled"]);
export type ApiJobState = z.infer<typeof apiJobStateSchema>;

/** How far a job that counts its work is: `done` of `total`. */
export const apiJobCountSchema = z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() });
export type ApiJobCount = z.infer<typeof apiJobCountSchema>;

/** What a job works on, by kind. The list route filters on these fields. */
export const apiJobTargetSchemas = {
  "scene-resolve": z.object({ sessionId: z.string(), messageId: z.string() }),
  embeddings: z.object({ campaignId: z.string(), model: z.string() }),
  "world-embed": z.object({ campaignId: z.string(), runId: z.string() }),
} as const satisfies Record<ApiJobKind, z.ZodTypeAny>;

/** What a finished job answers, by kind. */
export const apiJobResultSchemas = {
  "scene-resolve": z.object({ correctedScene: z.object({ location: z.string(), present: z.array(z.string()), presentUnaware: z.array(z.string()) }) }),
  embeddings: embeddingRebuildResponseSchema,
  "world-embed": embeddingRebuildResponseSchema,
} as const satisfies Record<ApiJobKind, z.ZodTypeAny>;

export type ApiJobTarget<K extends ApiJobKind> = z.infer<(typeof apiJobTargetSchemas)[K]>;
export type ApiJobResult<K extends ApiJobKind> = z.infer<(typeof apiJobResultSchemas)[K]>;

const jobFields = {
  id: z.string(),
  state: apiJobStateSchema,
  /** The step the job is at, as a short line for its card (null when the kind reports none). */
  stage: z.string().nullable(),
  /** How far it is, when the work counts (an embedding rebuild's entries). */
  progress: apiJobCountSchema.nullable(),
  /** Why it failed, as the person reads it. */
  error: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  endedAt: z.string().nullable(),
};

// The casts keep each kind's own target and result types: indexed by a generic kind, the schemas would type as the
// union of every kind's.
function jobOf<K extends ApiJobKind>(kind: K) {
  return z.object({
    ...jobFields,
    kind: z.literal(kind),
    target: apiJobTargetSchemas[kind] as (typeof apiJobTargetSchemas)[K],
    result: apiJobResultSchemas[kind].nullable() as z.ZodNullable<(typeof apiJobResultSchemas)[K]>,
  });
}

export const apiJobSchema = z.discriminatedUnion("kind", [
  jobOf("scene-resolve"),
  jobOf("embeddings"),
  jobOf("world-embed"),
]);
export type ApiJob = z.infer<typeof apiJobSchema>;
export type ApiJobOf<K extends ApiJobKind> = Extract<ApiJob, { kind: K }>;

/** A start route's answer (202), a job read and a cancel. */
export const apiJobResponseSchema = z.object({ job: apiJobSchema });
export type ApiJobResponse = z.infer<typeof apiJobResponseSchema>;

/**
 * GET /api/jobs: the account's running jobs and those that ended in the last ten minutes, oldest first, filtered by
 * kind and by the target's fields.
 */
export const apiJobListQuerySchema = z.object({
  kind: apiJobKindSchema.optional(),
  sessionId: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  campaignId: z.string().min(1).optional(),
}).strict();
export type ApiJobListQuery = z.infer<typeof apiJobListQuerySchema>;
export const apiJobListResponseSchema = z.object({ jobs: z.array(apiJobSchema) });
export type ApiJobListResponse = z.infer<typeof apiJobListResponseSchema>;
