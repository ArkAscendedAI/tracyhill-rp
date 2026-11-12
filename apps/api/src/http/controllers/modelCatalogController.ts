import type { RequestHandler } from "express";

import type { ModelCatalogResponse } from "@tracyhill-rp/contracts";
import {
  CHAT_MODELS,
  EMBEDDING_MODELS,
  RETIRED_MODEL_PRICING,
} from "@tracyhill-rp/model-catalog";

/**
 * GET /api/models: the catalog's arrays as they are, for a client that ships a compiled copy (Android merges this over
 * it). The catalog is fixed for the life of the process, so the body is built once; a signed-in client may reuse it
 * for 5 minutes. The retired models' rates come too, so a client can price the stored turns those models ran.
 */
export function createModelCatalogController() {
  const body: ModelCatalogResponse = {
    chatModels: CHAT_MODELS,
    embeddingModels: EMBEDDING_MODELS,
    retiredPricing: [...RETIRED_MODEL_PRICING],
  };
  const get: RequestHandler = async (req, res, next) => {
    try {
      res.setHeader("cache-control", "private, max-age=300");
      res.json(body);
    } catch (error) {
      next(error);
    }
  };
  return { get };
}
