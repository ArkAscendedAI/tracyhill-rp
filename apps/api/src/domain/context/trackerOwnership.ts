import { THREADS_TAG, THREAD_INDEX_ENTRY_NAME } from "@tracyhill-rp/contracts";

import type { LorebookRepository } from "./lorebookRepository";
import { normalizeEntryTag } from "./lorebookTags";

/**
 * The entries the thread tracker writes: the campaign's Thread Index and every entry its ledger lists
 * (`threads[].entryId` in the index's comment). The tracker rewrites them from the ledger on every run, so an
 * edit, a delete or a revert through the editor is overwritten at best and, for the index, loses the ledger
 * at worst. A `threads` row the ledger does not list is a stray the tracker never touches; it stays editable.
 */
export function trackerOwnedEntryIds(lorebook: Pick<LorebookRepository, "findThreadIndex">, userId: string, campaignId: string | null | undefined): Set<string> {
  const owned = new Set<string>();
  if (!campaignId) return owned;
  const index = lorebook.findThreadIndex(userId, campaignId);
  if (!index) return owned;
  owned.add(index.id);
  try {
    const ledger = JSON.parse(index.comment ?? "") as { threads?: Array<{ entryId?: unknown }> } | null;
    for (const thread of ledger?.threads ?? []) {
      if (typeof thread?.entryId === "string" && thread.entryId) owned.add(thread.entryId);
    }
  } catch {
    // A ledger that does not parse still owns its index.
  }
  return owned;
}

/** The Thread Index by what it is, or an entry the ledger lists. */
export function isTrackerOwned(row: { id: string; name: string; tag: string | null; isConstant: number }, owned: ReadonlySet<string>): boolean {
  if (row.isConstant === 1 && row.tag === THREADS_TAG && row.name === THREAD_INDEX_ENTRY_NAME) return true;
  return owned.has(row.id);
}

/** Whether a tag, as the editor typed it, is the tracker's `threads` tag. */
export function isThreadsTag(tag: unknown): boolean {
  return normalizeEntryTag(tag)?.toLowerCase() === THREADS_TAG;
}

export const TRACKER_OWNED_MESSAGE = "The thread tracker owns this entry and rewrites it from its ledger. It cannot be edited, deleted or reverted here.";
export const THREADS_TAG_MESSAGE = `The tag "${THREADS_TAG}" belongs to the thread tracker. Choose another tag.`;
