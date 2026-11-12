/** Stored assistant texts that are a transport placeholder or an error line, not story text: a reply stopped before
 *  it began, a reply that held only thinking, and the provider error lines. */
export const RUNTIME_META_PREFIXES = [
  "**Credit Balance Error:**",
  "**API Error:**",
  "**Network Error:**",
  "**Authentication Error:**",
  "*[Stopped before response began]*",
  "*[Response contained only thinking]",
] as const;

/** True for a stored row whose own text starts with one of `RUNTIME_META_PREFIXES`. Read on the row's text as stored,
 *  before anything (a scene state, a reader's mark) is put in front of it. */
export function isTransportPlaceholder(content: string): boolean {
  return RUNTIME_META_PREFIXES.some((prefix) => content.startsWith(prefix));
}

/** A stored reply's text without the transport tails a send appends after the story text: the stop marker, the
 *  interrupted-stream marker (its reason may span lines) and an older in-band error line. */
export function stripTransportTails(content: string): string {
  return content
    .replace(/\n*\*\[Stopped\]\*$/, "")
    .replace(/\n*(?:---\n\n)?\*\[Stream interrupted:[\s\S]*?\]\*$/, "")
    .replace(/\n*\*\[(?:stream )?error: [\s\S]*?\]\*\n?$/, "");
}
