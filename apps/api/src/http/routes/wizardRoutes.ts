import { Router } from "express";

import type { AuditService } from "../../domain/audit/auditService";
import type { WizardDocumentService } from "../../domain/wizard/wizardDocumentService";
import type { WizardService } from "../../domain/wizard/wizardService";
import { createWizardController } from "../controllers/wizardController";
import type { UserRepository } from "../../domain/users/userRepository";
import { createRequireAuth } from "../middleware/requireAuth";

export function createWizardRoutes(wizard: WizardService, audit: AuditService, users: UserRepository, documents: WizardDocumentService | null = null) {
  const router = Router();
  const controller = createWizardController(wizard, audit, documents);
  router.use(createRequireAuth(users));
  router.get("/active", controller.listActiveRuns);
  router.get("/templates", controller.getTemplates);
  router.put("/templates", controller.updateTemplates);
  router.post("/templates/reset", controller.resetTemplates);
  router.get("/runs", controller.listRuns);
  router.post("/runs", controller.enqueueRun);
  router.post("/import", controller.importRun);
  router.post("/runs/:runId/approve", controller.approveRun);
  router.post("/runs/:runId/retry", controller.retryRun);
  router.post("/runs/:runId/cancel", controller.cancelRun);
  router.post("/runs/:runId/dismiss", controller.dismissRun);
  router.get("/sessions/:sessionId/document", controller.getDocument);
  router.put("/sessions/:sessionId/document", controller.updateDocument);
  return router;
}
