import { timingSafeEqual } from "node:crypto";

export function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

// A JSON request body, refused past maxBytes (413) or when it does not parse
// (400). An empty body reads as {}.
export function readJsonBody(req, maxBytes) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBytes) {
        rejected = true;
        reject(httpError(413, "Request body too large"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) return;
      if (!chunks.length) { resolveBody({}); return; }
      try { resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(httpError(400, "Invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

// Constant-time bearer compare: `!==` stops at the first differing byte. The
// lengths are compared first because timingSafeEqual throws on unequal
// buffers; the secret's length is harmless to leak, its bytes are not.
export function bearerMatches(header, secret) {
  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const actual = Buffer.from(String(header ?? ""), "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Whether an address is allowed: an entry is an address, or an IPv4 range in CIDR
// form (172.16.0.0/12 covers Docker's networks on the same machine).
export function addressAllowed(remote, allowedIps) {
  const ip = remote.replace(/^::ffff:/, "");
  return allowedIps.some((entry) => entry === ip || entry === remote || (entry.includes("/") && inIpv4Range(ip, entry)));
}

function inIpv4Range(ip, range) {
  const [base, bitsText] = range.split("/");
  const bits = Number(bitsText);
  const address = ipv4ToInt(ip);
  const network = ipv4ToInt(base);
  if (address === null || network === null || !/^\d{1,2}$/.test(bitsText ?? "") || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((address & mask) >>> 0) === ((network & mask) >>> 0);
}

function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return null;
  return parts.reduce((value, part) => value * 256 + Number(part), 0);
}

// The caller's address must be allowed and its bearer must match the secret.
// Writes the refusal and returns false otherwise.
export function checkAuth(req, res, settings) {
  const remote = req.socket?.remoteAddress || "";
  if (!addressAllowed(remote, settings.allowedIps)) {
    sendJson(res, 403, { error: "Forbidden" });
    return false;
  }
  if (!settings.secret || !bearerMatches(req.headers.authorization, settings.secret)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return false;
  }
  return true;
}

export function parseAfter(value) {
  const parsed = Number.parseInt(value ?? "-1", 10);
  return Number.isFinite(parsed) ? parsed : -1;
}
