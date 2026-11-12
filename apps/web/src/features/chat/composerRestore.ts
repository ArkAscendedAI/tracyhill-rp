import type { ComposerAttachmentInput } from "./sessionStreamState";

/** A spotlight hand-off as the stream request carries it. */
export type SpotlightHandOff = { characterName: string; steer?: string };

/**
 * What a failed send gives back when the server never saved its turn: the composer's text and files, and a
 * spotlight send's hand-off, which goes back to the spotlight popover (character and steer), never into the
 * composer, where sending it would save the marker text as a player turn.
 */
export type FailedSendRestore = {
  draft: string;
  attachments: ComposerAttachmentInput[];
  spotlight?: SpotlightHandOff;
};

/** What the composer holds for a session while nothing is sent: the text, the files and the spotlight popover's fields. */
export type ChatDraft = {
  draft: string;
  attachments: ComposerAttachmentInput[];
  spotlight: { characterName: string; steer: string };
};

const EMPTY_DRAFT: ChatDraft = { draft: "", attachments: [], spotlight: { characterName: "", steer: "" } };

/**
 * The chat composer's drafts, one per session, for the life of the signed-in shell (App keys the shell by user id, so
 * an explicit sign-out or another account drops them, and the re-login overlay keeps them). The shell remounts the
 * conversation on every session change, so the composer reads its draft from here when it mounts and writes every
 * change back; a session switch and back finds the text, files and hand-off as they were. A failed send's restore goes
 * to the session's mounted composer when there is one, and into its stored draft otherwise, never over text typed
 * since. In memory only: a page reload starts empty.
 */
export class ChatDraftStore {
  private drafts = new Map<string, ChatDraft>();
  private mounted = new Map<string, (restore: FailedSendRestore) => void>();

  get(sessionId: string): ChatDraft {
    return this.drafts.get(sessionId) ?? EMPTY_DRAFT;
  }

  /** Stores the composer's current state; an empty composer leaves no entry, which is how a send clears it. */
  save(sessionId: string, draft: ChatDraft) {
    if (!draft.draft && !draft.attachments.length && !draft.spotlight.characterName && !draft.spotlight.steer) this.drafts.delete(sessionId);
    else this.drafts.set(sessionId, draft);
  }

  /** The composer showing this session takes failed-send restores while it is mounted; the returned function ends that. */
  mount(sessionId: string, applyRestore: (restore: FailedSendRestore) => void) {
    this.mounted.set(sessionId, applyRestore);
    return () => { if (this.mounted.get(sessionId) === applyRestore) this.mounted.delete(sessionId); };
  }

  /** Gives a failed, never-saved send back to its session, never over text, files or a steer typed since. */
  restoreFailedSend(sessionId: string, sent: FailedSendRestore) {
    const restore = failedSendRestore(sent);
    if (!restore) return;
    const apply = this.mounted.get(sessionId);
    if (apply) { apply(restore); return; }
    const current = this.get(sessionId);
    this.save(sessionId, {
      draft: current.draft || restore.draft,
      attachments: current.attachments.length > 0 ? current.attachments : restore.attachments,
      spotlight: restore.spotlight ? spotlightFieldsAfterRestore(current.spotlight, restore.spotlight) : current.spotlight,
    });
  }
}

/**
 * What a failed, never-saved send hands back, or null when there is nothing to give back. "Hand the scene" clears
 * the popover's steer before it sends, and this used to hand back only the composer's text and files, so a hand-off
 * that failed before the server saved it lost its steer.
 */
export function failedSendRestore(sent: FailedSendRestore): FailedSendRestore | null {
  if (!sent.draft && !sent.attachments.length && !sent.spotlight) return null;
  return { draft: sent.draft, attachments: sent.attachments, ...(sent.spotlight ? { spotlight: sent.spotlight } : {}) };
}

/**
 * The spotlight popover's fields after a failed hand-off comes back: the character and steer together, unless a
 * steer has been typed since, which stays with the character chosen for it. This is the composer's rule (never
 * over text typed since); the earlier restore kept a typed steer but still switched the character, which paired the
 * new steer with the failed hand-off's character.
 */
export function spotlightFieldsAfterRestore(
  current: { characterName: string; steer: string },
  handOff: SpotlightHandOff,
): { characterName: string; steer: string } {
  if (current.steer) return current;
  return { characterName: handOff.characterName, steer: handOff.steer ?? "" };
}
