import * as api from "./api.ts";
import { log } from "./log.ts";

const TIMEOUT_MS = 2_000;
const clog = log.scope("sse");

export class SyncLivenessProbe {
  private active: {
    owner: object;
    probeId: string;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private readonly send: (probeId: string) => void;

  constructor(send: (probeId: string) => void) {
    this.send = send;
  }

  reset(): void {
    this.cancel();
  }

  start(owner: object): void {
    if (document.hidden) return;
    this.cancel();
    const probeId = api.newOpId();
    const timer = setTimeout(() => {
      if (
        this.active?.owner !== owner ||
        this.active.probeId !== probeId ||
        document.hidden
      ) {
        return;
      }
      this.active = null;
      this.onTimeout();
    }, TIMEOUT_MS);
    this.active = { owner, probeId, timer };
    this.send(probeId);
  }

  acknowledge(owner: object, probeId: string): void {
    if (this.active?.owner !== owner || this.active.probeId !== probeId) {
      return;
    }
    this.cancel();
  }

  cancel(): void {
    if (!this.active) return;
    clearTimeout(this.active.timer);
    this.active = null;
  }

  private onTimeout(): void {
    clog.warn("sync worker connection lost; reloading page");
    location.reload();
  }
}
