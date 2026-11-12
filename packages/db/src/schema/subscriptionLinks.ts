import { primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { users } from "./users";

// An account whose subscription sign-in is another account's (migration 0103): the runner serves this account's turns
// for the provider from the source account's credential home. A link wins over the account's own sign-in for that
// provider. State only, never a token.
export const subscriptionLinks = sqliteTable("subscription_links", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  sourceUserId: text("source_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: text("created_at").notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.provider] }),
}));
