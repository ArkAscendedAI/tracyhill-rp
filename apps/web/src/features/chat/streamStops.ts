/**
 * Stop pressed before the server knows the turn. A Resend or a scene auto-regen shows Stop while it is still cutting
 * the old turn, before its stream request exists, and the server registers a stream's request only once the turn has
 * begun; a stop sent in either window matched nothing and was answered "no longer active" while the turn then ran. A
 * stop for a stream not yet opened is held, so the replay skips its stream; a stop the server did not match before the
 * stream's first event is held too and sent again with that event. Keyed by request id, which is unique per send.
 */
export class StreamStops {
  private opened = new Set<string>();
  private held = new Set<string>();

  /** The stream request for this id is being sent. */
  open(requestId: string) { this.opened.add(requestId); }
  isOpen(requestId: string) { return this.opened.has(requestId); }
  /** A stop the server could not act on yet. */
  hold(requestId: string) { this.held.add(requestId); }
  isHeld(requestId: string) { return this.held.has(requestId); }
  /** True once, for the stream's first event after a held stop: the stop is to be sent again now. */
  release(requestId: string) { return this.held.delete(requestId); }
  /** The send is over, whatever its outcome. */
  end(requestId: string) { this.opened.delete(requestId); this.held.delete(requestId); }
}

export const streamStops = new StreamStops();

/**
 * A replay's steps: the cut that removes the old turn, then the stream of the new one, unless Stop was pressed while
 * the cut ran. "stopped" means the old turn is gone and nothing was sent; the caller hands the turn's text back.
 */
export async function replayAfterCut(steps: { cut: () => Promise<void>; stream: () => Promise<void>; stopRequested: () => boolean }): Promise<"streamed" | "stopped"> {
  await steps.cut();
  if (steps.stopRequested()) return "stopped";
  await steps.stream();
  return "streamed";
}
