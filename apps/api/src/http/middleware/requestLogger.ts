import type { RequestHandler, Response } from "express";
import type { Logger } from "pino";

import { childLogger, requestIdHeader } from "@tracyhill-rp/logging";

import { createId } from "../../lib/ids";

// An invite link carries its secret token in the path (the web page /invite/<token> and the API's
// /api/auth/invites/<token>). Logs keep the route and drop the token, so whoever reads the logs cannot redeem an open
// invite.
const TOKEN_IN_PATH = /^(\/invite\/|\/api\/auth\/invites\/)[^/]+/;

/** A request path as the logs record it: secret tokens replaced. */
export function loggedPath(path: string): string {
  return path.replace(TOKEN_IN_PATH, "$1[token]");
}

// A client's x-request-id is kept when it is a short plain token (the web and Android clients send UUIDs). Anything
// else is replaced by a fresh id, so the logs and the audit rows never carry text a client made up.
const PLAIN_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

interface RequestEnd {
  end: (fields?: { clientClosed?: true }) => void;
  closed: boolean;
  outlivesClient: boolean;
  workEnded: boolean;
}

const requestEnds = new WeakMap<Response, RequestEnd>();

export function createRequestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const supplied = req.header(requestIdHeader);
    const requestId = supplied !== undefined && PLAIN_REQUEST_ID.test(supplied) ? supplied : createId();
    // Later readers of the header (the chat Stop key, the audit context) see the id the log carries.
    req.headers[requestIdHeader] = requestId;
    const startedAt = Date.now();
    res.setHeader(requestIdHeader, requestId);
    const reqLogger = childLogger(logger, { requestId, method: req.method, path: loggedPath(req.path) });
    (req as typeof req & { logger?: typeof reqLogger }).logger = reqLogger;
    reqLogger.info("request started");
    // Every start line gets one end line, so a reader of the log can tell which requests are still running. A client
    // that hangs up before the response finishes ends the request at the hang-up ("finish" never fires then), unless
    // its handler works on without the client (`requestOutlivesClient`), which ends it when the work stops.
    let ended = false;
    const end = (fields: { clientClosed?: true } = {}) => {
      if (ended) return;
      ended = true;
      reqLogger.info({ statusCode: res.statusCode, durationMs: Date.now() - startedAt, ...fields }, "request completed");
    };
    const state: RequestEnd = { end, closed: false, outlivesClient: false, workEnded: false };
    requestEnds.set(res, state);
    res.on("finish", () => { end(); });
    res.on("close", () => {
      state.closed = true;
      if (!res.writableFinished && (!state.outlivesClient || state.workEnded)) end({ clientClosed: true });
    });
    next();
  };
}

/** For a handler whose work goes on after its client hangs up (a chat stream still finishes and saves its reply): its
 *  "request completed" line waits for the work instead of the hang-up. Call the returned function once the work has
 *  stopped; it writes the line only when the client is already gone, since a finished response writes its own. */
export function requestOutlivesClient(res: Response): () => void {
  const state = requestEnds.get(res);
  if (state === undefined) return () => {};
  state.outlivesClient = true;
  return () => {
    state.workEnded = true;
    if (state.closed && !res.writableFinished) state.end({ clientClosed: true });
  };
}
