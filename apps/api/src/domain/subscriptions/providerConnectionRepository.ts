import { and, eq } from "drizzle-orm";

import { providerConnections, serverSubscriptionConnections, subscriptionLinks, users, type DatabaseClient } from "@tracyhill-rp/db";
import { SUBSCRIPTION_PROVIDERS, type SubscriptionConnectionStatus, type SubscriptionProvider } from "@tracyhill-rp/contracts";

export type ProviderConnectionRow = typeof providerConnections.$inferSelect;

/** The account whose sign-in serves another account for one provider. */
export type SubscriptionLink = { sourceUserId: string; sourceUsername: string };

/** A linked provider as the status responses show it: the source account's name and its connection. */
export type LinkedSignIn = { sourceUsername: string; sourceRow: ProviderConnectionRow | undefined };

export type ProviderConnectionPatch = {
  status: SubscriptionConnectionStatus;
  accountEmail?: string | null;
  accountOrg?: string | null;
  plan?: string | null;
  connectedAt?: string | null;
  verifiedAt?: string | null;
  lastError?: string | null;
};

// State + identity only, never a token.
export class ProviderConnectionRepository {
  constructor(private readonly db: DatabaseClient["db"]) {}

  listByUser(userId: string): ProviderConnectionRow[] {
    return this.db.select().from(providerConnections).where(eq(providerConnections.userId, userId)).all();
  }

  find(userId: string, provider: SubscriptionProvider): ProviderConnectionRow | undefined {
    return this.db.select().from(providerConnections)
      .where(and(eq(providerConnections.userId, userId), eq(providerConnections.provider, provider)))
      .get();
  }

  isConnected(userId: string, provider: SubscriptionProvider): boolean {
    return this.find(userId, provider)?.status === "connected";
  }

  /** The server-wide sign-in for this provider is connected: accounts without their own run on it. */
  isServerConnected(provider: SubscriptionProvider): boolean {
    return this.db.select().from(serverSubscriptionConnections).where(eq(serverSubscriptionConnections.provider, provider)).get()?.status === "connected";
  }

  upsert(userId: string, provider: SubscriptionProvider, patch: ProviderConnectionPatch, now = new Date().toISOString()): ProviderConnectionRow {
    const existing = this.find(userId, provider);
    const next = {
      userId,
      provider,
      status: patch.status,
      accountEmail: patch.accountEmail === undefined ? existing?.accountEmail ?? null : patch.accountEmail,
      accountOrg: patch.accountOrg === undefined ? existing?.accountOrg ?? null : patch.accountOrg,
      plan: patch.plan === undefined ? existing?.plan ?? null : patch.plan,
      connectedAt: patch.connectedAt === undefined ? existing?.connectedAt ?? null : patch.connectedAt,
      verifiedAt: patch.verifiedAt === undefined ? existing?.verifiedAt ?? null : patch.verifiedAt,
      lastError: patch.lastError === undefined ? existing?.lastError ?? null : patch.lastError,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.db.insert(providerConnections).values(next).onConflictDoUpdate({
      target: [providerConnections.userId, providerConnections.provider],
      set: {
        status: next.status,
        accountEmail: next.accountEmail,
        accountOrg: next.accountOrg,
        plan: next.plan,
        connectedAt: next.connectedAt,
        verifiedAt: next.verifiedAt,
        lastError: next.lastError,
        updatedAt: next.updatedAt,
      },
    }).run();
    return this.find(userId, provider)!;
  }

  delete(userId: string, provider: SubscriptionProvider) {
    this.db.delete(providerConnections)
      .where(and(eq(providerConnections.userId, userId), eq(providerConnections.provider, provider)))
      .run();
  }

  /** The account whose sign-in serves this one for the provider, when an operator linked them. */
  linkFor(userId: string, provider: SubscriptionProvider): SubscriptionLink | undefined {
    return this.db.select({ sourceUserId: subscriptionLinks.sourceUserId, sourceUsername: users.username })
      .from(subscriptionLinks)
      .innerJoin(users, eq(users.id, subscriptionLinks.sourceUserId))
      .where(and(eq(subscriptionLinks.userId, userId), eq(subscriptionLinks.provider, provider)))
      .get();
  }

  /** Every linked provider of the account, with the source account's connection, for the status responses. */
  linkedSignIns(userId: string): Partial<Record<SubscriptionProvider, LinkedSignIn>> {
    const linked: Partial<Record<SubscriptionProvider, LinkedSignIn>> = {};
    for (const provider of SUBSCRIPTION_PROVIDERS) {
      const link = this.linkFor(userId, provider);
      if (link) linked[provider] = { sourceUsername: link.sourceUsername, sourceRow: this.find(link.sourceUserId, provider) };
    }
    return linked;
  }

  setLink(userId: string, provider: SubscriptionProvider, sourceUserId: string, now = new Date().toISOString()) {
    this.db.insert(subscriptionLinks).values({ userId, provider, sourceUserId, createdAt: now }).onConflictDoUpdate({
      target: [subscriptionLinks.userId, subscriptionLinks.provider],
      set: { sourceUserId, createdAt: now },
    }).run();
  }

  removeLink(userId: string, provider: SubscriptionProvider) {
    this.db.delete(subscriptionLinks)
      .where(and(eq(subscriptionLinks.userId, userId), eq(subscriptionLinks.provider, provider)))
      .run();
  }
}
