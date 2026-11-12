import {
  createChatRuntimeWithCustomEndpoints,
  createClaudeSubscriptionRuntime,
  createRegistryChatRuntime,
  isSubscriptionSignInError,
  type ChatRuntime,
} from "@tracyhill-rp/provider-runtime";
import type { ProviderId, SubscriptionProvider } from "@tracyhill-rp/contracts";

import type { ProviderRuntimeDefaults } from "./providerKeyService";
import { createCodexBridgeChatRuntime } from "./codexBridgeRuntime";
import { CustomEndpointRepository } from "./customEndpointRepository";
import { ProviderKeyRepository } from "./providerKeyRepository";
import type { ProviderConnectionRepository } from "../subscriptions/providerConnectionRepository";
import { SERVER_SUBSCRIPTION_HOME } from "../subscriptions/serverConnectionRepository";

export function resolveProviderRuntimeKeys(keys: ProviderKeyRepository, userId: string, defaults: ProviderRuntimeDefaults) {
  const stored = new Map(keys.listByUser(userId).map((row) => [row.provider as ProviderId, row.apiKey.trim()]));
  return {
    anthropicApiKey: stored.get("anthropic") || defaults.anthropicApiKey.trim(),
    deepseekApiKey: stored.get("deepseek") || defaults.deepseekApiKey.trim(),
    fireworksApiKey: stored.get("fireworks") || defaults.fireworksApiKey.trim(),
    gmicloudApiKey: stored.get("gmicloud") || defaults.gmicloudApiKey.trim(),
    googleApiKey: stored.get("google") || defaults.googleApiKey.trim(),
    moonshotApiKey: stored.get("moonshot") || defaults.moonshotApiKey.trim(),
    openaiApiKey: stored.get("openai") || defaults.openaiApiKey.trim(),
    xaiApiKey: stored.get("xai") || defaults.xaiApiKey.trim(),
    xiaomiApiKey: stored.get("xiaomi") || defaults.xiaomiApiKey.trim(),
    zaiApiKey: stored.get("zai") || defaults.zaiApiKey.trim(),
    // Local embeddings are env-level only (no per-user local endpoints) — pass through.
    localEmbeddingUrl: defaults.localEmbeddingUrl,
    localEmbeddingKey: defaults.localEmbeddingKey,
  };
}

/** The runner connection when the deployment has one; null hides both subscription paths. */
export function resolveRunner(defaults: ProviderRuntimeDefaults) {
  const runnerUrl = defaults.runnerUrl?.trim() ?? "";
  const runnerSecret = defaults.runnerSecret?.trim() ?? "";
  return runnerUrl && runnerSecret ? { runnerUrl, runnerSecret } : null;
}

/** Whose runner home serves an account's subscription turns: its own, a linked account's, or the server-wide one. */
type SubscriptionHome = { id: string; linkedFrom?: string; serverWide?: boolean };

const SUBSCRIPTION_LABEL: Record<SubscriptionProvider, string> = {
  claude: "Claude",
  chatgpt: "ChatGPT",
};

/**
 * The home a subscription provider's turns run in, or the sentence a turn fails with. A link an operator set wins over
 * the account's own sign-in and never falls back to the server-wide one; otherwise the account's own sign-in wins and
 * the shared one serves accounts without one.
 */
export function resolveSubscriptionHome(connections: ProviderConnectionRepository, userId: string, provider: SubscriptionProvider): SubscriptionHome | { unavailable: string } | null {
  const link = connections.linkFor(userId, provider);
  if (link) {
    if (connections.isConnected(link.sourceUserId, provider)) return { id: link.sourceUserId, linkedFrom: link.sourceUsername };
    return { unavailable: `This account uses ${link.sourceUsername}'s ${SUBSCRIPTION_LABEL[provider]} sign-in, which is not connected. ${link.sourceUsername} needs to sign in again under Providers.` };
  }
  if (connections.isConnected(userId, provider)) return { id: userId };
  if (connections.isServerConnected(provider)) return { id: SERVER_SUBSCRIPTION_HOME, serverWide: true };
  return null;
}

/** What a turn says when the runner reports the sign-in it ran under is missing or has expired, naming who must act. */
export function signInLostMessage(provider: SubscriptionProvider, home: SubscriptionHome): string {
  const label = SUBSCRIPTION_LABEL[provider];
  if (home.linkedFrom) return `The ${label} sign-in this account uses, ${home.linkedFrom}'s, has expired or was signed out. ${home.linkedFrom} needs to sign in again under Providers.`;
  if (home.serverWide) return `The server's shared ${label} sign-in has expired or was signed out. An administrator needs to sign it in again in Admin: Server settings.`;
  return `Your ${label} sign-in has expired or was signed out. Sign in again under Providers.`;
}

function failingRuntime(message: string): ChatRuntime {
  return { async streamChat() { throw new Error(message); } };
}

function withSignInMessage(runtime: ChatRuntime, message: string): ChatRuntime {
  return {
    async streamChat(input, callbacks) {
      try { await runtime.streamChat(input, callbacks); }
      catch (error) { throw isSubscriptionSignInError(error) ? new Error(message) : error; }
    },
  };
}

/**
 * The per-user chat runtime. The two subscription paths exist only while the
 * sign-in that serves the account is recorded as connected: its own, a linked
 * account's, or the server-wide one an administrator chose to share (the runner
 * then uses that home); otherwise the registry answers with the "not connected"
 * message, never a silent fallback to another model.
 */
export function createChatRuntimeForUser(
  keys: ProviderKeyRepository,
  endpoints: CustomEndpointRepository,
  connections: ProviderConnectionRepository,
  userId: string,
  defaults: ProviderRuntimeDefaults,
) {
  const runner = resolveRunner(defaults);
  const claudeHome = runner ? resolveSubscriptionHome(connections, userId, "claude") : null;
  const chatgptHome = runner ? resolveSubscriptionHome(connections, userId, "chatgpt") : null;
  const claudeCodeRuntime = !runner || !claudeHome ? null
    : "unavailable" in claudeHome ? failingRuntime(claudeHome.unavailable)
    : withSignInMessage(createClaudeSubscriptionRuntime({ ...runner, userId: claudeHome.id }), signInLostMessage("claude", claudeHome));
  const codexBridgeRuntime = !runner || !chatgptHome ? null
    : "unavailable" in chatgptHome ? failingRuntime(chatgptHome.unavailable)
    : createCodexBridgeChatRuntime({ url: runner.runnerUrl, secret: runner.runnerSecret, userId: chatgptHome.id });
  return createChatRuntimeWithCustomEndpoints(
    createRegistryChatRuntime({
      ...resolveProviderRuntimeKeys(keys, userId, defaults),
      claudeCodeRuntime,
      codexBridgeRuntime,
    }),
    endpoints.listByUser(userId),
  );
}
