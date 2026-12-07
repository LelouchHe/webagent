// Diagnostics for sync recovery on resume: page lifecycle events and
// SyncHub reports. Log-only; nothing here changes sync behavior.

import { log } from "./log.ts";

const clog = log.scope("sse");

export function logHubDiag(
  event: string,
  data?: Record<string, unknown>,
): void {
  clog.debug(`hub ${event}`, data);
}

document.addEventListener("visibilitychange", () => {
  clog.debug("page visibility", { hidden: document.hidden });
});
window.addEventListener("pagehide", (event: PageTransitionEvent) => {
  clog.debug("page hide", { persisted: event.persisted });
});
window.addEventListener("pageshow", (event: PageTransitionEvent) => {
  clog.debug("page show", { persisted: event.persisted });
});
