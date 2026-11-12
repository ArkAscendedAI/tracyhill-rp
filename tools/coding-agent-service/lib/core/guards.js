// Process-level guards. The handler-level boundaries in each engine catch what
// their child processes can throw at us; these catch what escapes everything
// else (a timer, a stream callback, a rejected promise nobody awaited) and
// decide whether continuing is safe.
//
// "Safe" means the error is environmental — an errno-style I/O failure
// (ENOSPC, EACCES, EIO, EMFILE, EPIPE, ECONNRESET …) or an httpError value —
// raised by a leaf operation whose callers are idempotent per event: the Codex
// replay-log index advances only after a successful append, manifest and
// snapshot files are written tmp-then-rename, uploads are UUID-named. Nothing
// is half-applied, so logging and continuing loses at most that one event. A
// programming error (TypeError, RangeError, ReferenceError — anything without
// an errno or status) means the process state is unknown: exit 1 and let
// systemd restart the service (boot recovery closes interrupted turns). More
// than `budget` continues within `windowMs` also exits — a persistently
// failing environment is better served by a restart than by a silent spin.
//
// `exitOnProgrammingError` is false for an instance that hosts only the Claude
// Code engine: that engine has always logged and continued, keeping its other
// sessions alive, and its sessions recover from their event logs either way.
//
// Unhandled rejections are logged and never fatal: an un-awaited promise has no
// synchronous state mid-flight. Engines may add a handler of their own
// (`onRejection`), e.g. to close sessions an SDK crash left stuck.
export function installProcessGuards({
  target = process,
  log = (line) => console.error(line),
  exit = (code) => process.exit(code),
  budget = 20,
  windowMs = 60_000,
  now = Date.now,
  exitOnProgrammingError = true,
  onRejection = [],
} = {}) {
  const continued = [];
  target.on("unhandledRejection", (reason) => {
    log(`[guard] unhandled rejection: ${describeError(reason)}`);
    for (const handler of onRejection) {
      try { handler(reason); } catch (error) { log(`[guard] rejection handler failed: ${describeError(error)}`); }
    }
  });
  target.on("uncaughtException", (error, origin) => {
    log(`[guard] uncaught exception (${origin ?? "uncaughtException"}): ${describeError(error)}`);
    if (!exitOnProgrammingError) {
      log("[guard] continuing: this instance keeps running after uncaught exceptions");
      return;
    }
    if (!isEnvironmentalError(error)) {
      log("[guard] not an environmental error — exiting so systemd restarts the service from a known state");
      exit(1);
      return;
    }
    const at = now();
    continued.push(at);
    while (continued.length && at - continued[0] > windowMs) continued.shift();
    if (continued.length > budget) {
      log(`[guard] ${continued.length} uncaught exceptions within ${windowMs} ms — exiting so systemd restarts the service`);
      exit(1);
      return;
    }
    log("[guard] continuing: environmental error from an idempotent leaf operation");
  });
}

// errno codes (ENOSPC, EACCES, EPIPE …), Node stream/socket lifecycle codes and
// httpError values. Node's other ERR_* codes (ERR_INVALID_ARG_TYPE and friends)
// are programming errors and stay fatal.
export function isEnvironmentalError(error) {
  if (!error || typeof error !== "object") return false;
  if (Number.isInteger(error.statusCode)) return true;
  const code = typeof error.code === "string" ? error.code : "";
  return /^E[A-Z0-9]+$/.test(code) || code.startsWith("ERR_STREAM_") || code.startsWith("ERR_SOCKET_");
}

export function describeError(error) { return error instanceof Error ? error.stack || error.message : String(error); }
