import { isIPv6 } from "node:net";

const PRUNE_INTERVAL_MS = 60 * 1000;
// Memory ceiling per map. A username-spray (or a botnet of source IPs) grows
// each map by one entry per distinct key until the lockout window prunes it;
// bound it so the limiter can't be used to exhaust the process instead.
const MAX_TRACKED_KEYS = 10_000;

type FailureRecord = { count: number; lastFailure: number };

// Canonical keys: the account lookup is COLLATE
// NOCASE, so `demo`/`Demo`/`DEMO` are ONE account and must share ONE failure
// budget — keyed on the raw string they were 2^n independent budgets. IPs are
// folded the same way: Node hands us `::ffff:1.2.3.4` or `1.2.3.4` depending on
// the listening socket family, and those must not be two counters either.
function usernameKey(username: string) {
  return username.trim().toLowerCase();
}

export function canonicalIp(ip: string): string {
  const lower = ip.trim().toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  return mapped ? mapped[1]! : lower;
}

// The budget key for an address. One IPv6 subscriber is normally handed a whole /64, so every address in it shares
// one budget; an IPv4 address (mapped or not) is its own key. Anything that does not parse as IPv6 keeps its exact
// canonical form.
function addressKey(ip: string): string {
  const canonical = canonicalIp(ip);
  if (!isIPv6(canonical)) return canonical;
  const zoneless = canonical.split("%")[0]!;
  const [head = "", tail] = zoneless.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined
    ? headGroups
    : [...headGroups, ...Array<string>(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill("0"), ...tailGroups];
  const prefix = groups.slice(0, 4).map((group) => (group.includes(".") ? "0" : group.replace(/^0+(?=.)/, "")));
  while (prefix.length < 4) prefix.push("0");
  return `${prefix.join(":")}::/64`;
}

// --- Login rate limiter ---
// Lock primarily on username (strict); keep a much looser IP ceiling so a
// shared home NAT (TRUST_PROXY collapses a whole home network to one public IP) isn't
// locked out for everyone by a few failures across different accounts.
const LOGIN_MAX_FAILURES_USERNAME = 5;
const LOGIN_MAX_FAILURES_IP = 30;
const LOGIN_LOCKOUT_MS = 30 * 60 * 1000; // 30 minutes

const loginByIp = new Map<string, FailureRecord>();
const loginByUsername = new Map<string, FailureRecord>();

function prune(map: Map<string, FailureRecord>, lockoutMs: number) {
  const cutoff = Date.now() - lockoutMs;
  for (const [key, record] of map) {
    if (record.lastFailure < cutoff) map.delete(key);
  }
}

function bump(map: Map<string, FailureRecord>, key: string, lockoutMs: number, maxFailures: number) {
  const record = map.get(key) ?? { count: 0, lastFailure: 0 };
  record.count++;
  record.lastFailure = Date.now();
  map.set(key, record);
  if (map.size > MAX_TRACKED_KEYS) {
    prune(map, lockoutMs);
    // Still over after pruning stale entries: evict the oldest-inserted records that are not locked. A locked record
    // leaves only by age, so flooding the map with new keys can never lift a lock. Locked records are few, since
    // each one costs maxFailures password checks within the lockout window.
    for (const [oldest, candidate] of map) {
      if (map.size <= MAX_TRACKED_KEYS) break;
      if (candidate.count < maxFailures) map.delete(oldest);
    }
  }
}

setInterval(() => {
  prune(loginByIp, LOGIN_LOCKOUT_MS);
  prune(loginByUsername, LOGIN_LOCKOUT_MS);
  prune(endpointByKey, ENDPOINT_LOCKOUT_MS);
}, PRUNE_INTERVAL_MS).unref?.();

function isLockedOut(record: FailureRecord | undefined, maxFailures: number, lockoutMs: number): boolean {
  if (!record || record.count < maxFailures) return false;
  return Date.now() - record.lastFailure < lockoutMs;
}

export function checkLoginRateLimit(ip: string, username: string): string | null {
  if (isLockedOut(loginByUsername.get(usernameKey(username)), LOGIN_MAX_FAILURES_USERNAME, LOGIN_LOCKOUT_MS)) return "too many login attempts — try again later";
  if (isLockedOut(loginByIp.get(addressKey(ip)), LOGIN_MAX_FAILURES_IP, LOGIN_LOCKOUT_MS)) return "too many login attempts — try again later";
  return null;
}

export function recordLoginFailure(ip: string, username: string) {
  bump(loginByIp, addressKey(ip), LOGIN_LOCKOUT_MS, LOGIN_MAX_FAILURES_IP);
  bump(loginByUsername, usernameKey(username), LOGIN_LOCKOUT_MS, LOGIN_MAX_FAILURES_USERNAME);
}

// A correct password forgives only the failures recorded against that username. The address's count is left to age
// out, so signing in to one account never restores the budget spent guessing at others.
export function clearLoginFailures(_ip: string, username: string) {
  loginByUsername.delete(usernameKey(username));
}

// --- General endpoint rate limiter (MFA, registration, password reset) ---
const ENDPOINT_MAX_ATTEMPTS = 10;
const ENDPOINT_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

// One budget per FLOW per IP: every step of the
// registration, password-reset, MFA and email-change flows is now counted, so
// a single shared bucket would let one person's fumbled registration
// (register + two resends + three verifies) lock everyone behind the same NAT out of a
// password reset. Flows are independent budgets instead. "setup" counts wrong first-run setup codes (2026-10-01).
export type EndpointRateLimitBucket = "registration" | "password-reset" | "mfa" | "email-change" | "setup";

const endpointByKey = new Map<string, FailureRecord>();

function endpointKey(ip: string, bucket: EndpointRateLimitBucket) {
  return `${bucket}:${addressKey(ip)}`;
}

/**
 * Rate limit by IP + flow for sensitive endpoints (MFA verify, registration, password reset).
 * Returns an error string if the IP is locked out of that flow, null otherwise.
 * Call recordEndpointAttempt() after each attempt (success or failure).
 */
export function checkEndpointRateLimit(ip: string, bucket: EndpointRateLimitBucket): string | null {
  if (isLockedOut(endpointByKey.get(endpointKey(ip, bucket)), ENDPOINT_MAX_ATTEMPTS, ENDPOINT_LOCKOUT_MS)) {
    return "too many attempts — try again later";
  }
  return null;
}

export function recordEndpointAttempt(ip: string, bucket: EndpointRateLimitBucket) {
  bump(endpointByKey, endpointKey(ip, bucket), ENDPOINT_LOCKOUT_MS, ENDPOINT_MAX_ATTEMPTS);
}

// Signed-in re-prompts (the password or a code asked for again on the account page) are counted per account, not per
// address, so a stolen session cannot use them as an unlimited guess at the password or the authenticator, wherever
// it is used from. Every attempt counts, right or wrong.
function accountReauthKey(userId: string) {
  return `reauth:user:${userId}`;
}

export function checkAccountReauthLimit(userId: string): string | null {
  if (isLockedOut(endpointByKey.get(accountReauthKey(userId)), ENDPOINT_MAX_ATTEMPTS, ENDPOINT_LOCKOUT_MS)) {
    return "too many attempts — try again later";
  }
  return null;
}

export function recordAccountReauthAttempt(userId: string) {
  bump(endpointByKey, accountReauthKey(userId), ENDPOINT_LOCKOUT_MS, ENDPOINT_MAX_ATTEMPTS);
}

/**
 * Test-only: the maps are module singletons, so route tests in one vitest file
 * would otherwise share (and eventually exhaust) a single per-IP budget.
 */
export function resetRateLimitersForTests() {
  loginByIp.clear();
  loginByUsername.clear();
  endpointByKey.clear();
}
