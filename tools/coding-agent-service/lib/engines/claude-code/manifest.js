import { readFileSync, writeFileSync, renameSync } from "fs";
import { MANIFEST } from "./config.js";

export function loadManifest() { try { return JSON.parse(readFileSync(MANIFEST, "utf8")); } catch { return {}; } }
export function saveManifest(data) { const tmp = MANIFEST + ".tmp"; writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8"); renameSync(tmp, MANIFEST); }
export function updateManifest(sessionId, info) { const m = loadManifest(); m[sessionId] = { ...m[sessionId], ...info, updatedAt: new Date().toISOString() }; saveManifest(m); }
export function patchManifest(sessionId, patch) { const m = loadManifest(); if (!m[sessionId]) return false; m[sessionId] = { ...m[sessionId], ...patch, updatedAt: new Date().toISOString() }; saveManifest(m); return true; }
