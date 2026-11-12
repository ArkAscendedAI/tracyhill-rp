import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import { dataDirFor, uploadDirFor } from "../../core/settings.js";

// The Codex engine's own settings. The ones every panel shares (port, secret,
// allowed addresses, TLS, the data folder, the body limit) are in
// lib/core/settings.js.

const DATA_DIR = dataDirFor("codex");
export const EVENTS_DIR = join(DATA_DIR, "events");
export const UPLOAD_DIR = uploadDirFor("codex");
// The composer's working folder, under the instance's own data folder unless set: a fixed path in /tmp would be
// shared by every user on the host, and the first user to create it would own it.
export const COMPOSER_DIR = process.env.COMPOSER_DIR || join(DATA_DIR, "composer");
export const PANEL_MANIFEST = join(DATA_DIR, "panel-sessions.json");
// The session archive of the service's first, exec-wrapper version: only its
// count is still served (`legacySessionCount` on the status, read by the web
// and Android clients); nothing else writes or reads it.
export const LEGACY_MANIFEST = join(DATA_DIR, "sessions.json");
export const CODEX_BIN = process.env.CODEX_BIN || "codex";
export const EVENTS_RETENTION_DAYS = Number.parseInt(process.env.EVENTS_RETENTION_DAYS || "30", 10);
export const EVENTS_MAX_MB = Number.parseInt(process.env.EVENTS_MAX_MB || "500", 10);
// getSession liveEvents tail budget — an unbounded active turn once shipped
// hundreds of MB in a single JSON body.
export const LIVE_EVENTS_MAX_BYTES = Number.parseInt(process.env.LIVE_EVENTS_MAX_MB || "4", 10) * 1024 * 1024;
// Logs above this size get one streaming compaction at boot (legacy pre-stub
// diff snapshots) before any replay can stream them.
export const BOOT_COMPACT_MIN_BYTES = Number.parseInt(process.env.BOOT_COMPACT_MIN_MB || "8", 10) * 1024 * 1024;

for (const dir of [EVENTS_DIR, COMPOSER_DIR]) if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

const WORKSPACES = discoverWorkspaces(process.env.WORKSPACES_JSON);

function discoverWorkspaces(raw) {
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return normalizeWorkspaces(parsed);
    } catch (error) {
      console.error(`[config] invalid WORKSPACES_JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const home = homedir();
  const result = { home: { id: "home", name: "Home", cwd: home } };
  const projects = join(home, "projects");
  if (!existsSync(projects)) return result;
  for (const name of readdirSync(projects).sort((a, b) => a.localeCompare(b))) {
    const cwd = join(projects, name);
    try {
      if (!statSync(cwd).isDirectory()) continue;
      const id = slug(name);
      result[id] = { id, name: humanize(name), cwd };
    } catch {}
  }
  return result;
}

function normalizeWorkspaces(value) {
  const result = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!raw || typeof raw !== "object" || typeof raw.cwd !== "string") continue;
    const id = typeof raw.id === "string" && raw.id ? raw.id : slug(key);
    result[id] = { id, name: typeof raw.name === "string" && raw.name ? raw.name : humanize(key), cwd: resolve(raw.cwd) };
  }
  return Object.keys(result).length ? result : { home: { id: "home", name: "Home", cwd: homedir() } };
}

function slug(value) { return value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || basename(value); }
function humanize(value) {
  if (value === "tracyhill-rp") return "TracyHill RP";
  return value.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function workspaceById(id) { return id && WORKSPACES[id] ? WORKSPACES[id] : null; }
export function listWorkspaces() { return Object.values(WORKSPACES); }
export function safeId(id) { return typeof id === "string" && /^[a-zA-Z0-9._-]{1,160}$/.test(id); }
