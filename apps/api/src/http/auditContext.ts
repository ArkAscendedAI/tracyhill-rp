import type { Request, Response } from "express";

import { requestIdHeader } from "@tracyhill-rp/logging";

import type { AuditContext } from "../domain/audit/auditService";

// The signed-in account's role as read from its account row by the auth guards on this request. Audit rows take it
// from here, so a session opened before a role change records the role the account holds now.
const ACCOUNT_ROLE_LOCAL = "accountRole";

export function setAccountRole(res: Response, role: string) {
  res.locals[ACCOUNT_ROLE_LOCAL] = role;
}

function accountRole(res: Response): "admin" | "user" | null {
  const role: unknown = res.locals[ACCOUNT_ROLE_LOCAL];
  return role === "admin" || role === "user" ? role : null;
}

export function getAuditContext(req: Request, res: Response, extra?: Partial<AuditContext>): AuditContext {
  return {
    actorUserId: req.session.userId ?? null,
    actorRole: accountRole(res) ?? req.session.role ?? null,
    requestId: headerValue(res.getHeader(requestIdHeader)) ?? headerValue(req.header(requestIdHeader)) ?? null,
    ...(extra ?? {}),
  };
}

function headerValue(value: unknown) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value)) return value.find((entry) => typeof entry === "string" && entry.trim())?.trim() ?? null;
  return null;
}
