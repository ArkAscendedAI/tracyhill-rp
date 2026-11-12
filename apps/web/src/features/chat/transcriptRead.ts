/**
 * What the transcript read allows the conversation to show. A first read that failed is never shown as an empty
 * session (the composer cannot send into a story the page has not shown); a re-read that failed keeps the last read
 * under a line that says so.
 */
export type TranscriptRead = "loading" | "unread" | "stale" | "read";

export function transcriptRead(query: { isLoading: boolean; isError: boolean; data: unknown }): TranscriptRead {
  if (query.isError) return query.data === undefined ? "unread" : "stale";
  if (query.isLoading || query.data === undefined) return "loading";
  return "read";
}

export const TRANSCRIPT_UNREAD_LABEL = "Unable to load the conversation";
export const TRANSCRIPT_STALE_TEXT = "Unable to refresh the conversation (showing the last read).";
