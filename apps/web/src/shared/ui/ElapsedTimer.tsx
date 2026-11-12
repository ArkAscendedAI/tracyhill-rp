import { useEffect, useState } from "react";

/** Whole seconds from `start` to `now` (milliseconds), never below zero, as when the server's clock runs a little ahead. */
export function elapsedSeconds(start: number, now: number): number {
  return Math.max(0, Math.floor((now - start) / 1000));
}

/**
 * The seconds a wait has taken, ticking once per second while mounted: from `since` (an ISO time, such as a job's start
 * on the server, so a wait shown again after a reload keeps its time) when given, otherwise from the mount. It reads the
 * clock at each tick, so a throttled background tab still shows the real time. Self-contained so the per-second
 * re-render stays inside this tiny component.
 */
export function ElapsedTimer({ since }: { since?: string | null }) {
  const [start] = useState(() => {
    const at = since ? Date.parse(since) : Number.NaN;
    return Number.isFinite(at) ? at : Date.now();
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="msg-waiting-elapsed">{elapsedSeconds(start, now)}s</span>;
}
