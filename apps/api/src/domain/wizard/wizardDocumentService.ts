import {
  WIZARD_DOCUMENT_SECTION_MAX_CHARS,
  WIZARD_LOOKUP_QUERY_MAX_CHARS,
  WIZARD_LOOKUPS_KEPT,
  WIZARD_LOOKUPS_PER_REPLY,
  wizardDocumentMissing,
  type ParsedWizardReply,
  type UpdateWizardDocumentRequest,
  type WizardDocument,
  type WizardDocumentResponse,
  type WizardDocumentSectionKey,
} from "@tracyhill-rp/contracts";

import { createId } from "../../lib/ids";
import { HttpError } from "../../lib/httpError";
import { recordSystemEvent } from "../system/systemEvents";
import type { SessionRepository } from "../workspace/sessionRepository";
import type { WizardDocumentRepository } from "./wizardDocumentRepository";
import type { WizardLookupClient } from "./wizardLookups";
import type { WizardDocumentView } from "./wizardSession";

/** What a lookup shows when the process that ran it stopped before it finished. */
export const WIZARD_LOOKUP_INTERRUPTED = "The lookup was interrupted before it finished; the wizard can ask for it again.";

/**
 * The campaign document of a wizard session: what its routes read and write, what the interview's prompt shows, and
 * the changes a kept interview reply makes (its sections and the lookups it asks for, which run here after the reply).
 */
export class WizardDocumentService {
  /** The lookups this process has queued and not finished. One API process serves the app, so a lookup with no result
   *  that is not here was left by an earlier process (a restart mid-search) and will never finish. */
  private readonly running = new Set<string>();

  constructor(
    private readonly sessions: SessionRepository,
    private readonly documents: WizardDocumentRepository,
    private readonly lookups: WizardLookupClient | null = null,
  ) {}

  private requireWizardSession(userId: string, sessionId: string) {
    const session = this.sessions.findActiveById(userId, sessionId);
    if (!session || session.sessionType !== "wizard") throw new HttpError(404, "wizard session not found");
    return session;
  }

  private response(sessionId: string, document: WizardDocument): WizardDocumentResponse {
    const missing = wizardDocumentMissing(document);
    return { sessionId, document, ready: missing.length === 0, missing, lookupsAvailable: this.lookups?.available() ?? false };
  }

  /** The document with every lookup an earlier process left unfinished ended as interrupted. */
  private settleInterrupted(document: WizardDocument, now: string): { document: WizardDocument; ended: number } {
    let ended = 0;
    const lookups = document.lookups.map((lookup) => {
      if (lookup.ranAt || this.running.has(lookup.id)) return lookup;
      ended += 1;
      return { ...lookup, ranAt: now, results: [], error: WIZARD_LOOKUP_INTERRUPTED };
    });
    return { document: ended > 0 ? { ...document, lookups } : document, ended };
  }

  /** The stored document, written back with its interrupted lookups ended when it had any. */
  private current(userId: string, sessionId: string): WizardDocument {
    const stored = this.documents.find(userId, sessionId);
    if (stored.lookups.every((lookup) => lookup.ranAt || this.running.has(lookup.id))) return stored;
    const now = new Date().toISOString();
    let ended = 0;
    const next = this.documents.update(userId, sessionId, (document) => {
      const settled = this.settleInterrupted(document, now);
      ended = settled.ended;
      return settled.document;
    }, now);
    if (ended > 0) recordSystemEvent({ userId, sessionId, source: "wizard", severity: "warn", message: `${ended} campaign wizard lookup${ended === 1 ? " was" : "s were"} interrupted by a server restart and ended without results` });
    return next;
  }

  /** The session's document, with what Generate Campaign still needs. */
  get(userId: string, sessionId: string): WizardDocumentResponse {
    this.requireWizardSession(userId, sessionId);
    return this.response(sessionId, this.current(userId, sessionId));
  }

  /** The person's edit: each section given gets its new text, marked as theirs. */
  updateSections(userId: string, sessionId: string, request: UpdateWizardDocumentRequest): WizardDocumentResponse {
    this.requireWizardSession(userId, sessionId);
    const now = new Date().toISOString();
    const next = this.documents.update(userId, sessionId, (document) => {
      const sections = { ...document.sections };
      for (const [key, content] of Object.entries(request.sections) as Array<[WizardDocumentSectionKey, string | undefined]>) {
        if (content === undefined) continue;
        sections[key] = { content: content.trim(), editedBy: "user", updatedAt: now };
      }
      return { ...document, sections };
    }, now);
    return this.response(sessionId, next);
  }

  /** What the interview's prompt shows this turn. */
  promptView(userId: string, sessionId: string): WizardDocumentView {
    return { document: this.current(userId, sessionId), lookupsAvailable: this.lookups?.available() ?? false };
  }

  /**
   * A kept interview reply's changes: the sections it rewrote (now the interview's), the lookups its prompt showed
   * marked as seen (`shownLookupIds`), and the lookups it asked for queued (at most WIZARD_LOOKUPS_PER_REPLY, the
   * document keeping the last WIZARD_LOOKUPS_KEPT) and run after it, one at a time.
   */
  applyReply(userId: string, sessionId: string, reply: ParsedWizardReply, shownLookupIds: readonly string[]): void {
    const now = new Date().toISOString();
    const canLookUp = this.lookups?.available() ?? false;
    const queued: string[] = [];
    if (reply.sections.length === 0 && shownLookupIds.length === 0 && !(canLookUp && reply.lookups.length > 0)) return;
    this.documents.update(userId, sessionId, (stored) => {
      const document = this.settleInterrupted(stored, now).document;
      const sections = { ...document.sections };
      for (const { key, content } of reply.sections) {
        sections[key] = { content: content.slice(0, WIZARD_DOCUMENT_SECTION_MAX_CHARS).trim(), editedBy: "wizard", updatedAt: now };
      }
      let lookups = document.lookups.map((lookup) => (shownLookupIds.includes(lookup.id) ? { ...lookup, seen: true } : lookup));
      if (canLookUp) {
        // A query whose lookup ended in an error (an interrupted one included) can be asked again.
        const known = new Set(lookups.filter((lookup) => !lookup.error).map((lookup) => lookup.query.toLowerCase()));
        for (const query of reply.lookups) {
          if (queued.length >= WIZARD_LOOKUPS_PER_REPLY) break;
          const text = query.slice(0, WIZARD_LOOKUP_QUERY_MAX_CHARS).trim();
          if (!text || known.has(text.toLowerCase())) continue;
          known.add(text.toLowerCase());
          const id = createId();
          lookups.push({ id, query: text, askedAt: now, ranAt: null, results: [], error: null, seen: false });
          queued.push(id);
        }
        lookups = lookups.slice(-WIZARD_LOOKUPS_KEPT);
      }
      return { sections, lookups };
    }, now);
    for (const id of queued) this.running.add(id);
    if (queued.length > 0) void this.runLookups(userId, sessionId, queued);
  }

  /** Runs the queued lookups in turn and keeps each one's results; a session that is gone by then takes its document with it. */
  async runLookups(userId: string, sessionId: string, ids: readonly string[]): Promise<void> {
    if (!this.lookups) return;
    for (const id of ids) this.running.add(id);
    try {
      for (const id of ids) {
        try {
          const lookup = this.documents.find(userId, sessionId).lookups.find((item) => item.id === id);
          if (!lookup || lookup.ranAt) continue;
          const outcome = await this.lookups.search(lookup.query);
          if (!this.sessions.findActiveById(userId, sessionId)) return;
          const ranAt = new Date().toISOString();
          this.documents.update(userId, sessionId, (document) => ({
            ...document,
            lookups: document.lookups.map((item) => (item.id === id ? { ...item, ranAt, results: outcome.results, error: outcome.error } : item)),
          }), ranAt);
          if (outcome.error) {
            recordSystemEvent({ userId, sessionId, source: "wizard", severity: "warn", message: `a campaign wizard lookup found nothing: ${outcome.error}` });
          }
        } catch (error) {
          // This lookup's result could not be kept; the next one still runs, and this one reads as interrupted.
          this.running.delete(id);
          recordSystemEvent({ userId, sessionId, source: "wizard", severity: "warn", message: `a campaign wizard lookup's result could not be saved: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
    } finally {
      for (const id of ids) this.running.delete(id);
    }
  }
}
