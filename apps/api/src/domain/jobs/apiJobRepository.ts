import { and, asc, eq, gte, isNotNull, lt, or } from "drizzle-orm";

import { apiJobs, type DatabaseClient } from "@tracyhill-rp/db";
import type { ApiJobKind, ApiJobState } from "@tracyhill-rp/contracts";

export type ApiJobRow = typeof apiJobs.$inferSelect;

/** How a job ended, as its row records it. */
export type ApiJobEnd = {
  state: Exclude<ApiJobState, "running">;
  stage: string | null;
  progressJson: string | null;
  resultJson: string | null;
  error: string | null;
  endedAt: string;
};

/** The rows of the API's jobs (apiJobs.ts keeps the running ones in memory as well). Every read is the account's own. */
export class ApiJobRepository {
  constructor(private readonly db: DatabaseClient["db"]) {}

  insert(row: ApiJobRow) {
    this.db.insert(apiJobs).values(row).run();
  }

  find(userId: string, jobId: string): ApiJobRow | undefined {
    return this.db.select().from(apiJobs).where(and(eq(apiJobs.id, jobId), eq(apiJobs.userId, userId))).get();
  }

  findByKey(userId: string, kind: ApiJobKind, idempotencyKey: string): ApiJobRow | undefined {
    return this.db.select().from(apiJobs)
      .where(and(eq(apiJobs.userId, userId), eq(apiJobs.kind, kind), eq(apiJobs.idempotencyKey, idempotencyKey)))
      .get();
  }

  /** The account's running jobs and those that ended at or after `endedSince`, oldest first. */
  listRecent(userId: string, kind: ApiJobKind | undefined, endedSince: string): ApiJobRow[] {
    return this.db.select().from(apiJobs)
      .where(and(
        eq(apiJobs.userId, userId),
        kind ? eq(apiJobs.kind, kind) : undefined,
        or(eq(apiJobs.state, "running"), gte(apiJobs.endedAt, endedSince)),
      ))
      .orderBy(asc(apiJobs.createdAt))
      .all();
  }

  setStage(jobId: string, stage: string | null, updatedAt: string) {
    this.db.update(apiJobs).set({ stage, updatedAt }).where(and(eq(apiJobs.id, jobId), eq(apiJobs.state, "running"))).run();
  }

  /** Writes the end of a running job; false when the row is gone (its account was deleted) or already ended. */
  end(jobId: string, end: ApiJobEnd): boolean {
    return this.db.update(apiJobs)
      .set({ ...end, updatedAt: end.endedAt })
      .where(and(eq(apiJobs.id, jobId), eq(apiJobs.state, "running")))
      .run().changes > 0;
  }

  /** Marks every running job failed (a process that stopped left them): the number marked. */
  failRunning(error: string, at: string): number {
    return this.db.update(apiJobs)
      .set({ state: "failed", error, endedAt: at, updatedAt: at })
      .where(eq(apiJobs.state, "running"))
      .run().changes;
  }

  /** Deletes the jobs that ended before `endedBefore`: the number deleted. */
  deleteEndedBefore(endedBefore: string): number {
    return this.db.delete(apiJobs).where(and(isNotNull(apiJobs.endedAt), lt(apiJobs.endedAt, endedBefore))).run().changes;
  }
}
