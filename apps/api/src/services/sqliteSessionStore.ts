import session from "express-session";
import Database from "better-sqlite3";

// How long a destroyed session id stays refused. Longer than any session can live and any request can stay open, so a
// request that loaded the session before it was destroyed can never save it again.
const REVOCATION_KEEP_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * SQLite-backed session store for express-session.
 * Uses the same database file as the application (tables http_sessions and http_session_revocations).
 * A destroyed session id is recorded in http_session_revocations and is never written again, so a request still in
 * flight when its session was signed out or revoked cannot put the session back.
 * Prunes expired sessions and expired revocations periodically.
 */
export class SqliteSessionStore extends session.Store {
  private readonly db: Database.Database;
  private readonly pruneInterval: ReturnType<typeof setInterval>;

  constructor(dbFile: string, pruneIntervalMs = 15 * 60 * 1000) {
    super();
    this.db = new Database(dbFile);
    this.db.pragma("journal_mode = WAL");

    // Ensure the table exists (migration should handle this, but belt-and-suspenders)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS http_sessions (
        sid TEXT PRIMARY KEY NOT NULL,
        sess TEXT NOT NULL,
        expired_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_http_sessions_expired ON http_sessions(expired_at);
      CREATE TABLE IF NOT EXISTS http_session_revocations (
        sid TEXT PRIMARY KEY NOT NULL,
        expired_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_http_session_revocations_expired ON http_session_revocations(expired_at);
    `);

    // unref'd like every other timer in createApp: the prune tick
    // must never be what keeps the process (or a vitest worker) alive.
    this.pruneInterval = setInterval(() => this.prune(), pruneIntervalMs);
    this.pruneInterval.unref?.();
    this.prune();
  }

  get(sid: string, callback: (err?: Error | null, session?: session.SessionData | null) => void) {
    try {
      const row = this.db.prepare("SELECT sess FROM http_sessions WHERE sid = ? AND expired_at > ?").get(sid, Date.now()) as { sess: string } | undefined;
      if (!row) return callback(null, null);
      callback(null, JSON.parse(row.sess) as session.SessionData);
    } catch (err) {
      callback(err instanceof Error ? err : new Error("session get failed"));
    }
  }

  set(sid: string, sessionData: session.SessionData, callback?: (err?: Error | null) => void) {
    try {
      const maxAge = sessionData.cookie?.maxAge ?? 1000 * 60 * 60 * 24 * 7; // default 7 days
      const expiredAt = Date.now() + maxAge;
      const sess = JSON.stringify(sessionData);
      this.db.prepare(
        "INSERT INTO http_sessions (sid, sess, expired_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM http_session_revocations WHERE sid = ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expired_at = excluded.expired_at"
      ).run(sid, sess, expiredAt, sid);
      callback?.();
    } catch (err) {
      callback?.(err instanceof Error ? err : new Error("session set failed"));
    }
  }

  destroy(sid: string, callback?: (err?: Error | null) => void) {
    try {
      this.revoke([sid]);
      callback?.();
    } catch (err) {
      callback?.(err instanceof Error ? err : new Error("session destroy failed"));
    }
  }

  touch(sid: string, sessionData: session.SessionData, callback?: (err?: Error | null) => void) {
    try {
      const maxAge = sessionData.cookie?.maxAge ?? 1000 * 60 * 60 * 24 * 7;
      const expiredAt = Date.now() + maxAge;
      this.db.prepare("UPDATE http_sessions SET expired_at = ? WHERE sid = ?").run(expiredAt, sid);
      callback?.();
    } catch (err) {
      callback?.(err instanceof Error ? err : new Error("session touch failed"));
    }
  }

  /**
   * Destroy all sessions for a given userId.
   * Scans session data JSON — not indexed, but user count is small.
   */
  destroyByUserId(userId: string, exceptSid?: string) {
    const rows = this.db.prepare("SELECT sid, sess FROM http_sessions").all() as Array<{ sid: string; sess: string }>;
    const sidsToDelete: string[] = [];
    for (const row of rows) {
      if (exceptSid && row.sid === exceptSid) continue;
      try {
        const data = JSON.parse(row.sess) as { userId?: string };
        if (data.userId === userId) sidsToDelete.push(row.sid);
      } catch { /* skip corrupt rows */ }
    }
    if (sidsToDelete.length > 0) this.revoke(sidsToDelete);
    return sidsToDelete.length;
  }

  private revoke(sids: string[]) {
    const keepUntil = Date.now() + REVOCATION_KEEP_MS;
    const record = this.db.prepare(
      "INSERT INTO http_session_revocations (sid, expired_at) VALUES (?, ?) ON CONFLICT(sid) DO UPDATE SET expired_at = excluded.expired_at"
    );
    const remove = this.db.prepare("DELETE FROM http_sessions WHERE sid = ?");
    this.db.transaction(() => {
      for (const sid of sids) {
        record.run(sid, keepUntil);
        remove.run(sid);
      }
    })();
  }

  private prune() {
    try {
      const now = Date.now();
      this.db.prepare("DELETE FROM http_sessions WHERE expired_at <= ?").run(now);
      this.db.prepare("DELETE FROM http_session_revocations WHERE expired_at <= ?").run(now);
    } catch { /* ignore prune errors */ }
  }

  close() {
    clearInterval(this.pruneInterval);
    this.db.close();
  }
}
