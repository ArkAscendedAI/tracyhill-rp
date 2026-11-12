import { z } from "zod";

// GET /api/models: the model catalog this server runs, for a
// client that ships its own compiled copy (Android merges a served entry over the compiled one
// with the same id, adds ids it does not know, ignores fields it does not read, and falls back to
// its compiled copy when the request fails). Each array is the matching model-catalog export
// (CHAT_MODELS, EMBEDDING_MODELS) serialized as is: every data field, unchanged names
// and values. Custom endpoints are not part of it; they come from GET /api/provider-keys.
//
// The field lists mirror model-catalog's ChatModel / EmbeddingModel (contracts
// cannot import the catalog). The response schemas pass unknown fields through, so a field the
// catalog gains still reaches clients; the API's route test parses every served entry with the
// strict form of these lists, so a catalog field this file does not name fails there first.

const effortLevelSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const rate = z.number().nonnegative().optional();

// A published price change (model-catalog ChatModelPriceChange): from the start of `from` (a UTC day,
// YYYY-MM-DD) the listed rates replace the entry's own, and the unlisted ones carry on. Added 2026-10-13.
const servedPriceChange = z.object({
  from: z.string(),
  inputCostPerMillionTokens: rate,
  outputCostPerMillionTokens: rate,
  cacheReadCostPerMillionTokens: rate,
  cacheWrite5mCostPerMillionTokens: rate,
  cacheWrite1hCostPerMillionTokens: rate,
  fastModeInputCostPerMillionTokens: rate,
  fastModeOutputCostPerMillionTokens: rate,
  longContextInputCostPerMillionTokens: rate,
  longContextOutputCostPerMillionTokens: rate,
  longContextCacheReadCostPerMillionTokens: rate,
});

export const servedChatModelFields = z.object({
  id: z.string(),
  label: z.string(),
  provider: z.string(),
  ctx: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive(),
  inputCostPerMillionTokens: rate,
  outputCostPerMillionTokens: rate,
  cacheReadCostPerMillionTokens: rate,
  cacheWrite5mCostPerMillionTokens: rate,
  cacheWrite1hCostPerMillionTokens: rate,
  supportsCacheTtl: z.boolean().optional(),
  supportsThinkingBudget: z.boolean().optional(),
  supportsAdaptiveThinking: z.boolean().optional(),
  supportsToggleThinking: z.boolean().optional(),
  thinkingAlwaysOn: z.boolean().optional(),
  thinkingDefaultOn: z.boolean().optional(),
  thinkingOffMaxEffort: effortLevelSchema.optional(),
  // The thinking type that turns thinking off on a thinkingDefaultOn model (Claude Sonnet 5.5:
  // "between_tools"; "disabled" when absent). Added 2026-10-01; a plain string so an older
  // client reading a newer value never fails the decode.
  thinkingOffType: z.string().optional(),
  apiDefaultEffort: effortLevelSchema.optional(),
  supportsEffort: z.boolean().optional(),
  effortOptions: z.array(effortLevelSchema).optional(),
  defaultEffort: effortLevelSchema.optional(),
  supportsTemperature: z.boolean().optional(),
  temperatureWhileThinking: z.boolean().optional(),
  maxThinkingBudget: z.number().int().positive().optional(),
  fastModeInputCostPerMillionTokens: rate,
  fastModeOutputCostPerMillionTokens: rate,
  fastServiceTier: z.string().optional(),
  longContextThresholdTokens: z.number().int().positive().optional(),
  longContextInputCostPerMillionTokens: rate,
  longContextOutputCostPerMillionTokens: rate,
  longContextCacheReadCostPerMillionTokens: rate,
  priceChanges: z.array(servedPriceChange).optional(),
});

export const servedEmbeddingModelFields = z.object({
  id: z.string(),
  label: z.string(),
  provider: z.string(),
  dimensions: z.number().int().positive(),
  inputCostPerMillionTokens: rate,
  documentPrefix: z.string().optional(),
  queryPrefix: z.string().optional(),
  recommendedThreshold: z.number().min(0).max(1).optional(),
  local: z.boolean().optional(),
});

// A model the catalog no longer offers, kept only so the turns it ran are still priced (model-catalog
// RetiredChatModelPricing, RETIRED_MODEL_PRICING): never offered in a picker, a default or a runtime.
export const servedRetiredChatModelPricingFields = z.object({
  id: z.string(),
  label: z.string(),
  provider: z.string(),
  // The day the catalog stopped offering it (YYYY-MM-DD).
  retiredOn: z.string(),
  inputCostPerMillionTokens: rate,
  outputCostPerMillionTokens: rate,
  cacheReadCostPerMillionTokens: rate,
  cacheWrite5mCostPerMillionTokens: rate,
  cacheWrite1hCostPerMillionTokens: rate,
  fastModeInputCostPerMillionTokens: rate,
  fastModeOutputCostPerMillionTokens: rate,
  longContextThresholdTokens: z.number().int().positive().optional(),
  longContextInputCostPerMillionTokens: rate,
  longContextOutputCostPerMillionTokens: rate,
  longContextCacheReadCostPerMillionTokens: rate,
  priceChanges: z.array(servedPriceChange).optional(),
});
export type ServedRetiredChatModelPricing = z.infer<typeof servedRetiredChatModelPricingFields>;

export const modelCatalogResponseSchema = z.object({
  chatModels: z.array(servedChatModelFields.passthrough()),
  embeddingModels: z.array(servedEmbeddingModelFields.passthrough()),
  // The retired models' rates, for pricing the stored turns they ran. Optional: a server older than the field sends
  // none, which a client reads as an empty list.
  retiredPricing: z.array(servedRetiredChatModelPricingFields.passthrough()).optional(),
});
export type ModelCatalogResponse = z.infer<typeof modelCatalogResponseSchema>;
