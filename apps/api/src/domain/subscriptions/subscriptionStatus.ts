import { emptySubscriptionStatus, SUBSCRIPTION_PROVIDERS, type SubscriptionProvider, type SubscriptionsResponse, type SubscriptionStatus } from "@tracyhill-rp/contracts";

import type { LinkedSignIn, ProviderConnectionRow } from "./providerConnectionRepository";

function isProvider(value: string): value is SubscriptionProvider {
  return (SUBSCRIPTION_PROVIDERS as readonly string[]).includes(value);
}

export function rowToStatus(row: ProviderConnectionRow | undefined, provider: SubscriptionProvider, available: boolean): SubscriptionStatus {
  if (!row) return emptySubscriptionStatus(provider, available);
  const status = row.status === "connected" || row.status === "expired" ? row.status : "disconnected";
  return {
    provider,
    status,
    accountEmail: row.accountEmail ?? null,
    accountOrg: row.accountOrg ?? null,
    plan: row.plan ?? null,
    connectedAt: row.connectedAt ?? null,
    verifiedAt: row.verifiedAt ?? null,
    lastError: row.lastError ?? null,
    available,
    verifying: false,
  };
}

/** A linked provider: the source account's connection, named, in place of the account's own. */
export function linkedStatus(linked: LinkedSignIn, provider: SubscriptionProvider, available: boolean): SubscriptionStatus {
  return { ...rowToStatus(linked.sourceRow, provider, available), linkedFrom: linked.sourceUsername };
}

/** Pure: the per-user block the provider-key list and the subscriptions routes both return. */
export function buildSubscriptionsResponse(
  rows: ProviderConnectionRow[],
  available: boolean,
  linked: Partial<Record<SubscriptionProvider, LinkedSignIn>> = {},
): SubscriptionsResponse {
  const byProvider = new Map(rows.filter((row) => isProvider(row.provider)).map((row) => [row.provider as SubscriptionProvider, row]));
  const statusOf = (provider: SubscriptionProvider) => {
    const link = linked[provider];
    return link ? linkedStatus(link, provider, available) : rowToStatus(byProvider.get(provider), provider, available);
  };
  return {
    claude: statusOf("claude"),
    chatgpt: statusOf("chatgpt"),
  };
}
