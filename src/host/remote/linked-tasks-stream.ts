import { log } from "../../log.ts";
import {
  STREAM_STALL_TIMEOUT_MS,
  StreamSupervisor,
  type StreamAttempt,
  type StreamClock,
} from "../../shared/stream-supervisor.ts";
import { readSseFrames } from "../../shared/sync/index.ts";
import { HostConnection } from "./connection.ts";
import { retryDelay } from "./state.ts";

const rlog = log.scope("host-linked-tasks");

export interface LinkedTasksStreamOptions {
  host: string;
  openStream(signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  /** Called on every successful handshake (initial and reconnect). */
  onConnected(): void;
  onFrame(root: string, frame: Record<string, unknown>): void;
  onResync(root: string): void;
  onFailure?: (reason: ReturnType<typeof HostConnection.failureReason>) => void;
  retryDelay?: (failures: number) => number;
  handshakeTimeoutMs?: number;
  stallTimeoutMs?: number | null;
  clock?: Partial<StreamClock>;
}

/**
 * Single persistent `GET /api/v1/events/stream?source=linked-tasks` consumer
 * for one configured peer host. Dispatches incoming task frames and `resync`
 * signals by their outer `root` mount point.
 */
export class LinkedTasksStream {
  private readonly options: LinkedTasksStreamOptions;
  private readonly supervisor: StreamSupervisor;

  constructor(options: LinkedTasksStreamOptions) {
    this.options = options;
    this.supervisor = new StreamSupervisor({
      run: (attempt) => this.run(attempt),
      retryDelay: (failures) => (options.retryDelay ?? retryDelay)(failures),
      handshakeTimeoutMs: options.handshakeTimeoutMs ?? STREAM_STALL_TIMEOUT_MS,
      stallTimeoutMs: options.stallTimeoutMs,
      onFailure: ({ kind, error }) => {
        const reason =
          kind === "stalled" ? "network" : HostConnection.failureReason(error);
        rlog.warn("linked-tasks stream fault", {
          host: options.host,
          kind,
          reason,
        });
        options.onFailure?.(reason);
      },
      clock: options.clock,
    });
  }

  start(): void {
    this.supervisor.start();
  }

  stop(): void {
    this.supervisor.stop();
  }

  private async run(attempt: StreamAttempt): Promise<void> {
    this.supervisor.beginHandshake(attempt);
    const body = await this.options.openStream(attempt.signal);
    if (!attempt.isCurrent()) {
      await body.cancel().catch(() => undefined);
      return;
    }
    let connected = false;
    for await (const { event, data } of readSseFrames(body, attempt.signal)) {
      if (!attempt.isCurrent()) return;
      if (event === "heartbeat") {
        if (connected) this.supervisor.noteActivity(attempt);
        continue;
      }
      if ((event !== undefined && event !== "message") || !data) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data) as unknown;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      const frame = parsed as Record<string, unknown>;
      if (!connected) {
        if (
          frame.type === "connected" &&
          typeof frame.clientId === "string" &&
          !("agent" in frame)
        ) {
          connected = true;
          this.supervisor.connected(attempt);
          this.options.onConnected();
        }
        continue;
      }
      this.supervisor.noteActivity(attempt);
      const root = frame.root;
      if (typeof root !== "string" || root.length === 0) continue;
      if (frame.type === "resync") {
        this.options.onResync(root);
        continue;
      }
      const { root: _root, ...payload } = frame;
      this.options.onFrame(root, payload);
    }
    this.supervisor.reconnect(attempt);
  }
}
