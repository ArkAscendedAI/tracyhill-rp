import { createHash } from "crypto";
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync, lstatSync, realpathSync, mkdirSync, unlinkSync } from "fs";
import { join, dirname, isAbsolute, normalize, resolve, basename, relative } from "path";

import { DEFAULT_CWD, MEMORY_ROOTS, UPLOAD_DIRS } from "../config.js";
import { readBody } from "../guards.js";

// ── Uploads cleanup ──
// A sent upload is deleted when the query that used it ends, so a file still
// here is one a draft holds (or a running query uses): kept for a day.
export const UPLOAD_UNSENT_TTL_MS = 24 * 3600 * 1000;
export const UPLOAD_UNSENT_TTL_HOURS = UPLOAD_UNSENT_TTL_MS / 3600000;

export function cleanUploads() {
  const now = Date.now();
  for (const dir of Object.values(UPLOAD_DIRS)) {
    try {
      for (const f of readdirSync(dir)) {
        const fp = join(dir, f);
        try { if (now - statSync(fp).mtimeMs > UPLOAD_UNSENT_TTL_MS) unlinkSync(fp); } catch {}
      }
    } catch {}
  }
}

export async function handleUpload(req, res, panel = "claude-code") {
  const body = await readBody(req);
  const { name, data } = body;
  if (!name || !data) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "name and data required" })); return; }
  const safeName = `${Date.now()}-${name.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
  const filePath = join(UPLOAD_DIRS[panel] || UPLOAD_DIRS["claude-code"], safeName);
  writeFileSync(filePath, Buffer.from(data, "base64"));
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ path: filePath, name: safeName }));
}
export function handleFsTree(req, res) {
  const url = new URL(req.url, "https://localhost");
  const raw = url.searchParams.get("path") || DEFAULT_CWD;
  const abs = isAbsolute(raw) ? normalize(raw) : resolve(DEFAULT_CWD, raw);
  const allowed = [DEFAULT_CWD, "/tmp"];
  if (!allowed.some(root => abs === root || abs.startsWith(root + "/"))) { res.writeHead(403, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "path not allowed" })); return; }
  try {
    const entries = readdirSync(abs, { withFileTypes: true })
      .filter(e => !e.name.startsWith("."))
      .map(e => ({ name: e.name, path: join(abs, e.name), kind: e.isDirectory() ? "dir" : "file" }))
      .sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1)
      .slice(0, 500);
    res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ path: abs, entries }));
  } catch (e) {
    res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: e.message }));
  }
}

// The real path of p with every link resolved; for a path that does not exist
// yet, the real path of its nearest existing folder joined with the rest. Null
// when a part exists but cannot be resolved (a dangling link).
function realPathOf(p) {
  let cur = resolve(p);
  const rest = [];
  for (;;) {
    try { return join(realpathSync(cur), ...rest.reverse()); }
    catch {
      try { lstatSync(cur); return null; } catch {}
      const parent = dirname(cur);
      if (parent === cur) return null;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

const underRoot = (p, root) => p === root || p.startsWith(root + "/");

// Allowed when the path names a place under a memory root and, with every link
// resolved, still lands under one, so a link cannot lead out of the roots.
function isAllowedMemoryPath(abs) {
  const n = normalize(abs);
  if (!MEMORY_ROOTS.some((root) => underRoot(n, root.replace(/\/$/, "")))) return false;
  const real = realPathOf(n);
  if (!real) return false;
  return MEMORY_ROOTS.some((root) => { const r = realPathOf(root); return r !== null && underRoot(real, r); });
}
export async function handleMemoryList(req, res) {
  try {
    const out = [];
    const visit = (dir, depth) => {
      if (depth > 3) return;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith(".") && !e.name.startsWith(".claude")) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) visit(p, depth + 1);
        else if (e.name === "CLAUDE.md" || e.name === "MEMORY.md" || e.name.endsWith(".md") && dir.includes("memory")) {
          try {
            if (e.isSymbolicLink() && !isAllowedMemoryPath(p)) continue; // a link out of the roots is not offered
            const st = statSync(p);
            if (!st.isFile()) continue;
            const size = st.size;
            out.push({ path: p, name: e.name, size, cwd: relative(DEFAULT_CWD, p) });
          } catch {}
        }
      }
    };
    for (const root of MEMORY_ROOTS) {
      try {
        const st = statSync(root);
        if (st.isFile()) out.push({ path: root, name: basename(root), size: st.size });
        else visit(root, 0);
      } catch {}
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ files: out.slice(0, 500) }));
  } catch (e) {
    res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: e.message }));
  }
}
export async function handleMemoryRead(req, res) {
  const url = new URL(req.url, "https://localhost");
  const p = url.searchParams.get("path") || "";
  if (!p || !isAbsolute(p) || !isAllowedMemoryPath(p)) { res.writeHead(403, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "path not allowed" })); return; }
  try {
    const bytes = readFileSync(p);
    const mtimeMs = statSync(p).mtimeMs;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ path: p, content: bytes.toString("utf8"), sha256: sha256Of(bytes), mtimeMs }));
  } catch (e) {
    res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: e.message }));
  }
}
export async function handleMemoryWrite(req, res) {
  const body = await readBody(req);
  const { path: p, content } = body;
  if (!p || typeof content !== "string" || !isAbsolute(p) || !isAllowedMemoryPath(p)) { res.writeHead(403, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "path not allowed" })); return; }
  try {
    // With baseSha256 (the hash its read returned), a save over a file that has
    // changed since, or gone, is refused with the file's current state.
    if (typeof body.baseSha256 === "string") {
      const current = existsSync(p) ? readFileSync(p) : null;
      const currentSha = current ? sha256Of(current) : null;
      if (currentSha !== body.baseSha256) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "This file changed since you opened it.", sha256: currentSha, ...(current ? { content: current.toString("utf8") } : {}) }));
        return;
      }
    }
    mkdirSync(dirname(p), { recursive: true });
    const bytes = Buffer.from(content, "utf8");
    writeFileSync(p, bytes);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: p, size: bytes.length, sha256: sha256Of(bytes), mtimeMs: statSync(p).mtimeMs }));
  } catch (e) {
    res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: e.message }));
  }
}
