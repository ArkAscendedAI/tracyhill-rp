// Active query store — browser-agnostic event accumulation.
// Keys: original queryKey (pending-<ts> or sessionId) and, after rekey, the
// SDK-resolved sessionId. findQuery resolves either.
export const activeQueries = new Map();

export function findQuery(key) {
  if (activeQueries.has(key)) return { mapKey: key, session: activeQueries.get(key) };
  for (const [k, s] of activeQueries) {
    if (s.resolvedSessionId === key || s.originalQueryKey === key) return { mapKey: k, session: s };
  }
  return null;
}

// A session that is not running stays in memory for this long after it ended or
// was last read, so a reopened panel replays it without reading the disk; then
// it leaves, and its file falls back under retention.
export const FINISHED_SESSION_TTL_MS = 10 * 60 * 1000;

export function armEviction(key, session) {
  if (session.evictTimer) clearTimeout(session.evictTimer);
  session.evictTimer = setTimeout(() => {
    session.evictTimer = null;
    if (activeQueries.get(key) === session && session.status !== "running") activeQueries.delete(key);
  }, FINISHED_SESSION_TTL_MS);
  session.evictTimer.unref?.();
}

// Holds a session rebuilt from its event file, under the same clock.
export function cacheHydrated(key, session) {
  activeQueries.set(key, session);
  armEviction(key, session);
}

// A read of a session that is not running restarts its clock.
export function touchFinished(found) {
  if (found && found.session.status !== "running" && activeQueries.get(found.mapKey) === found.session) armEviction(found.mapKey, found.session);
}
