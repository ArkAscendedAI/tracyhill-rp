import { sql } from "drizzle-orm";
import { check, index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { users } from "./users";

// Jobs of the API (migration 0104): work that answers its start at once and runs on in the API process. A row holds
// the job's state, its target and its result (a large result stays where its kind stores it, and the result names
// it). Rows left running by a stopped process are marked failed at boot; rows go a day after their job ended.
export const apiJobs = sqliteTable("api_jobs", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  targetJson: text("target_json").notNull(),
  idempotencyKey: text("idempotency_key"),
  state: text("state").notNull(),
  stage: text("stage"),
  progressJson: text("progress_json"),
  resultJson: text("result_json"),
  error: text("error"),
  deadlineAt: text("deadline_at").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  endedAt: text("ended_at"),
}, (table) => ({
  idempotencyIdx: uniqueIndex("api_jobs_idempotency_idx").on(table.userId, table.kind, table.idempotencyKey).where(sql`${table.idempotencyKey} IS NOT NULL`),
  userIdx: index("api_jobs_user_idx").on(table.userId, table.kind, table.createdAt),
  runningIdx: index("api_jobs_running_idx").on(table.state).where(sql`${table.state} = 'running'`),
  endedIdx: index("api_jobs_ended_idx").on(table.endedAt).where(sql`${table.endedAt} IS NOT NULL`),
  stateCheck: check("api_jobs_state_check", sql`${table.state} IN ('running', 'done', 'failed', 'canceled')`),
}));
