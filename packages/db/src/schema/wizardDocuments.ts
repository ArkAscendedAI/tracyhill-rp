import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { sessions } from "./sessions";
import { users } from "./users";

// The campaign wizard's document (migration 0105): the campaign as a wizard session's interview has agreed it so far,
// one row per wizard session (`wizardDocumentSchema` in the contracts holds its shape). It goes with its session.
export const wizardDocuments = sqliteTable("wizard_documents", {
  sessionId: text("session_id").primaryKey().references(() => sessions.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  documentJson: text("document_json").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => ({
  userIdx: index("wizard_documents_user_idx").on(table.userId),
}));
