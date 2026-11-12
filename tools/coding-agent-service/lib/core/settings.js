import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Settings shared by every panel the service hosts, read once from the
// environment. Engine-specific settings live beside each engine.

// The package's own folder, the one that holds its package.json.
export const PACKAGE_ROOT = dirname(fileURLToPath(new URL("../../package.json", import.meta.url)));

// The panels this package can serve, in the order the app lists them.
export const PANEL_IDS = ["claude-code", "kimi", "codex"];

const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

export function readSettings(env = process.env) {
  const dataDir = resolve(env.DATA_DIR || join(PACKAGE_ROOT, "data"));
  const certDir = resolve(env.CERT_DIR || join(PACKAGE_ROOT, "certs"));
  return {
    port: toPort(env.AGENT_PORT, 7702),
    secret: env.AGENT_SECRET || "",
    // Loopback is always allowed: a request from the host itself already has the
    // host's access. ALLOWED_IPS lists every other address that may connect.
    allowedIps: [...new Set([...LOOPBACK, ...splitList(env.ALLOWED_IPS)])],
    dataDir,
    certDir,
    tlsKey: join(certDir, "agent-key.pem"),
    tlsCert: join(certDir, "agent-cert.pem"),
    // Under the instance's own data folder unless set: a fixed path in /tmp would be
    // shared by every user on the host, and the first user to create it would own it.
    uploadRoot: resolve(env.UPLOAD_DIR || join(dataDir, "uploads")),
    panels: parsePanels(env.PANELS),
    legacyPanel: parseLegacyPanel(env.LEGACY_PANEL),
    legacyListeners: parseLegacyListeners(env.LEGACY_LISTENERS).map((listener) => withListenerCredentials(listener, env)),
    maxBodyBytes: toPositiveInt(env.MAX_BODY_BYTES, 80 * 1024 * 1024),
  };
}

export const SETTINGS = readSettings();

// The data folder of one engine or panel, created on first use.
export function dataDirFor(name, settings = SETTINGS) {
  const dir = join(settings.dataDir, name);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// The upload folder of one panel, created on first use.
export function uploadDirFor(panel, settings = SETTINGS) {
  const dir = join(settings.uploadRoot, panel);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function packageVersion() {
  try { return JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")).version || "unknown"; }
  catch { return "unknown"; }
}

export function parsePanels(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return [...PANEL_IDS];
  const panels = splitList(raw);
  const unknown = panels.filter((panel) => !PANEL_IDS.includes(panel));
  if (unknown.length) throw new Error(`PANELS names unknown panels: ${unknown.join(", ")} (known: ${PANEL_IDS.join(", ")})`);
  if (!panels.length) throw new Error("PANELS names no panel");
  return PANEL_IDS.filter((panel) => panels.includes(panel));
}

// The panel that answers paths without a panel segment: the paths each panel's
// service answered before the panels shared one service (root paths for
// Claude Code and Kimi, /v2/... for Codex). Unset means such paths are refused.
export function parseLegacyPanel(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (!PANEL_IDS.includes(value)) throw new Error(`LEGACY_PANEL names an unknown panel: ${value}`);
  return value;
}

// Extra ports, each answering one panel's old paths: "7704:kimi,7799:codex".
export function parseLegacyListeners(raw) {
  const listeners = [];
  for (const entry of splitList(raw)) {
    const [portText, panel] = entry.split(":").map((part) => part.trim());
    const port = toPort(portText, null);
    if (!port || !PANEL_IDS.includes(panel)) throw new Error(`LEGACY_LISTENERS entry must be <port>:<panel>, got "${entry}"`);
    listeners.push({ port, panel });
  }
  return listeners;
}

// An extra listener may present its own TLS certificate and accept its own
// secret (CERT_DIR_<port>, AGENT_SECRET_<port>), so a client that pinned another
// service's certificate and secret keeps working on that service's old port.
// Without them the listener uses the main certificate and secret.
function withListenerCredentials(listener, env) {
  const certDir = env[`CERT_DIR_${listener.port}`] ? resolve(env[`CERT_DIR_${listener.port}`]) : null;
  return {
    ...listener,
    secret: env[`AGENT_SECRET_${listener.port}`] || null,
    tlsKey: certDir ? join(certDir, "agent-key.pem") : null,
    tlsCert: certDir ? join(certDir, "agent-cert.pem") : null,
  };
}

function splitList(raw) {
  return String(raw ?? "").split(",").map((value) => value.trim()).filter(Boolean);
}

function toPort(raw, fallback) {
  const value = Number.parseInt(String(raw ?? ""), 10);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback;
}

function toPositiveInt(raw, fallback) {
  const value = Number.parseInt(String(raw ?? ""), 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
