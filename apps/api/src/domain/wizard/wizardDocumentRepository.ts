import { and, eq } from "drizzle-orm";

import { emptyWizardDocument, wizardDocumentSchema, type WizardDocument } from "@tracyhill-rp/contracts";
import { wizardDocuments, type DatabaseClient } from "@tracyhill-rp/db";

/** The campaign wizard's document of each wizard session (wizard_documents, one row per session). */
export class WizardDocumentRepository {
  constructor(private readonly db: DatabaseClient["db"]) {}

  /** The session's document; an empty one when it has none yet or its stored text no longer reads. */
  find(userId: string, sessionId: string): WizardDocument {
    const row = this.db.select().from(wizardDocuments)
      .where(and(eq(wizardDocuments.userId, userId), eq(wizardDocuments.sessionId, sessionId)))
      .get();
    if (!row) return emptyWizardDocument();
    try {
      const parsed = wizardDocumentSchema.safeParse(JSON.parse(row.documentJson));
      return parsed.success ? parsed.data : emptyWizardDocument();
    } catch {
      return emptyWizardDocument();
    }
  }

  /** Writes the session's document whole. */
  save(userId: string, sessionId: string, document: WizardDocument, now: string) {
    const documentJson = JSON.stringify(document);
    this.db.insert(wizardDocuments)
      .values({ sessionId, userId, documentJson, updatedAt: now })
      .onConflictDoUpdate({ target: wizardDocuments.sessionId, set: { documentJson, updatedAt: now } })
      .run();
  }

  /** Reads, changes and writes the session's document in one transaction, so two writers never lose each other's change. */
  update(userId: string, sessionId: string, change: (document: WizardDocument) => WizardDocument, now: string): WizardDocument {
    return this.db.transaction(() => {
      const next = change(this.find(userId, sessionId));
      this.save(userId, sessionId, next, now);
      return next;
    });
  }
}
