import type { NextFunction, Request, Response } from "express";
import session from "express-session";

import type { ApiEnv } from "../config/env";
import { SqliteSessionStore } from "./sqliteSessionStore";

/**
 * Session expiry is anchored to the server's daily sign-out hour (3 AM unless the settings say otherwise), never to
 * login time. People sign in when they are active, so a lifetime counted from login ends during the hours they use the
 * app, by construction, and an expiry in the middle of a reply costs the text being typed.
 *
 * Every authenticated response re-stamps the cookie (rolling). A request made with the person at the app moves the
 * expiry to the next sign-out hour at least SESSION_MIN_RUNWAY_MS away: at 1 AM the coming 3 AM is two hours out, so
 * the stamp skips to the next night's, and someone writing late is never signed out by the boundary they are
 * approaching. A request the client marks as sent without the person there (a hidden tab, a long idle stretch, an app
 * in the background: SESSION_PRESENCE_HEADER set to "away") leaves the expiry where it is, so a tab left open
 * overnight does not keep its session alive. Whatever the activity, a session ends at the first sign-out hour after it
 * is SESSION_MAX_AGE_MS old.
 *   - Activity before ~11 PM, then sleep or an idle open tab: the session ends at 3 AM, and the next visit signs in
 *     fresh (an open tab shows the sign-in box over its unsent text).
 *   - The store row slides with the cookie (touch derives from cookie.maxAge), and the store's read path enforces
 *     expiry server-side, so a stale cookie cannot outlive its row.
 */
export const SESSION_EXPIRY_HOUR = 3;
export const SESSION_EXPIRY_TZ = "America/New_York";
export const SESSION_MIN_RUNWAY_MS = 4 * 60 * 60 * 1000;
/** The longest a session lasts: it ends at the first sign-out hour after it is this old, however much it is used. */
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** The request header a client sets to "away" on a request sent while the person is not at the app. */
export const SESSION_PRESENCE_HEADER = "x-rp-presence";

/**
 * The sign-out hour and zone are server settings (Admin: Server settings → Sessions): servers that
 * predate the setting keep 3 AM America/New_York; a new server takes the zone of the browser that ran first-run setup.
 * Until the settings service configures it (and in unit tests), the built-in 3 AM America/New_York applies.
 */
export type SessionExpiryConfig = { signOutHour: number; timeZone: string };

let expiryConfig: SessionExpiryConfig = { signOutHour: SESSION_EXPIRY_HOUR, timeZone: SESSION_EXPIRY_TZ };
let partsFmt = createPartsFormat(SESSION_EXPIRY_TZ);

export function configureSessionExpiry(config: SessionExpiryConfig) {
  partsFmt = createPartsFormat(config.timeZone);
  expiryConfig = { ...config };
}

export function sessionExpiryConfig(): SessionExpiryConfig {
  return { ...expiryConfig };
}

/** True when the runtime knows the IANA zone name (Intl throws a RangeError on an unknown one). */
export function isValidTimeZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function createPartsFormat(timeZone: string) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

type ZoneParts = { y: number; m: number; d: number; h: number; mi: number; s: number };

function zoneParts(at: Date): ZoneParts {
  const p: Record<string, string> = {};
  for (const part of partsFmt.formatToParts(at)) p[part.type] = part.value;
  // Intl renders midnight as "24" in some ICU versions with hour12:false — normalize.
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), s: Number(p.second) };
}

/** The zone's offset from UTC at an instant, in ms (local wall clock minus UTC). */
function zoneOffsetMs(at: Date) {
  const p = zoneParts(at);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The instant the zone's wall clock reads `hour`:00 on a local calendar day, or null when that time does not exist
 * there (a spring-forward gap). Two offset corrections settle every zone, half-hour and 45-minute offsets included.
 */
function zonedInstant(local: { y: number; m: number; d: number }, hour: number): Date | null {
  const wall = Date.UTC(local.y, local.m - 1, local.d, hour);
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const next = wall - zoneOffsetMs(new Date(guess));
    if (next === guess) break;
    guess = next;
  }
  const candidate = new Date(guess);
  const rendered = zoneParts(candidate);
  if (rendered.y !== local.y || rendered.m !== local.m || rendered.d !== local.d || rendered.h !== hour || rendered.mi !== 0) return null;
  return candidate;
}

/**
 * The next sign-out hour in the configured zone at least `runwayMs` away (SESSION_MIN_RUNWAY_MS unless given; 3 AM
 * America/New_York unless the settings say otherwise). A day whose sign-out hour falls in a spring-forward gap is
 * skipped; in a fall-back hour the instant the offset correction settles on is used.
 */
export function nextSessionExpiry(now: Date = new Date(), runwayMs: number = SESSION_MIN_RUNWAY_MS): Date {
  // Candidate days walk the LOCAL calendar: adding whole
  // UTC days to `now` and re-rendering in-zone skipped a calendar day when the
  // +48 h step crossed the spring-forward gap (3/7 → 3/9), so 3/8's 3 AM was
  // never tried and the stamp landed ~51 h out instead of on the next 3 AM.
  const today = zoneParts(now);
  for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
    // Date.UTC normalizes day overflow (Mar 31 + 1 → Apr 1) for us.
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d + dayOffset));
    const candidate = zonedInstant({ y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate() }, expiryConfig.signOutHour);
    if (candidate && candidate.getTime() - now.getTime() >= runwayMs) return candidate;
  }
  // Unreachable: within any 4-day span a valid sign-out hour beyond the runway exists.
  return new Date(now.getTime() + 86_400_000);
}

/** The latest a session signed in at `signedInAt` (epoch ms) lasts: the first sign-out hour after SESSION_MAX_AGE_MS. */
export function sessionLimit(signedInAt: number): Date {
  return nextSessionExpiry(new Date(signedInAt + SESSION_MAX_AGE_MS), 0);
}

type StampedSession = session.Session & Partial<session.SessionData>;

/**
 * Stamp a session's cookie, and the expiry the session records, for one request: the middleware below calls it on
 * every request, `present` false when the client marked the request away. A signed-in session records when it signed
 * in (`signedInAt`, for the week's limit) and its expiry (`expiresAt`), so an away request can leave the expiry where
 * the last present one put it: express-session rebuilds the cookie from the stored session, whose cookie field is
 * rewritten only when the session's data changes. A session without `signedInAt` (one signed in before the week's
 * limit existed) starts its week at its first request; an away request on a session without `expiresAt` takes the
 * next sign-out hour, however close.
 */
export function stampSessionExpiry(sess: StampedSession, { present = true, now = new Date() }: { present?: boolean; now?: Date } = {}): void {
  if (!sess.userId) {
    // Not signed in: nothing to keep, and recording anything would make express-session store the session.
    sess.cookie.expires = nextSessionExpiry(now);
    return;
  }
  if (sess.signedInAt === undefined) sess.signedInAt = now.getTime();
  const limit = sessionLimit(sess.signedInAt).getTime();
  const wanted = present ? nextSessionExpiry(now).getTime() : sess.expiresAt ?? nextSessionExpiry(now, 0).getTime();
  const expires = Math.min(wanted, limit);
  if (sess.expiresAt !== expires) sess.expiresAt = expires;
  sess.cookie.expires = new Date(expires);
}

/**
 * Start a signed-in session's clock: its week and its first expiry. The paths that ELEVATE a session (login without
 * MFA, MFA verify, registration verify, first-run setup) call it after `req.session.regenerate()`, because regenerate
 * builds a fresh cookie from the `maxAge` option (login + 24 h), which the elevating response and the store row would
 * otherwise carry until the next request re-stamped them.
 */
export function beginSessionClock(sess: StampedSession, now: Date = new Date()): void {
  sess.signedInAt = now.getTime();
  delete sess.expiresAt;
  stampSessionExpiry(sess, { present: true, now });
}

export function createSessionMiddleware(env: ApiEnv) {
  const store = new SqliteSessionStore(env.dbFile);
  const sessionHandler = session({
    name: "trp.sid",
    secret: env.sessionSecret,
    store,
    resave: false,
    saveUninitialized: false,
    // rolling re-sends the cookie on every response; the stamper below decides
    // what expiry that cookie carries. maxAge here is only the option
    // express-session uses to build a NEW cookie (session creation and every
    // regenerate()); the request stamper and stampSessionExpiry in the
    // elevation paths replace it before the response goes out.
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: env.trustProxy,
      maxAge: 1000 * 60 * 60 * 24,
    },
  });
  const middleware = (req: Request, res: Response, next: NextFunction) => {
    sessionHandler(req, res, (err?: unknown) => {
      if (!err && req.session) stampSessionExpiry(req.session, { present: req.get(SESSION_PRESENCE_HEADER) !== "away" });
      next(err as Parameters<NextFunction>[0]);
    });
  };
  return Object.assign(middleware, { store });
}
