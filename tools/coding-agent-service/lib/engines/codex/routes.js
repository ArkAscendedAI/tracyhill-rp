import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { httpError, parseAfter, readJsonBody, sendJson } from "../../core/http.js";
import { SETTINGS } from "../../core/settings.js";
import { UPLOAD_DIR, safeId } from "./config.js";
import { UPLOAD_CONSUMED_TTL_MS, UPLOAD_DRAFT_TTL_MS } from "./panelService.js";

// The Codex panel's routes, relative to the panel: /status, /sessions,
// /sessions/<id>/stream … The router passes the panel-relative path; the query
// string stays on `url`.

export async function routeCodex(service, composer, req, res, url, path, maxBodyBytes = SETTINGS.maxBodyBytes) {
  const readBody = (request) => readJsonBody(request, maxBodyBytes);
  const parts = path.split("/").filter(Boolean);

  if (req.method === "GET" && path === "/status") return sendJson(res, 200, await service.getStatus());
  if (req.method === "POST" && path === "/composer/messages") {
    if (!composer) throw httpError(503, "CodexBridge Composer is unavailable");
    return streamComposer(composer, req, res, maxBodyBytes);
  }
  if (req.method === "POST" && path === "/upload") return sendJson(res, 200, await handleUpload(req, UPLOAD_DIR, maxBodyBytes));
  if (req.method === "GET" && path === "/sessions") return sendJson(res, 200, await service.listSessions());
  if (req.method === "POST" && path === "/sessions") return sendJson(res, 200, await service.startTurn(await readBody(req)));
  if (req.method === "GET" && path === "/fs/search") return sendJson(res, 200, await service.searchFiles(url.searchParams.get("workspaceId"), url.searchParams.get("q")));
  if (req.method === "GET" && path === "/skills") return sendJson(res, 200, await service.listSkills(url.searchParams.get("sessionId")));
  if (req.method === "GET" && path === "/mcp") return sendJson(res, 200, await service.listMcp(url.searchParams.get("sessionId")));
  if (req.method === "GET" && path === "/doctor") return sendJson(res, 200, await service.getDoctor(url.searchParams.get("sessionId")));

  if (parts[0] !== "sessions" || !safeId(parts[1])) throw httpError(404, "Not found");
  const sessionId = parts[1];
  const action = parts[2] || "";

  if (req.method === "GET" && !action) return sendJson(res, 200, await service.getSession(sessionId, {
    turnLimit: url.searchParams.get("turnLimit"),
    descendantTurnLimit: url.searchParams.get("descendantTurnLimit"),
  }));
  if (req.method === "PATCH" && !action) return sendJson(res, 200, await service.patchSession(sessionId, await readBody(req)));
  if (req.method === "DELETE" && !action) return sendJson(res, 200, await service.deleteSession(sessionId));
  if (req.method === "GET" && action === "status") return sendJson(res, 200, service.getSessionStatus(sessionId));
  if (req.method === "GET" && action === "stream") {
    const lastEventId = Array.isArray(req.headers["last-event-id"]) ? req.headers["last-event-id"][0] : req.headers["last-event-id"];
    return streamSession(service, req, res, sessionId, parseAfter(url.searchParams.get("after") ?? lastEventId));
  }
  if (req.method === "GET" && action === "export") {
    const exported = await service.exportSession(sessionId);
    res.writeHead(200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${exported.filename.replace(/[\r\n"]/g, "")}"`,
    });
    res.end(exported.content);
    return;
  }
  if (req.method === "POST" && action === "steer") return sendJson(res, 200, await service.steer(sessionId, await readBody(req)));
  if (req.method === "POST" && action === "settings") return sendJson(res, 200, await service.updateSettings(sessionId, await readBody(req)));
  if (req.method === "POST" && action === "interrupt") return sendJson(res, 200, await service.interrupt(sessionId));
  if (req.method === "POST" && action === "compact") return sendJson(res, 200, await service.compact(sessionId));
  if (req.method === "POST" && action === "fork") return sendJson(res, 200, await service.fork(sessionId, await readBody(req)));
  if (req.method === "POST" && action === "review") return sendJson(res, 200, await service.review(sessionId, (await readBody(req)).target));
  if (req.method === "POST" && action === "shell") {
    const body = await readBody(req);
    if (!String(body.command || "").trim()) throw httpError(400, "Command required");
    return sendJson(res, 200, await service.runShell(sessionId, String(body.command)));
  }
  if (req.method === "POST" && action === "answer") {
    const body = await readBody(req);
    return sendJson(res, 200, await service.answer(sessionId, body.requestId, body.answers || {}));
  }
  if (req.method === "POST" && action === "archive") return sendJson(res, 200, await service.archive(sessionId));
  if (req.method === "POST" && action === "unarchive") return sendJson(res, 200, await service.unarchive(sessionId));
  throw httpError(404, "Not found");
}

async function streamComposer(composer, req, res, maxBodyBytes) {
  const payload = await readJsonBody(req, maxBodyBytes);
  const controller = new AbortController();
  let settled = false;
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-store",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const write = (event, data) => { if (!settled) try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
  const keepalive = setInterval(() => { if (!settled) try { res.write(`: keepalive ${Date.now()}\n\n`); } catch {} }, 10_000);
  keepalive.unref();
  res.once("close", () => { if (!settled) controller.abort(); });
  try {
    await composer.stream(payload, {
      onStart: () => write("start", { model: payload.model }),
      onDelta: (delta) => write("text_delta", { delta }),
      // The model answered again after a dropped stream: the text sent so far is not part of the reply.
      onReset: () => write("text_reset", {}),
      onThinkingDelta: (delta) => write("thinking_delta", { delta }),
      onComplete: (result) => write("done", result),
    }, controller.signal);
  } catch (error) {
    write("error", { error: error instanceof Error ? error.message : "CodexBridge generation failed" });
  } finally {
    settled = true;
    clearInterval(keepalive);
    try { res.end(); } catch {}
  }
}

// Replay applies backpressure (awaited drain) so a slow client throttles the
// file read; live events never buffer past the high-water mark — the stream
// drops instead and the client reconnects from its cursor.
const SSE_HIGH_WATER_BYTES = 8 * 1024 * 1024;

// Exported for the node:test suite (never started there — the fakes stand in
// for req/res/service).
export async function streamSession(service, req, res, sessionId, after) {
  service.getSessionStatus(sessionId); // 404s before headers are committed
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-store",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  let closed = false;
  let unsubscribe = null;
  // Aborted on disconnect so an in-flight drain wait settles (see the drain race below).
  const gone = new AbortController();
  const keepalive = setInterval(() => { if (!closed) try { res.write(`: keepalive ${Date.now()}\n\n`); } catch {} }, 10_000);
  keepalive.unref();
  const onClose = () => {
    closed = true;
    clearInterval(keepalive);
    gone.abort();
    if (unsubscribe) unsubscribe();
  };
  req.on("close", onClose);
  res.on("close", onClose);
  // Returns false once the client is gone so PanelService.subscribe stops the
  // replay instead of reading the rest of the log into a dead socket.
  const write = async (event) => {
    if (closed) return false;
    if (res.writableLength > SSE_HIGH_WATER_BYTES) {
      try { res.destroy(); } catch {}
      return false;
    }
    let ok = true;
    try { ok = res.write(`id: ${event.idx}\nevent: codex_event\ndata: ${JSON.stringify(event)}\n\n`); } catch { return false; }
    if (!ok) {
      // Race the drain against the disconnect: a client that leaves under
      // backpressure emits `close` but never `drain`, and the un-raced await
      // pinned the replay generator, the live subscription and an unbounded
      // buffer for the life of the process.
      try { await once(res, "drain", { signal: gone.signal }); } catch { return false; }
    }
    return !closed;
  };
  try {
    unsubscribe = await service.subscribe(sessionId, after, write, { onError: () => { onClose(); res.destroy(); } });
    if (closed) unsubscribe();
  } catch (error) {
    // A replay that throws (a rejected .snapshots.json, an fs error mid-file)
    // used to end the client's stream with a clean EOF and no trace anywhere:
    // the web reconnected with backoff forever and nothing reached the journal
    // or /v2/status. Log it, remember it as a
    // status warning, and end with an error frame the web surfaces as a
    // stream error before it reconnects from its cursor (Android ignores
    // frames whose event name is not codex_event).
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[stream] replay failed for ${sessionId} (after=${after}): ${error instanceof Error ? error.stack || error.message : message}`);
    if (typeof service.recordWarning === "function") service.recordWarning(`Codex replay failed for ${sessionId}: ${message}`);
    if (!closed) {
      try { res.write(`event: error\ndata: ${JSON.stringify({ error: `Codex replay failed: ${message}`, sessionId, source: "codex-sidecar" })}\n\n`); } catch {}
      try { res.end(); } catch {}
      onClose();
    }
  }
}

export async function handleUpload(req, uploadDir = UPLOAD_DIR, maxBodyBytes = SETTINGS.maxBodyBytes) {
  const body = await readJsonBody(req, maxBodyBytes);
  if (!body.name || !body.data) throw httpError(400, "name and data required");
  const safeName = `${randomUUID()}-${String(body.name).replace(/[^a-zA-Z0-9._-]/g, "_").slice(-180)}`;
  const data = Buffer.from(String(body.data), "base64");
  if (!data.length) throw httpError(400, "Empty upload");
  if (data.length > 20 * 1024 * 1024) throw httpError(413, "Upload exceeds 20 MB");
  const path = join(uploadDir, safeName);
  writeFileSync(path, data, { mode: 0o600, flag: "wx" });
  return { path, name: safeName, size: data.length };
}

// Upload retention: a file a turn/steer consumed is removed
// UPLOAD_CONSUMED_TTL_MS after that use; a never-sent one (a draft's) lives
// UPLOAD_DRAFT_TTL_MS from its upload time. After a restart the consumption
// map is empty, so everything falls under the longer draft rule — the safe
// side. Exported for the node:test suite.
export function cleanUploads(uploadDir = UPLOAD_DIR, { now = Date.now(), consumedAt = () => null } = {}) {
  let removed = 0;
  try {
    for (const name of readdirSync(uploadDir)) {
      const path = join(uploadDir, name);
      try {
        if (!existsSync(path)) continue;
        const stat = statSync(path);
        if (!stat.isFile()) continue;
        const consumed = consumedAt(path);
        const expiresAt = typeof consumed === "number" ? consumed + UPLOAD_CONSUMED_TTL_MS : stat.mtimeMs + UPLOAD_DRAFT_TTL_MS;
        if (now >= expiresAt) { unlinkSync(path); removed += 1; }
      } catch {}
    }
  } catch {}
  return removed;
}
