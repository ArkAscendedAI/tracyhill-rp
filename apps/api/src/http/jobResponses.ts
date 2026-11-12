import type { Request, Response } from "express";

import { IDEMPOTENCY_KEY_HEADER, IDEMPOTENCY_KEY_PATTERN, type ApiJob } from "@tracyhill-rp/contracts";

import type { ApiJobs } from "../domain/jobs/apiJobs";
import { firstHeaderValue } from "../lib/headerUtil";
import { HttpError } from "../lib/httpError";

/** The start's idempotency key, or null when it sent none; 400 for one that is not a short plain token. */
export function idempotencyKeyOf(req: Request): string | null {
  const value = firstHeaderValue(req.headers[IDEMPOTENCY_KEY_HEADER])?.trim();
  if (!value) return null;
  if (!IDEMPOTENCY_KEY_PATTERN.test(value)) throw new HttpError(400, "The Idempotency-Key header must be a short plain token, such as a UUID.");
  return value;
}

/**
 * A start route's answer: 202 with the job, never cached. Work that needed no waiting (a choice the server applies
 * without a model call) has ended by the time it is read, so its client has the result without a second read.
 */
export async function sendJob(res: Response, jobs: ApiJobs, userId: string, job: ApiJob): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  res.setHeader("cache-control", "no-store");
  res.status(202).json({ job: jobs.get(userId, job.id) ?? job });
}
