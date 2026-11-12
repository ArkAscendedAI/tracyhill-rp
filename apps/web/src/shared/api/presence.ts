/**
 * Whether the person is at the app, for the server's daily sign-out. A request sent while the page is hidden, or after
 * IDLE_AFTER_MS without keyboard, pointer, wheel, touch or scroll input, carries PRESENCE_HEADER: "away", and the
 * server then leaves the session's expiry where it is, so a tab left open overnight still signs out at the sign-out
 * hour. Every other request moves the expiry on, as before.
 */
export const PRESENCE_HEADER = "x-rp-presence";
export const IDLE_AFTER_MS = 30 * 60_000;

const INPUT_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"] as const;

let lastInputAt = Date.now();
let listening = false;

function noteInput() {
  lastInputAt = Date.now();
}

/** Starts listening for input once, in a browser; the first request starts it, so nothing has to call it at boot. */
function listenForInput() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  for (const type of INPUT_EVENTS) window.addEventListener(type, noteInput, { capture: true, passive: true });
}

/** True when the page is hidden or no input came for IDLE_AFTER_MS. */
export function isAway(now: number = Date.now(), visibility: string | undefined = typeof document === "undefined" ? undefined : document.visibilityState): boolean {
  return visibility === "hidden" || now - lastInputAt >= IDLE_AFTER_MS;
}

/** The header a request carries for the person's presence: none while they are at the app. */
export function presenceHeaders(): Record<string, string> {
  listenForInput();
  return isAway() ? { [PRESENCE_HEADER]: "away" } : {};
}

/** For tests: set when the last input came. */
export function setLastInputAtForTests(at: number) {
  lastInputAt = at;
}
