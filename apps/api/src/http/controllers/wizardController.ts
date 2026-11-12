import type { RequestHandler } from "express";

import { approveWizardRunRequestSchema, enqueueWizardRunRequestSchema, importWizardRunRequestSchema, updateWizardDocumentRequestSchema, updateWizardTemplatesRequestSchema } from "@tracyhill-rp/contracts";

import type { AuditService } from "../../domain/audit/auditService";
import type { WizardDocumentService } from "../../domain/wizard/wizardDocumentService";
import type { WizardService } from "../../domain/wizard/wizardService";
import { getAuditContext } from "../auditContext";
import { describeIssues } from "../describeIssues";

export function createWizardController(wizard: WizardService, audit: AuditService, documents: WizardDocumentService | null = null) {
  // A wizard session's campaign document: read it, or save the person's edit of its sections.
  const getDocument: RequestHandler = (req, res, next) => {
    try {
      if (!documents) {
        res.status(404).json({ error: "this server keeps no campaign document" });
        return;
      }
      res.json(documents.get(req.session.userId!, String(req.params.sessionId)));
    } catch (error) {
      next(error);
    }
  };

  const updateDocument: RequestHandler = (req, res, next) => {
    try {
      if (!documents) {
        res.status(404).json({ error: "this server keeps no campaign document" });
        return;
      }
      const parsed = updateWizardDocumentRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: `invalid campaign document request: ${describeIssues(parsed.error)}` });
        return;
      }
      const sessionId = String(req.params.sessionId);
      const response = documents.updateSections(req.session.userId!, sessionId, parsed.data);
      audit.record({
        ...getAuditContext(req, res, { targetType: "wizard-document", targetId: sessionId }),
        action: "wizard.document.updated",
        metadata: { sections: Object.keys(parsed.data.sections) },
      });
      res.json(response);
    } catch (error) {
      next(error);
    }
  };

  const listActiveRuns: RequestHandler = (req, res, next) => {
    try {
      res.json(wizard.listActiveRuns(req.session.userId!));
    } catch (error) {
      next(error);
    }
  };

  const getTemplates: RequestHandler = (req, res, next) => {
    try {
      res.json(wizard.getTemplates(req.session.userId!));
    } catch (error) {
      next(error);
    }
  };

  const updateTemplates: RequestHandler = (req, res, next) => {
    try {
      const parsed = updateWizardTemplatesRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        // Every refusal in this controller names the field and the reason after the old prefix: a 161-character
        // review campaign name used to read only "invalid wizard approve request".
        res.status(400).json({ error: `invalid wizard template request: ${describeIssues(parsed.error)}` });
        return;
      }
      const response = wizard.updateTemplates(req.session.userId!, parsed.data);
      audit.record({
        ...getAuditContext(req, res, { targetType: "wizard-templates", targetId: req.session.userId! }),
        action: "wizard.templates.updated",
      });
      res.json(response);
    } catch (error) {
      next(error);
    }
  };

  const resetTemplates: RequestHandler = (req, res, next) => {
    try {
      const response = wizard.resetTemplates(req.session.userId!);
      audit.record({
        ...getAuditContext(req, res, { targetType: "wizard-templates", targetId: req.session.userId! }),
        action: "wizard.templates.reset",
      });
      res.json(response);
    } catch (error) {
      next(error);
    }
  };

  const listRuns: RequestHandler = (req, res, next) => {
    try {
      res.json(wizard.listRuns(req.session.userId!));
    } catch (error) {
      next(error);
    }
  };

  const enqueueRun: RequestHandler = (req, res, next) => {
    try {
      const parsed = enqueueWizardRunRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: `invalid wizard run request: ${describeIssues(parsed.error)}` });
        return;
      }
      const response = wizard.enqueueRun(req.session.userId!, parsed.data);
      audit.record({
        ...getAuditContext(req, res, { runId: response.runs[0]?.id ?? null, targetType: "wizard-run", targetId: response.runs[0]?.id ?? null }),
        action: "wizard.run.enqueued",
        metadata: {
          runId: response.runs[0]?.id ?? null,
          campaignName: parsed.data.campaignName,
          // The model that was actually resolved (request may omit it → default).
          modelId: response.runs[0]?.modelId ?? parsed.data.modelId ?? null,
          wizardSessionId: parsed.data.wizardSessionId ?? null,
        },
      });
      res.status(201).json(response);
    } catch (error) {
      next(error);
    }
  };

  const approveRun: RequestHandler = (req, res, next) => {
    try {
      const parsed = approveWizardRunRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: `invalid wizard approve request: ${describeIssues(parsed.error)}` });
        return;
      }
      const runId = String(req.params.runId);
      const response = wizard.approveRun(req.session.userId!, runId, parsed.data);
      audit.record({
        ...getAuditContext(req, res, { runId, targetType: "wizard-run", targetId: runId }),
        action: "wizard.run.approved",
        metadata: {
          runId,
          campaignName: parsed.data.campaignName ?? null,
          approvedCampaignId: response.runs[0]?.review.approvedCampaignId ?? null,
          approvedSessionId: response.runs[0]?.review.approvedSessionId ?? null,
        },
      });
      res.json(response);
    } catch (error) {
      next(error);
    }
  };

  const retryRun: RequestHandler = (req, res, next) => {
    try {
      const runId = String(req.params.runId);
      const response = wizard.retryRun(req.session.userId!, runId);
      audit.record({
        ...getAuditContext(req, res, { runId: response.runs[0]?.id ?? runId, targetType: "wizard-run", targetId: response.runs[0]?.id ?? runId }),
        action: "wizard.run.retried",
        metadata: {
          fromRunId: runId,
          newRunId: response.runs[0]?.id ?? null,
        },
      });
      res.status(201).json(response);
    } catch (error) {
      next(error);
    }
  };

  const cancelRun: RequestHandler = (req, res, next) => {
    try {
      const runId = String(req.params.runId);
      const response = wizard.cancelRun(req.session.userId!, runId);
      audit.record({
        ...getAuditContext(req, res, { runId, targetType: "wizard-run", targetId: runId }),
        action: "wizard.run.canceled",
        metadata: { runId },
      });
      res.json(response);
    } catch (error) {
      next(error);
    }
  };

  const dismissRun: RequestHandler = (req, res, next) => {
    try {
      const runId = String(req.params.runId);
      const response = wizard.dismissRun(req.session.userId!, runId);
      audit.record({
        ...getAuditContext(req, res, { runId, targetType: "wizard-run", targetId: runId }),
        action: "wizard.run.dismissed",
        metadata: { runId },
      });
      res.json(response);
    } catch (error) {
      next(error);
    }
  };

  // A SillyTavern lorebook becomes a new campaign through the wizard.
  const importRun: RequestHandler = (req, res, next) => {
    try {
      const parsed = importWizardRunRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: `invalid lorebook import request: ${describeIssues(parsed.error)}` });
        return;
      }
      const response = wizard.importRun(req.session.userId!, { ...parsed.data, lorebook: parsed.data.lorebook ?? null });
      const run = response.runs.find((entry) => entry.id === response.runId);
      audit.record({
        ...getAuditContext(req, res, { targetType: "wizard-run", targetId: response.runId }),
        action: "wizard.run.imported",
        metadata: {
          format: parsed.data.format,
          entries: run?.review.importSummary?.entries ?? null,
          imported: run?.review.importSummary?.imported ?? null,
          modelId: run?.modelId ?? null,
        },
      });
      res.status(201).json(response);
    } catch (error) {
      next(error);
    }
  };

  return { listActiveRuns, getTemplates, updateTemplates, resetTemplates, listRuns, enqueueRun, importRun, approveRun, retryRun, cancelRun, dismissRun, getDocument, updateDocument };
}
