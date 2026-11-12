/**
 * Keeps an older answer from replacing a newer one. Every workspace write answers with the whole workspace, and two
 * writes in flight (a click on one session, then on another) can be answered in the other order; the answer to the
 * request sent first must not be shown over the answer to the one sent after it. `track` wraps a request so its answer
 * remembers when it was sent; `take` says whether an answer may be shown, and records it when it may.
 */
export class AnswerOrder<T extends object> {
  private issued = 0;
  private shown = 0;
  private sentAt = new WeakMap<T, number>();

  track<A extends unknown[]>(request: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
    return async (...args: A) => {
      const sent = ++this.issued;
      const answer = await request(...args);
      this.sentAt.set(answer, sent);
      return answer;
    };
  }

  take(answer: T): boolean {
    const sent = this.sentAt.get(answer);
    if (sent == null) return true;
    if (sent < this.shown) return false;
    this.shown = sent;
    return true;
  }
}
