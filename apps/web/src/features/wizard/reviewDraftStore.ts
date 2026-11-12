import { getLastAuthenticatedUserId } from "../auth/authCache";
import type { ReviewDrafts } from "./wizardReviewDraft";

/** The fields a person typed into a run's review, by field. A field not in it shows the run's own text. */
export type ReviewEdits = Partial<ReviewDrafts>;

const FIELD_NAMES: Record<keyof ReviewDrafts, string> = {
  campaignName: "the campaign name",
  systemPromptBody: "the system prompt",
  openingScene: "the opening scene",
};

/**
 * The review drafts, one per run id, shared by every screen that shows a run's review (the Campaign Manager's and the
 * shell's), so closing the review, opening it from the other place, or a tab change keeps what was typed. Only the
 * fields a person edited are held; the rest follow the run as it arrives, so a field emptied on purpose stays empty.
 * The drafts belong to the account that typed them: a different signed-in account finds the store empty.
 */
export class ReviewDraftStore {
  private owner: string | null | undefined = undefined;
  private edits = new Map<string, ReviewEdits>();
  private listeners = new Set<() => void>();
  private version = 0;

  constructor(private readonly currentUser: () => string | null = getLastAuthenticatedUserId) {}

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  /** Changes on every write, for useSyncExternalStore. */
  snapshot = () => this.version;

  private sync() {
    const user = this.currentUser();
    if (user !== this.owner) { this.edits.clear(); this.owner = user; }
  }
  private emit() { this.version += 1; for (const listener of this.listeners) listener(); }

  get(runId: string): ReviewEdits {
    this.sync();
    return this.edits.get(runId) ?? {};
  }
  set(runId: string, field: keyof ReviewDrafts, text: string) {
    this.sync();
    this.edits.set(runId, { ...this.edits.get(runId), [field]: text });
    this.emit();
  }
  clear(runId: string) {
    this.sync();
    if (this.edits.delete(runId)) this.emit();
  }
  /** The run's review as shown: its own text, with the person's edits over it. */
  drafts(runId: string, seeded: ReviewDrafts): ReviewDrafts {
    return { ...seeded, ...this.get(runId) };
  }
  /** The fields whose typed text differs from the run's own, named for a sentence. */
  changedFields(runId: string, seeded: ReviewDrafts): string[] {
    const edits = this.get(runId);
    return (Object.keys(edits) as Array<keyof ReviewDrafts>).filter((key) => edits[key] !== seeded[key]).map((key) => FIELD_NAMES[key]);
  }
}

/** The one store of the signed-in app. */
export const reviewDraftStore = new ReviewDraftStore();

/** "Re-run discards your edits to the system prompt and the opening scene." */
export function rerunDiscardsSentence(fields: string[]): string {
  const list = fields.length <= 1 ? fields.join("") : `${fields.slice(0, -1).join(", ")} and ${fields[fields.length - 1]}`;
  return `Re-run discards your edits to ${list}.`;
}
