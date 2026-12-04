import { PARENTS_SCOPE_HEADER } from "../../api/index.ts";
import { HTTP_STATUS } from "../../http-status.ts";
import { log } from "../../log.ts";
import {
  STREAM_STALL_TIMEOUT_MS,
  StreamSupervisor,
  type StreamClock,
} from "../../shared/stream-supervisor.ts";
import { HostConnection, HostConnectionFailure } from "./connection.ts";
import { retryDelay } from "./state.ts";

const rlog = log.scope("host-sse-relay");

const TICKET_REQUEST_TIMEOUT_MS = 15_000;
const FRAME_BOUNDARY_RE = /\r?\n\r?\n/;

export interface RemoteSseStreamContext {
  readonly baseUrl: string;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly resolveToken: (signal?: AbortSignal) => Promise<string>;
}

export interface RemoteSseRelayEdge {
  readonly host: string;
  readonly remoteTaskId: string;
  readonly localParentTaskId: string;
}

export interface RemoteSseRelayEdgeChange extends RemoteSseRelayEdge {
  readonly kind: "added" | "removed";
}

export interface RemoteSseRelayOptions {
  openStream(
    host: string,
    remoteTaskId: string,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>>;
  listEdges(): readonly RemoteSseRelayEdge[];
  onEdgesChanged(
    observer: (changes: readonly RemoteSseRelayEdgeChange[]) => void,
  ): () => void;
  /** Called only when an edge reconnects after a previous connect dropped. */
  onReconnected(edge: RemoteSseRelayEdge): void;
  /** Optional hook called on every connect (initial and reconnect). */
  onConnected?: (edge: RemoteSseRelayEdge) => void;
  onFrame(edge: RemoteSseRelayEdge, rawFrame: string): void;
  onFailure?: (
    edge: RemoteSseRelayEdge,
    reason: ReturnType<typeof HostConnection.failureReason>,
  ) => void;
  retryDelay?: (failures: number) => number;
  handshakeTimeoutMs?: number;
  stallTimeoutMs?: number | null;
  clock?: Partial<StreamClock>;
}

function buildUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

function httpFailure(status: number): HostConnectionFailure {
  return new HostConnectionFailure(
    status === HTTP_STATUS.UNAUTHORIZED || status === HTTP_STATUS.FORBIDDEN
      ? "unauthorized"
      : "network",
  );
}

/**
 * Subscribe to a peer's browser SSE endpoint for one remote child edge:
 * mint a single-use ticket via `POST /api/v1/sse-ticket` with the per-hop
 * bearer, then open `GET /api/v1/events/stream?ticket=...` with
 * `X-WebAgent-Parents: <remoteTaskId>`.
 */
export async function openRemoteTaskEventStream(
  context: RemoteSseStreamContext,
  remoteTaskId: string,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const token = await context.resolveToken(signal);
  if (signal.aborted) {
    throw new Error("remote SSE relay aborted");
  }

  let ticketResponse: Response;
  try {
    // eslint-disable-next-line webagent/no-direct-network -- SSE relay ticket request (close: remove sse-relay in 14a)
    ticketResponse = await context.fetchImpl(
      buildUrl(context.baseUrl, "/api/v1/sse-ticket"),
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(TICKET_REQUEST_TIMEOUT_MS),
        ]),
      },
    );
  } catch (error) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- signal can abort across await
    if (signal.aborted) throw error;
    throw new HostConnectionFailure("network", { cause: error });
  }
  if (!ticketResponse.ok) {
    throw httpFailure(ticketResponse.status);
  }
  let ticket: unknown;
  try {
    const parsed = (await ticketResponse.json()) as { ticket?: unknown };
    ticket = parsed.ticket;
  } catch (error) {
    throw new HostConnectionFailure("invalid_response", { cause: error });
  }
  if (typeof ticket !== "string" || ticket.length === 0) {
    throw new HostConnectionFailure("invalid_response");
  }
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- signal can abort across await
  if (signal.aborted) {
    throw new Error("remote SSE relay aborted");
  }

  let streamResponse: Response;
  try {
    // eslint-disable-next-line webagent/no-direct-network -- SSE relay stream open (close: remove sse-relay in 14a)
    streamResponse = await context.fetchImpl(
      buildUrl(
        context.baseUrl,
        `/api/v1/events/stream?ticket=${encodeURIComponent(ticket)}`,
      ),
      {
        method: "GET",
        headers: { [PARENTS_SCOPE_HEADER]: remoteTaskId },
        redirect: "error",
        signal,
      },
    );
  } catch (error) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- signal can abort across await
    if (signal.aborted) throw error;
    throw new HostConnectionFailure("network", { cause: error });
  }
  if (!streamResponse.ok) {
    throw httpFailure(streamResponse.status);
  }
  if (!streamResponse.body) {
    throw new HostConnectionFailure("invalid_response");
  }
  return streamResponse.body;
}

function isBrowserConnectedHandshake(data: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch (error) {
    throw new HostConnectionFailure("invalid_response", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HostConnectionFailure("invalid_response");
  }
  const record = parsed as Record<string, unknown>;
  return (
    record.type === "connected" &&
    typeof record.clientId === "string" &&
    !("agent" in record)
  );
}

/**
 * Consume a browser `/api/v1/events/stream` body, preserving complete raw SSE
 * frames byte-identical for relay while keeping per-stream `connected` and
 * `heartbeat` frames local to this connection.
 */
export async function consumeBrowserSseStream(
  body: ReadableStream<Uint8Array>,
  handlers: {
    signal: AbortSignal;
    isLive: () => boolean;
    onConnected: () => void;
    onActivity: () => void;
    onFrame: (rawFrame: string) => void;
  },
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let connected = false;
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  handlers.signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (handlers.isLive() && !handlers.signal.aborted) {
      const result = await reader.read();
      if (!handlers.isLive()) return;
      if (result.done) {
        throw new HostConnectionFailure("network");
      }
      buffer += decoder.decode(result.value, { stream: true });
      let match = FRAME_BOUNDARY_RE.exec(buffer);
      while (match !== null) {
        const frameBody = buffer.slice(0, match.index);
        const rawFrame = buffer.slice(0, match.index + match[0].length);
        buffer = buffer.slice(match.index + match[0].length);
        const lines = frameBody.split(/\r?\n/);
        let eventName: string | undefined;
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(
              line.startsWith("data: ") ? line.slice(6) : line.slice(5),
            );
          }
        }
        if (eventName === "heartbeat" || dataLines.length === 0) {
          handlers.onActivity();
        } else if (isBrowserConnectedHandshake(dataLines.join("\n"))) {
          if (!connected) {
            connected = true;
            handlers.onConnected();
          } else {
            handlers.onActivity();
          }
        } else if (connected) {
          handlers.onFrame(rawFrame);
        }
        if (!handlers.isLive()) return;
        match = FRAME_BOUNDARY_RE.exec(buffer);
      }
    }
  } finally {
    handlers.signal.removeEventListener("abort", onAbort);
    try {
      await reader.cancel();
    } catch {
      /* ignore teardown errors */
    }
    reader.releaseLock();
  }
}

function edgeKey(edge: RemoteSseRelayEdge): string {
  return `${edge.host}\0${edge.localParentTaskId}\0${edge.remoteTaskId}`;
}

interface ActiveEdgeRelay {
  readonly edge: RemoteSseRelayEdge;
  readonly supervisor: StreamSupervisor;
}

/**
 * Maintains one upstream `/api/v1/events/stream` subscription per remote child
 * edge (`remote_tasks` row with role `child`), independent of browser clients.
 */
export class RemoteSseRelay {
  private readonly options: RemoteSseRelayOptions;
  private readonly edges = new Map<string, ActiveEdgeRelay>();
  private unsubscribeEdges: (() => void) | null = null;
  private started = false;

  constructor(options: RemoteSseRelayOptions) {
    this.options = options;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribeEdges = this.options.onEdgesChanged((changes) => {
      this.applyChanges(changes);
    });
    for (const edge of this.options.listEdges()) {
      this.openEdge(edge);
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.unsubscribeEdges?.();
    this.unsubscribeEdges = null;
    const active = [...this.edges.values()];
    this.edges.clear();
    for (const entry of active) {
      entry.supervisor.stop();
    }
  }

  activeEdgeCount(): number {
    return this.edges.size;
  }

  private applyChanges(changes: readonly RemoteSseRelayEdgeChange[]): void {
    if (!this.started) return;
    for (const change of changes) {
      if (change.kind === "added") {
        this.openEdge(change);
      } else {
        this.closeEdge(change);
      }
    }
  }

  private openEdge(edge: RemoteSseRelayEdge): void {
    const key = edgeKey(edge);
    if (this.edges.has(key)) return;
    let hasConnected = false;
    const supervisor = new StreamSupervisor({
      retryDelay: (failures) =>
        this.options.retryDelay
          ? this.options.retryDelay(failures)
          : retryDelay(failures),
      handshakeTimeoutMs:
        this.options.handshakeTimeoutMs ?? STREAM_STALL_TIMEOUT_MS,
      stallTimeoutMs:
        this.options.stallTimeoutMs === undefined
          ? STREAM_STALL_TIMEOUT_MS
          : this.options.stallTimeoutMs,
      clock: this.options.clock,
      onFailure: (failure) => {
        if (!this.started || this.edges.get(key)?.supervisor !== supervisor) {
          return;
        }
        const reason =
          failure.kind === "stalled"
            ? "network"
            : HostConnection.failureReason(failure.error);
        rlog.warn("upstream stream failed", {
          host: edge.host,
          remoteTaskId: edge.remoteTaskId,
          localParentTaskId: edge.localParentTaskId,
          kind: failure.kind,
          reason,
        });
        this.options.onFailure?.(edge, reason);
      },
      run: async (attempt) => {
        const isLive = (): boolean =>
          this.started &&
          this.edges.get(key)?.supervisor === supervisor &&
          attempt.isCurrent();
        if (!isLive()) return;
        supervisor.beginHandshake(attempt);
        const body = await this.options.openStream(
          edge.host,
          edge.remoteTaskId,
          attempt.signal,
        );
        if (!isLive()) {
          void body.cancel().catch(() => undefined);
          return;
        }
        await consumeBrowserSseStream(body, {
          signal: attempt.signal,
          isLive,
          onConnected: () => {
            if (!isLive()) return;
            supervisor.connected(attempt);
            const isReconnect = hasConnected;
            hasConnected = true;
            if (isReconnect) {
              this.options.onReconnected(edge);
            }
            this.options.onConnected?.(edge);
          },
          onActivity: () => {
            if (!isLive()) return;
            supervisor.noteActivity(attempt);
          },
          onFrame: (rawFrame) => {
            if (!isLive()) return;
            supervisor.noteActivity(attempt);
            this.options.onFrame(edge, rawFrame);
          },
        });
      },
    });
    this.edges.set(key, { edge, supervisor });
    supervisor.start();
  }

  private closeEdge(edge: RemoteSseRelayEdge): void {
    const key = edgeKey(edge);
    const entry = this.edges.get(key);
    if (!entry) return;
    this.edges.delete(key);
    entry.supervisor.stop();
  }
}
