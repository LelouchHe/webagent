import * as api from "./api.ts";
import { log } from "./log.ts";

const TIMEOUT_MS = 2_000;
const clog = log.scope("sse");

export class SyncLivenessProbe {
  private active: {
    owner: object;
    probeId: string;
    sentAt: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private readonly send: (probeId: string) => void;

  constructor(send: (probeId: string) => void) {
    this.send = send;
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
    this.active = { owner, probeId, sentAt: Date.now(), timer };
    clog.debug("liveness probe sent", { probeId });
    this.send(probeId);
  }

  acknowledge(owner: object, probeId: string): void {
    if (this.active?.owner !== owner || this.active.probeId !== probeId) {
      return;
    }
    clog.debug("liveness probe acked", {
      probeId,
      rttMs: Date.now() - this.active.sentAt,
    });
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
