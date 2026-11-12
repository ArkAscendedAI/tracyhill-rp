import { CONTEXT_DEFAULT_MODEL_DIALS, contextSettingsSchema } from "@tracyhill-rp/contracts";
import { CHAT_MODELS, DEFAULT_CHAT_MODEL_ID, getChatModel, getConfiguredDefaultModelId, getEmbeddingModel } from "@tracyhill-rp/model-catalog";

// The models a new session starts with (2026-10-02): the account's own model for new sessions when an administrator set
// one and the account can use it (Admin: Users, 2026-10-15), else Claude Opus 4.6 when the account can use it,
// otherwise a model it can use. The choice is written into the session. `usable` holds the provider ids the account can
// reach right now: its own key or sign-in, a server-wide one, or the environment's (ProviderKeyService.listKeys,
// `configured`). DEFAULT_MODEL_ID, when set, wins for an account that can use its model. An account that cannot starts as
// if it were unset, and every background dial is written into its session, because the engine puts DEFAULT_MODEL_ID on
// any dial a session leaves unset. With nothing usable yet there is nothing better to choose, so DEFAULT_MODEL_ID stands.

/** The background dials ship with Claude subscription models; these are the same models through an Anthropic API key. */
export const CLAUDE_DIRECT_EQUIVALENT: Readonly<Record<string, string>> = {
  "claude-opus-4-6-bridge": "claude-opus-4-6",
  "claude-sonnet-4-6-bridge": "claude-sonnet-4-6",
  "claude-haiku-4-5-bridge": "claude-haiku-4-5-20251001",
};

const PREFERRED_CHAT_MODELS = ["claude-opus-4-6", "claude-opus-4-6-bridge"];

/** The order a fallback provider is taken in; each gives its first catalog model. */
export const FALLBACK_PROVIDER_ORDER = [
  "anthropic", "claude-code", "openai", "codex-bridge", "google", "xai", "deepseek", "moonshot", "zai", "xiaomi", "fireworks", "gmicloud",
] as const;

const FALLBACK_EMBEDDING_MODEL = "openai:text-embedding-3-large";
const LOCAL_EMBEDDING_MODEL = "local:nomic-embed-text-v1.5";

export type UsableProviders = ReadonlySet<string>;

function usableCatalogModel(modelId: string, usable: UsableProviders): boolean {
  const model = getChatModel(modelId);
  return Boolean(model && usable.has(model.provider));
}

/** A catalog model the account can use: Claude Opus 4.6 first, then the first model of the first usable provider. */
function fallbackCatalogModel(usable: UsableProviders): string | null {
  for (const id of PREFERRED_CHAT_MODELS) if (usableCatalogModel(id, usable)) return id;
  for (const provider of FALLBACK_PROVIDER_ORDER) {
    if (!usable.has(provider)) continue;
    const model = CHAT_MODELS.find((candidate) => candidate.provider === provider);
    if (model) return model.id;
  }
  return null;
}

/** The campaign wizard's Claude Opus 5.5, through a Claude sign-in and through an Anthropic key. */
export const WIZARD_PREFERRED_MODELS = ["claude-opus-5-5-bridge", "claude-opus-5-5"] as const;

/**
 * The model the campaign wizard starts on: Claude Opus 5.5 whenever the account can reach it. The account's own model
 * stands when it is one of the two; otherwise the account's Claude sign-in comes first, then its Anthropic key. Null
 * when the account can reach neither: the wizard then starts on the account's usual starting model.
 */
export function wizardChatModelFor(usable: UsableProviders, accountModelId: string | null = null): string | null {
  if (accountModelId && (WIZARD_PREFERRED_MODELS as readonly string[]).includes(accountModelId) && usableCatalogModel(accountModelId, usable)) return accountModelId;
  return WIZARD_PREFERRED_MODELS.find((id) => usableCatalogModel(id, usable)) ?? null;
}

/** DEFAULT_MODEL_ID when the account can use its model, else null. */
function usableConfiguredDefault(usable: UsableProviders): string | null {
  const configured = getConfiguredDefaultModelId();
  return configured && usableCatalogModel(configured, usable) ? configured : null;
}

/** The chat model a new session starts on when nobody chose one: the account's own model first, when it can use it. */
export function defaultChatModelFor(usable: UsableProviders, customModelIds: readonly string[] = [], accountModelId: string | null = null): string {
  const account = accountModelId && usableCatalogModel(accountModelId, usable) ? accountModelId : null;
  return account
    ?? usableConfiguredDefault(usable)
    ?? fallbackCatalogModel(usable)
    ?? customModelIds[0]
    ?? getConfiguredDefaultModelId()
    ?? getChatModel(DEFAULT_CHAT_MODEL_ID)?.id
    ?? DEFAULT_CHAT_MODEL_ID;
}

/**
 * The context overrides a session that inherits nothing starts with, for the dials whose shipped default this account
 * cannot run: the background models (Claude through the subscription; the direct model with an Anthropic key, else the
 * session's own model when the account can use it, else a model it can use) and the embedding model (Google; else
 * OpenAI; else the local server when LOCAL_EMBEDDING_URL is set). A dial the account can run keeps its default and is
 * not written. With DEFAULT_MODEL_ID set and usable, the chat dials follow it at read time and only the embedding model
 * is checked; set but not usable, every chat dial is written, since the read-time default would put it there.
 */
export function startingModelOverrides(
  usable: UsableProviders,
  composerModelId: string,
  options: { localEmbeddings?: boolean } = {},
): Record<string, string> {
  const shipped = contextSettingsSchema.parse({}) as Record<string, unknown>;
  const overrides: Record<string, string> = {};
  const configured = getConfiguredDefaultModelId();
  if (!usableConfiguredDefault(usable)) {
    const fallback = usableCatalogModel(composerModelId, usable) ? composerModelId : fallbackCatalogModel(usable);
    for (const dial of CONTEXT_DEFAULT_MODEL_DIALS) {
      const shippedModel = String(shipped[dial] ?? "");
      if (shippedModel && usableCatalogModel(shippedModel, usable)) {
        if (configured) overrides[dial] = shippedModel;
        continue;
      }
      const direct = CLAUDE_DIRECT_EQUIVALENT[shippedModel];
      if (direct && usableCatalogModel(direct, usable)) overrides[dial] = direct;
      else if (fallback) overrides[dial] = fallback;
    }
  }
  const shippedEmbedding = String(shipped.embeddingModel ?? "");
  const embedding = getEmbeddingModel(shippedEmbedding);
  if (!(embedding && usable.has(embedding.provider))) {
    if (usable.has("openai")) overrides.embeddingModel = FALLBACK_EMBEDDING_MODEL;
    else if (options.localEmbeddings) overrides.embeddingModel = LOCAL_EMBEDDING_MODEL;
  }
  return overrides;
}

/** What a session that inherits nothing starts with: its model and the overrides to write. `purpose: "wizard"` is
 *  the campaign wizard's session, which starts on wizardChatModelFor's model when no model is requested and the
 *  account can reach it. */
export type StartingModels = (userId: string, requestedModelId?: string, purpose?: "wizard") => { modelId: string; overrides: Record<string, string> };
