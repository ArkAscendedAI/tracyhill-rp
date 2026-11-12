import { readJsonBody } from "../../core/http.js";
import { SETTINGS } from "../../core/settings.js";
import { activeQueries } from "./state.js";

// SDK background errors reach the process as unhandled rejections, which the
// core guards log (lib/core/guards.js); this handler is the engine's own part.
//
// Two distinct error shapes show up here:
//
// 1. "Query closed before response received" — a BENIGN cleanup-phase race
//    (verified still present in SDK 0.3.x): performCleanup() rejects in-flight
//    control responses when the transport closes at the end of a normal query.
//    Just log it; the normal completion flow wins.
//
// 2. "Claude Code returned an error result" — a LEGIT crash signal from the
//    CLI subprocess. Force-closes the affected session to free clients.
export function handleSdkRejection(reason) {
  const msg = reason?.message || "";
  if (msg.includes("Claude Code returned an error result")) {
    for (const [key, session] of activeQueries) {
      if (session.status !== "running") continue;
      if (Date.now() - session.lastEventAt > 30000) continue;
      console.error(`[agent] force-closing stuck session ${key} after SDK crash`);
      session.status = "error";
      session.error = msg;
      if (session.pushEventRef) {
        session.pushEventRef("error", { message: msg });
        session.pushEventRef("done", { status: "error", sessionId: session.resolvedSessionId });
      }
      for (const sub of session.subscribers) { try { sub.end(); } catch {} }
      session.subscribers.clear();
    }
  }
}

// The request's JSON body, bounded by the service's MAX_BODY_BYTES: a larger
// body is refused with 413 and one that does not parse with 400 (the core
// router answers both); an empty body reads as {}.
export function readBody(req) {
  return readJsonBody(req, SETTINGS.maxBodyBytes);
}

export function sseWrite(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }

export function json(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
