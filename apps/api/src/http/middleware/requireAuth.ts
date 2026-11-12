import type { RequestHandler } from "express";

import type { UserRepository } from "../../domain/users/userRepository";
import { setAccountRole } from "../auditContext";

export function createRequireAuth(users: UserRepository): RequestHandler {
  return (req, res, next) => {
    if (!req.session.userId) {
      res.status(401).json({ error: "authentication required" });
      return;
    }
    const user = users.findById(req.session.userId);
    if (!user) {
      req.session.destroy(() => {});
      res.status(401).json({ error: "authentication required" });
      return;
    }
    setAccountRole(res, user.role);
    next();
  };
}
