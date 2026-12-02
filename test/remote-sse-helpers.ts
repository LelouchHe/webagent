import assert from "node:assert/strict";
import http from "node:http";
import type { StreamClock } from "../src/shared/stream-supervisor.ts";
import {
  apiRequest,
  type AddressingNode,
} from "./remote-addressing-helpers.ts";

export interface ControllableClock extends StreamClock {
  advance(ms: number): void;
  pendingTimeoutCount(): number;
}

export function createControllableClock(initialNow = 1_000): ControllableClock {
  let now = initialNow;
  let nextHandle = 1;
  const timers = new Map<
    number,
    { at: number; intervalMs: number | null; callback: () => void }
  >();
  return {
    now: () => now,
    setTimeout(callback, milliseconds) {
      const handle = nextHandle++;
      timers.set(handle, {
        at: now + Math.max(0, milliseconds),
        intervalMs: null,
        callback,
      });
      return handle;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    setInterval(callback, milliseconds) {
      const handle = nextHandle++;
      timers.set(handle, {
        at: now + Math.max(1, milliseconds),
        intervalMs: Math.max(1, milliseconds),
        callback,
      });
      return handle;
    },
    clearInterval(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let earliestHandle: number | null = null;
        let earliestAt = Infinity;
        for (const [handle, entry] of timers) {
          if (entry.at <= target && entry.at < earliestAt) {
            earliestAt = entry.at;
            earliestHandle = handle;
          }
        }
        if (earliestHandle === null) break;
        const entry = timers.get(earliestHandle);
        if (!entry) continue;
        now = entry.at;
        if (entry.intervalMs !== null) {
          entry.at = now + entry.intervalMs;
        } else {
          timers.delete(earliestHandle);
        }
        entry.callback();
      }
      now = target;
    },
    pendingTimeoutCount() {
      let count = 0;
      for (const entry of timers.values()) {
        if (entry.intervalMs === null) count += 1;
      }
      return count;
    },
  };
}

export function seedLocalTask(
  node: AddressingNode,
  id: string,
  parentId: string,
  title: string,
): { id: string } {
  node.store.createTask(id, node.dir, "user", "mock", id, parentId, { title });
  return { id };
}

export function seedRemoteChildEdge(input: {
  hub: AddressingNode;
  owner: AddressingNode;
  hostAlias: string;
  hubAliasOnOwner: string;
  localParentId: string;
  remoteTaskId: string;
  title: string;
}): { id: string } {
  const created = input.owner.store.createExternalParentTask({
    id: input.remoteTaskId,
    cwd: input.owner.dir,
    source: "host",
    agentId: "mock",
    agentSessionId: `s-${input.remoteTaskId}`,
    externalParentId: input.localParentId,
    remoteHost: input.hubAliasOnOwner,
    title: input.title,
    creationAnchor: {},
  });
  input.hub.store.recordRemoteChild(
    input.localParentId,
    created.id,
    input.hostAlias,
    {
      fromRef: "system",
      data: {
        kind: "task_created",
        taskId: created.id,
        taskTitle: input.title,
        host: input.hostAlias,
      },
    },
  );
  return { id: created.id };
}

export async function httpJson(
  origin: string,
  path: string,
  opts?: { method?: string; token?: string; body?: unknown },
): Promise<{ status: number; json: unknown }> {
  const resp = await apiRequest(origin, opts?.method ?? "GET", path, {
    token: opts?.token,
    body: opts?.body,
  });
  return { status: resp.status, json: resp.body };
}

export interface CapturedFrame {
  readonly raw: string;
  readonly event?: string;
  readonly json: Record<string, unknown> | null;
}

export interface SseStreamHandle {
  readonly frames: CapturedFrame[];
  readonly connectedFrames: CapturedFrame[];
  readonly heartbeats: number[];
  readonly ended: Promise<void>;
  isEnded(): boolean;
  close(): void;
}

export async function mintTicket(
  node: AddressingNode,
  token = node.userToken,
): Promise<string> {
  const resp = await httpJson(node.origin, "/api/v1/sse-ticket", {
    method: "POST",
    token,
  });
  assert.equal(
    resp.status,
    200,
    `expected 200 from sse-ticket, got ${resp.status}`,
  );
  return (resp.json as { ticket: string }).ticket;
}

export async function openSseStream(
  node: AddressingNode,
  options?: {
    token?: string;
    scopeTaskId?: string;
  },
): Promise<SseStreamHandle> {
  const ticket = await mintTicket(node, options?.token ?? node.userToken);
  const frames: CapturedFrame[] = [];
  const connectedFrames: CapturedFrame[] = [];
  const heartbeats: number[] = [];
  let endedFlag = false;
  let resolveConnected!: () => void;
  let rejectConnected!: (err: unknown) => void;
  const connectedPromise = new Promise<void>((res, rej) => {
    resolveConnected = res;
    rejectConnected = rej;
  });
  let resolveEnded!: () => void;
  const ended = new Promise<void>((res) => {
    resolveEnded = res;
  });

  const req = http.request(
    {
      hostname: "127.0.0.1",
      port: node.port,
      path: `/api/v1/events/stream?ticket=${encodeURIComponent(ticket)}`,
      method: "GET",
      headers: options?.scopeTaskId
        ? { "X-WebAgent-Parents": options.scopeTaskId }
        : {},
    },
    (res) => {
      if (res.statusCode !== 200) {
        rejectConnected(new Error(`SSE status ${res.statusCode}`));
        endedFlag = true;
        resolveEnded();
        return;
      }
      let buffer = "";
      res.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const body = buffer.slice(0, idx);
          const raw = buffer.slice(0, idx + 2);
          buffer = buffer.slice(idx + 2);
          const lines = body.split(/\r?\n/);
          const eventLine = lines.find((l) => l.startsWith("event:"));
          const eventName = eventLine?.slice(6).trim();
          const dataText = lines
            .filter((l) => l.startsWith("data:"))
            .map((l) => (l.startsWith("data: ") ? l.slice(6) : l.slice(5)))
            .join("\n");
          let parsed: Record<string, unknown> | null = null;
          if (dataText) {
            try {
              parsed = JSON.parse(dataText) as Record<string, unknown>;
            } catch {
              parsed = null;
            }
          }
          const frame: CapturedFrame = {
            raw,
            ...(eventName ? { event: eventName } : {}),
            json: parsed,
          };
          if (eventName === "heartbeat") {
            heartbeats.push(Date.now());
          } else if (
            parsed?.type === "connected" &&
            typeof parsed.clientId === "string" &&
            !("agent" in parsed)
          ) {
            connectedFrames.push(frame);
            resolveConnected();
          } else {
            frames.push(frame);
          }
          idx = buffer.indexOf("\n\n");
        }
      });
      res.on("end", () => {
        endedFlag = true;
        resolveEnded();
      });
      res.on("close", () => {
        endedFlag = true;
        resolveEnded();
      });
      res.on("error", () => {
        endedFlag = true;
        resolveEnded();
      });
    },
  );
  req.on("error", (err) => {
    rejectConnected(err);
    endedFlag = true;
    resolveEnded();
  });
  req.end();

  await connectedPromise;
  return {
    frames,
    connectedFrames,
    heartbeats,
    ended,
    isEnded: () => endedFlag,
    close: () => {
      req.destroy();
    },
  };
}

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3_000,
  message = "timed out waiting for condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(predicate(), message);
}

export async function waitForEnded(
  stream: SseStreamHandle,
  timeoutMs = 2_000,
  message = "timed out waiting for SSE stream to disconnect",
): Promise<void> {
  await waitUntil(() => stream.isEnded(), timeoutMs, message);
}

export function countFrames(
  stream: SseStreamHandle,
  predicate: (f: CapturedFrame) => boolean,
): number {
  return stream.frames.filter(predicate).length;
}

export function hasScopedClient(
  node: AddressingNode,
  scopeTaskId: string,
): boolean {
  for (const client of node.sseManager.clients.values()) {
    if (client.scopeTaskId === scopeTaskId) return true;
  }
  return false;
}
