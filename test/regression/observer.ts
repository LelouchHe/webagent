import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";

const logPath = process.env.WEBAGENT_REGRESSION_OBSERVER;
const fixedNow = Number(
  process.env.WEBAGENT_REGRESSION_NOW ?? Date.UTC(2026, 8, 13, 21, 0, 0),
);
const require = createRequire(import.meta.url);

const uuidSpace = Number(process.env.WEBAGENT_REGRESSION_UUID_SPACE ?? 0)
  .toString(16)
  .padStart(3, "0");
let uuidCounter =
  Number(process.env.WEBAGENT_REGRESSION_UUID_EPOCH ?? 0) * 1000;
let byteCounter = 0;
const crypto: typeof import("node:crypto") = require("node:crypto");
crypto.randomUUID = () => {
  uuidCounter += 1;
  const hex = uuidCounter.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8${uuidSpace}-${hex}`;
};
crypto.randomBytes = ((
  size: number,
  callback?: (error: null, bytes: Buffer) => void,
) => {
  const bytes = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) {
    byteCounter += 1;
    bytes[index] = byteCounter % 251;
  }
  if (callback) {
    queueMicrotask(() => {
      callback(null, bytes);
    });
    return undefined;
  }
  return bytes;
}) as typeof crypto.randomBytes;
syncBuiltinESMExports();

Math.random = () => {
  byteCounter += 1;
  return (byteCounter % 10_000) / 10_000;
};

const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) {
      super(fixedNow);
    } else {
      super(args[0] as string | number);
    }
  }
  static now(): number {
    return fixedNow;
  }
}
globalThis.Date = FixedDate as DateConstructor;

function record(entry: Record<string, unknown>): void {
  if (!logPath) return;
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

const sseWrites = new WeakMap<
  import("node:http").ServerResponse,
  { buffer: string; frames: number; clientId?: string }
>();
const http: typeof import("node:http") = require("node:http");

/**
 * Tracks whether the current HTTP request is admitting a `linked-tasks` SSE
 * stream (`GET /api/v1/events/stream?source=linked-tasks`). Ordinary browser
 * `source=tasks` handshakes stay `false` so their SQL reads remain counted.
 */
const linkedTasksSseAdmissionRequest = new AsyncLocalStorage<boolean>();

// eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply preserves the server receiver
const originalServerEmit = http.Server.prototype.emit as (
  event: string | symbol,
  ...args: unknown[]
) => boolean;
http.Server.prototype.emit = function (
  this: import("node:http").Server,
  event: string | symbol,
  ...args: unknown[]
) {
  if (event === "request" && args[0] && typeof args[0] === "object") {
    const req = args[0] as import("node:http").IncomingMessage;
    let isLinkedTasksStream = false;
    if (req.method === "GET" && typeof req.url === "string") {
      try {
        const parsed = new URL(req.url, "http://localhost");
        isLinkedTasksStream =
          parsed.pathname === "/api/v1/events/stream" &&
          parsed.searchParams.get("source") === "linked-tasks";
      } catch {
        // ignore malformed URL
      }
    }
    if (isLinkedTasksStream) {
      return linkedTasksSseAdmissionRequest.run(true, () =>
        Reflect.apply(originalServerEmit, this, [event, ...args]),
      );
    }
  }
  return Reflect.apply(originalServerEmit, this, [event, ...args]);
} as never;

function observeSseWrite(
  response: import("node:http").ServerResponse,
  chunk: unknown,
): void {
  if (
    !String(response.getHeader("Content-Type") ?? "").startsWith(
      "text/event-stream",
    ) ||
    (typeof chunk !== "string" && !Buffer.isBuffer(chunk))
  ) {
    return;
  }
  let state = sseWrites.get(response);
  if (!state) {
    state = { buffer: "", frames: 0 };
    sseWrites.set(response, state);
  }
  const relayed = (new Error().stack ?? "").includes("forwardRemoteFrame");
  const relayedFrames: number[] = [];
  state.buffer += chunk.toString();
  let boundary = state.buffer.indexOf("\n\n");
  while (boundary >= 0) {
    const frame = state.buffer.slice(0, boundary);
    state.buffer = state.buffer.slice(boundary + 2);
    state.frames += 1;
    state.clientId ??= /"clientId":"([^"]+)"/.exec(frame)?.[1];
    if (relayed) relayedFrames.push(state.frames);
    boundary = state.buffer.indexOf("\n\n");
  }
  if (state.clientId) {
    record({
      kind: "sse-write",
      clientId: state.clientId,
      frames: state.frames,
      ...(relayedFrames.length > 0 ? { relayedFrames } : {}),
    });
  }
}

for (const method of ["write", "end"] as const) {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply preserves the response receiver
  const original = http.ServerResponse.prototype[method] as (
    ...args: unknown[]
  ) => unknown;
  http.ServerResponse.prototype[method] = function (
    this: import("node:http").ServerResponse,
    ...args: unknown[]
  ) {
    observeSseWrite(this, args[0]);
    return Reflect.apply(original, this, args);
  } as never;
}

if (process.env.WEBAGENT_REGRESSION_SQL === "1") {
  type TransactionFunction = ((...args: unknown[]) => unknown) & {
    deferred: (...args: unknown[]) => unknown;
    immediate: (...args: unknown[]) => unknown;
    exclusive: (...args: unknown[]) => unknown;
  };
  const BetterSqlite3: {
    prototype: {
      prepare(sql: string): Record<string, unknown>;
      transaction(fn: (...args: unknown[]) => unknown): TransactionFunction;
    };
  } = require("better-sqlite3");
  let transactionDepth = 0;
  let transactionId = 0;

  // eslint-disable-next-line @typescript-eslint/unbound-method -- the wrapper intentionally preserves the database receiver
  const transaction = BetterSqlite3.prototype.transaction;
  BetterSqlite3.prototype.transaction = function (fn) {
    const wrapped = Reflect.apply<
      unknown,
      [(...args: unknown[]) => unknown],
      TransactionFunction
    >(transaction, this, [fn]);
    return trackTransaction(wrapped);
  };

  function trackTransaction(wrapped: TransactionFunction): TransactionFunction {
    const invoke = (call: (...args: unknown[]) => unknown) =>
      function (this: unknown, ...args: unknown[]) {
        if (transactionDepth === 0) transactionId += 1;
        transactionDepth += 1;
        try {
          return Reflect.apply(call, this, args);
        } finally {
          transactionDepth -= 1;
        }
      };
    const tracked = invoke(wrapped) as TransactionFunction;
    tracked.deferred = invoke(wrapped.deferred);
    tracked.immediate = invoke(wrapped.immediate);
    tracked.exclusive = invoke(wrapped.exclusive);
    return tracked;
  }

  const LINK_SYNC_READ_PREFIXES = [
    "SELECT * FROM outbox",
    "SELECT pushed_pos FROM outbox_cursors",
    "SELECT applied_pos FROM outbox_cursors",
    "SELECT pos FROM outbox",
    "SELECT o.pos, o.category, d.status AS delivery_status",
  ];

  function isLinkSyncReadCandidate(normalized: string): boolean {
    return (
      LINK_SYNC_READ_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
      (normalized.includes("FROM outbox o") &&
        normalized.includes("AS has_pending"))
    );
  }

  function isExcludedSseRelayRead(normalized: string, stack: string): boolean {
    const isTaskRowRead = normalized.startsWith("SELECT s.*,");
    const isRemoteChildEdgesRead = normalized.startsWith(
      "SELECT local_task_id, remote_task_id",
    );
    const isExternalParentRead = normalized.startsWith(
      "SELECT remote_task_id, remote_host FROM remote_tasks",
    );
    const isInboxPendingCountRead = normalized.startsWith(
      "SELECT COUNT(*) AS count FROM inbox_messages",
    );
    const inLinkedTasksAdmission =
      linkedTasksSseAdmissionRequest.getStore() === true;
    const isLinkedTasksAdmissionRead =
      inLinkedTasksAdmission &&
      isInboxPendingCountRead &&
      stack.includes("handleEventsStream");
    const isLinkedTasksConnectRead =
      isRemoteChildEdgesRead &&
      stack.includes("sse-facts.ts") &&
      (stack.includes("linked-tasks-stream.ts") || stack.includes("server.ts"));
    const isLinkedTasksFilterRead =
      (isTaskRowRead || isExternalParentRead || isRemoteChildEdgesRead) &&
      stack.includes("sse-facts.ts") &&
      (stack.includes("resolveLinkedTaskRoot") ||
        stack.includes("resolveRemoteChildParent")) &&
      (stack.includes("sse-manager.ts") ||
        stack.includes("linked-tasks-stream.ts") ||
        stack.includes("server.ts"));
    return (
      isLinkedTasksAdmissionRead ||
      isLinkedTasksConnectRead ||
      isLinkedTasksFilterRead
    );
  }

  // Classify and exclude only background transport and shutdown-race SQL reads
  // so upstream linked-tasks SSE, link-sync polling/cursor checks, and disconnect
  // command-cache clearing do not perturb step read counts, while keeping
  // ordinary browser (`source=tasks`) handshake reads and business-logic reads counted:
  // 1. `linked-tasks` SSE stream admission (`GET /api/v1/events/stream?source=linked-tasks`):
  //    initial `pendingCount`.
  // 2. `linked-tasks` connect/resync edge lookup (`listRemoteChildEdgesForHost`).
  // 3. `linked-tasks` relation filtering and mount-point lookup (`resolveLinkedTaskRoot`,
  //    `resolveRemoteChildParent`).
  // 4. Link-sync transport reads (`LinkSyncOwner.pump`, `LinkSyncHubConsumer`,
  //    `LinkSyncHubPusher`, and `advanceOutboxPushCursor*`).
  // 5. In-memory command-snapshot invalidation on agent disconnect
  //    (`TaskConfigWarmController.clearAgentCommands`), which races with
  //    process exit during `restart()`.
  function isExcludedSqlRead(normalized: string): boolean {
    const isSseCandidate =
      normalized.startsWith("SELECT s.*,") ||
      normalized.startsWith("SELECT local_task_id, remote_task_id") ||
      normalized.startsWith(
        "SELECT remote_task_id, remote_host FROM remote_tasks",
      ) ||
      normalized.startsWith("SELECT COUNT(*) AS count FROM inbox_messages");
    const isBindingAgentRead = normalized.startsWith(
      "SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
    );
    const isLinkSyncCandidate = isLinkSyncReadCandidate(normalized);
    if (!isSseCandidate && !isBindingAgentRead && !isLinkSyncCandidate) {
      return false;
    }
    const stack = new Error().stack ?? "";
    if (isSseCandidate && isExcludedSseRelayRead(normalized, stack)) {
      return true;
    }
    if (
      isLinkSyncCandidate &&
      (stack.includes("link-sync.ts") ||
        stack.includes("advanceOutboxPushCursor"))
    ) {
      return true;
    }
    return isBindingAgentRead && stack.includes("clearAgentCommands");
  }

  // `outbox_cursors.pushed_pos` is a monotonic transport handoff cursor
  // updated by whichever of the POST 202 response (`LinkSyncHubPusher.finish`)
  // or feed receipt (`applyLinkReceiptInTransaction`) arrives first.
  // Excluding it keeps transaction grouping deterministic without hiding
  // durable `outbox` enqueues or `applied_pos` updates.
  function isExcludedSqlWrite(normalized: string): boolean {
    return (
      normalized.startsWith("INSERT INTO outbox_cursors") &&
      normalized.includes(
        "DO UPDATE SET pushed_pos = MAX(pushed_pos, excluded.pushed_pos)",
      ) &&
      (new Error().stack ?? "").includes("link-outbox.ts")
    );
  }

  // eslint-disable-next-line @typescript-eslint/unbound-method -- the wrapper intentionally preserves the database receiver
  const prepare = BetterSqlite3.prototype.prepare;
  BetterSqlite3.prototype.prepare = function (sql: string) {
    const statement = Reflect.apply<unknown, [string], Record<string, unknown>>(
      prepare,
      this,
      [sql],
    );
    for (const method of ["run", "get", "all", "iterate"] as const) {
      const original = statement[method];
      if (typeof original !== "function") continue;
      statement[method] = (...args: unknown[]) => {
        const normalized = sql.trimStart();
        // `readonly` (not `reader`): `INSERT/UPDATE … RETURNING` returns rows but still writes.
        if (statement.readonly === true) {
          if (!isExcludedSqlRead(normalized)) {
            record({ kind: "read" });
          }
        } else if (!isExcludedSqlWrite(normalized)) {
          const group = transactionDepth > 0 ? transactionId : ++transactionId;
          record({
            kind: "write",
            transaction: group,
            method,
            sql: normalized,
            args,
          });
        }
        return Reflect.apply(original, statement, args);
      };
    }
    return statement;
  };
}
