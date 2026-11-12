import type { RequestHandler } from "express";

import { createCampaignRequestSchema, restoreCampaignVersionRequestSchema, switchPerspectiveRequestSchema, updateCampaignRequestSchema } from "@tracyhill-rp/contracts";

import { CampaignPromptChangedError, type CampaignService } from "../../domain/campaigns/campaignService";
import { describeIssues } from "../describeIssues";

/** The body's `code` when a save or a restore is refused because the stored prompt is no longer the one the editor
 *  loaded. The current campaign comes with it, so the editor can show the newer prompt beside the person's text. */
export const CAMPAIGN_PROMPT_CHANGED_CODE = "campaign_prompt_changed";

export function createCampaignController(campaigns: CampaignService) {
  const answerPromptChanged = (error: unknown, userId: string, res: Parameters<RequestHandler>[1]) => {
    if (!(error instanceof CampaignPromptChangedError)) return false;
    const campaign = campaigns.list(userId).campaigns.find((row) => row.id === error.campaignId) ?? null;
    res.status(409).json({ error: error.message, code: CAMPAIGN_PROMPT_CHANGED_CODE, campaign });
    return true;
  };

  const list: RequestHandler = (req, res, next) => {
    try {
      res.json(campaigns.list(req.session.userId!));
    } catch (error) {
      next(error);
    }
  };

  const create: RequestHandler = (req, res, next) => {
    try {
      const parsed = createCampaignRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        // The field and the reason follow the old prefix: clients show this text, and
        // the bare "invalid campaign request" named neither a 161-character name nor an over-long prompt.
        res.status(400).json({ error: `invalid campaign request: ${describeIssues(parsed.error)}` });
        return;
      }
      res.status(201).json(campaigns.create(req.session.userId!, parsed.data));
    } catch (error) {
      next(error);
    }
  };

  const update: RequestHandler = (req, res, next) => {
    try {
      const parsed = updateCampaignRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: `invalid campaign request: ${describeIssues(parsed.error)}` });
        return;
      }
      res.json(campaigns.update(req.session.userId!, String(req.params.campaignId), parsed.data));
    } catch (error) {
      try {
        if (answerPromptChanged(error, req.session.userId!, res)) return;
      } catch (inner) {
        next(inner);
        return;
      }
      next(error);
    }
  };

  const remove: RequestHandler = (req, res, next) => {
    try {
      res.json(campaigns.delete(req.session.userId!, String(req.params.campaignId)));
    } catch (error) {
      next(error);
    }
  };

  const listVersions: RequestHandler = (req, res, next) => {
    try {
      res.json(campaigns.listVersions(req.session.userId!, String(req.params.campaignId)));
    } catch (error) {
      next(error);
    }
  };

  const getPerspective: RequestHandler = (req, res, next) => {
    try {
      const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId.trim() : "";
      if (!sessionId) {
        res.status(400).json({ error: `invalid perspective request: ${describeIssues({ issues: [{ path: ["sessionId"], message: "Required" }] })}` });
        return;
      }
      res.json(campaigns.getPerspective(req.session.userId!, String(req.params.campaignId), sessionId));
    } catch (error) {
      next(error);
    }
  };

  const switchPerspective: RequestHandler = (req, res, next) => {
    try {
      const parsed = switchPerspectiveRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: `invalid perspective request: ${describeIssues(parsed.error)}` });
        return;
      }
      res.json(campaigns.switchPerspective(req.session.userId!, String(req.params.campaignId), parsed.data));
    } catch (error) {
      next(error);
    }
  };

  const restoreVersion: RequestHandler = (req, res, next) => {
    try {
      const version = Number.parseInt(String(req.params.version), 10);
      if (!Number.isInteger(version) || version < 0) {
        // A path parameter, not a body: no contract parse, so the one rule it breaks is named in describeIssues' form.
        // The bare "invalid campaign version" named neither.
        res.status(400).json({ error: `invalid campaign version: ${describeIssues({ issues: [{ path: ["version"], message: "Expected a whole number of 0 or more" }] })}` });
        return;
      }
      // Optional body: `archiveId` restores that exact history row; older clients post none.
      const body = restoreCampaignVersionRequestSchema.safeParse(req.body ?? {});
      if (!body.success) {
        res.status(400).json({ error: `invalid restore request: ${describeIssues(body.error)}` });
        return;
      }
      res.json(campaigns.restoreVersion(req.session.userId!, String(req.params.campaignId), version, body.data.archiveId, body.data.expectedSystemPromptHash));
    } catch (error) {
      try {
        if (answerPromptChanged(error, req.session.userId!, res)) return;
      } catch (inner) {
        next(inner);
        return;
      }
      next(error);
    }
  };

  return { list, create, update, remove, listVersions, restoreVersion, getPerspective, switchPerspective };
}
