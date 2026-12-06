import { addSystem } from "./render.ts";
import { dom, state } from "./state.ts";
import * as api from "./api.ts";
import { getLogLevel, log } from "./log.ts";

const TIMEOUT_MS = 2_000;
const clog = log.scope("sse");

export class SyncLivenessProbe {
  private active: {
    owner: object;
    probeId: string;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private lossNoticed = false;
  private readonly send: (probeId: string) => void;

  constructor(send: (probeId: string) => void) {
    this.send = send;
  }

  reset(): void {
    this.cancel();
    this.lossNoticed = false;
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
    const wouldLoseState =
      dom.input.value.length > 0 ||
      state.pendingAttachments.length > 0 ||
      state.sentMessageOpId !== null ||
      state.taskSwitchGen > 0;
    if (!wouldLoseState) {
      clog.warn("sync worker connection lost; reloading page");
      location.reload();
      return;
    }
    if (this.lossNoticed) return;
    this.lossNoticed = true;
    clog.warn("sync worker connection lost; refresh required");
    const logLevel = getLogLevel();
    if (logLevel === "debug" || logLevel === "info" || logLevel === "warn") {
      return;
    }
    addSystem(
      "warn: sync worker connection is lost. Refresh the page to reconnect.",
    );
  }

  reinstateNoticeAfterReset(): void {
    queueMicrotask(() => {
      this.reinstateNotice();
    });
  }

  private reinstateNotice(): void {
    if (!this.lossNoticed) return;
    const text = dom.messages.textContent;
    if (/sync worker connection (?:is )?lost/i.test(text)) return;
    addSystem(
      "warn: sync worker connection is lost. Refresh the page to reconnect.",
    );
  }
}
