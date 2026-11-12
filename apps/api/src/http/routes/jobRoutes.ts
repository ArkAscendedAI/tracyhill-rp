import { Router, type RequestHandler } from "express";

import { apiJobListQuerySchema } from "@tracyhill-rp/contracts";

import type { ApiJobs } from "../../domain/jobs/apiJobs";
import type { UserRepository } from "../../domain/users/userRepository";
import { describeIssues } from "../describeIssues";
import { createRequireAuth } from "../middleware/requireAuth";

/**
 * The API's jobs (/api/jobs), the account's own only (another account's job is not found):
 *   GET  /?kind=&sessionId=&messageId=&campaignId=&wizardId=   the running jobs and those ended in the last ten minutes
 *   GET  /:jobId                                               one job, live while it runs
 *   POST /:jobId/cancel                                        stops a running job; an ended one comes back unchanged
 * Each answers `{ job }` or `{ jobs }`, never cached: a running job changes every second. The routes that start jobs
 * belong to their features (a scene's resolution under /api/chat, an embedding rebuild under /api/context, and so on).
 */
export function createJobRoutes(jobs: ApiJobs, users: UserRepository) {
  const router = Router();
  router.use(createRequireAuth(users));

  const list: RequestHandler = (req, res) => {
    const parsed = apiJobListQuerySchema.safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ error: `invalid job list request: ${describeIssues(parsed.error)}` }); return; }
    res.setHeader("cache-control", "no-store");
    res.json({ jobs: jobs.list(req.session.userId!, parsed.data) });
  };

  const get: RequestHandler = (req, res) => {
    const job = jobs.get(req.session.userId!, String(req.params.jobId));
    res.setHeader("cache-control", "no-store");
    if (!job) { res.status(404).json({ error: "job not found" }); return; }
    res.json({ job });
  };

  const cancel: RequestHandler = (req, res) => {
    const job = jobs.cancel(req.session.userId!, String(req.params.jobId));
    res.setHeader("cache-control", "no-store");
    if (!job) { res.status(404).json({ error: "job not found" }); return; }
    res.json({ job });
  };

  router.get("/", list);
  router.get("/:jobId", get);
  router.post("/:jobId/cancel", cancel);
  return router;
}
