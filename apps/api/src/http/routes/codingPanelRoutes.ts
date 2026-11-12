import { Router, type RequestHandler } from "express";

import type { CodingPanelsResponse } from "@tracyhill-rp/contracts";

import type { UserRepository } from "../../domain/users/userRepository";
import { createRequireAuth } from "../middleware/requireAuth";

// Admin only, like the panels themselves: each coding panel's state, so the clients show the panels its service
// offers and say why the others are unavailable.
export function createCodingPanelRoutes(readiness: () => Promise<CodingPanelsResponse>, requireAdmin: RequestHandler, users: UserRepository) {
  const router = Router();
  router.use(createRequireAuth(users), requireAdmin);
  router.get("/", async (_req, res) => {
    try {
      res.json(await readiness());
    } catch (error) {
      res.status(503).json({ error: error instanceof Error ? error.message : "Coding panel states unavailable" });
    }
  });
  return router;
}
