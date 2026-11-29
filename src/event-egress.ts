import type Database from "better-sqlite3";
import type { EventRow, Store } from "./store/index.ts";
import type { TaskManager } from "./task/index.ts";
import { attachCollaborationDeliveryStatus } from "./collaboration-message.ts";
import { enrichStoredEventsForDisplay } from "./attachment-labels.ts";
import { reSignAttachmentUrlsInJson } from "./auth.ts";
import { isoFromMillis } from "./shared/time.ts";
import { projectMarkdownImageReferences } from "./markdown-image-references.ts";
import type {
  EventFeedEntry,
  MarkdownImageReference,
  StoredEvent,
} from "./contracts/index.ts";

export type StoredEventEgress = StoredEvent;
export type { EventFeedEntry };

export interface EventEgressDeps {
  store: Store;
  tasks?: TaskManager;
  attachmentSecret?: Buffer;
}

/**
 * Re-sign attachment URLs in a serialized event payload while explicitly
 * preserving `permission_request.rawInput` verbatim (security invariant).
 */
export function reSignEventPayloadAttachments(
  type: string,
  json: string,
  secret: Buffer,
): string {
  if (!json.includes("/attachments/")) return json;
  if (type !== "permission_request") {
    return reSignAttachmentUrlsInJson(json, secret);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return json;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return reSignAttachmentUrlsInJson(json, secret);
  }
  const record = parsed as Record<string, unknown>;
  if (!("rawInput" in record)) {
    return reSignAttachmentUrlsInJson(json, secret);
  }
  const { rawInput, ...rest } = record;
  const reSignedRest = JSON.parse(
    reSignAttachmentUrlsInJson(JSON.stringify(rest), secret),
  ) as Record<string, unknown>;
  return JSON.stringify({ ...reSignedRest, rawInput });
}

/**
 * Shared egress projection for persisted `events` rows (used by both
 * `GET /api/v1/tasks/:id/events` and outer-commit SSE feed publication).
 *
 * Raw DB rows remain untouched; this adds collaboration delivery state,
 * attachment display labels (never rewriting `permission_request.rawInput`),
 * fresh signed attachment URLs (excluding `permission_request.rawInput`),
 * and explicit camelCase DTO fields with ISO `createdAt`.
 */
export function projectStoredEvents(
  rows: readonly EventRow[],
  deps: EventEgressDeps,
): StoredEvent[] {
  if (rows.length === 0) return [];
  const copies = rows.map((row) => ({ ...row }));

  attachCollaborationDeliveryStatus(copies, (messageIds) => {
    const deliveries =
      deps.store.getCollaborationDeliveriesForMessages(messageIds);
    return new Map(
      [...deliveries].map(([messageId, row]) => [
        messageId,
        {
          status: row.status,
          deliveredAt: row.delivered_at,
          failureReason: row.failure_reason,
        },
      ]),
    );
  });

  if (deps.tasks && typeof deps.tasks.getLabelMap === "function") {
    const byTask = new Map<string, EventRow[]>();
    for (const row of copies) {
      let bucket = byTask.get(row.task_id);
      if (!bucket) {
        bucket = [];
        byTask.set(row.task_id, bucket);
      }
      bucket.push(row);
    }
    for (const [taskId, bucket] of byTask) {
      const labelMap = deps.tasks.getLabelMap(taskId);
      if (labelMap.size > 0) {
        enrichStoredEventsForDisplay(bucket, labelMap);
      }
    }
  }

  if (deps.attachmentSecret) {
    for (const row of copies) {
      if (typeof row.data === "string" && row.data.includes("/attachments/")) {
        row.data = reSignEventPayloadAttachments(
          row.type,
          row.data,
          deps.attachmentSecret,
        );
      }
    }
  }

  return copies.map((row) => ({
    id: row.id,
    taskId: row.task_id,
    seq: row.seq,
    type: row.type,
    data: row.data,
    fromRef: row.from_ref,
    createdAt: isoFromMillis(row.created_at),
  }));
}

export function toEventFeedEntries(
  rows: readonly StoredEvent[],
): EventFeedEntry[] {
  return rows.map((row) => ({
    feed: row.taskId,
    pos: row.seq,
    prev: row.seq - 1,
    data: row,
  }));
}

export function projectImageReferences(
  store: Store,
  taskId: string,
  attachmentSecret?: Buffer,
): MarkdownImageReference[] {
  const allEvents = store.getEvents(taskId);
  const projected = projectMarkdownImageReferences(store, taskId, allEvents);
  if (!attachmentSecret) return projected;
  return JSON.parse(
    reSignAttachmentUrlsInJson(JSON.stringify(projected), attachmentSecret),
  ) as MarkdownImageReference[];
}

export interface CommittedEventTracker {
  record(row: EventRow): void;
  onCommitted(observer: (rows: readonly EventRow[]) => void): void;
}

/**
 * Wraps `db.transaction` once so every nested SQLite savepoint checkpoints and
 * rewinds collected `events` rows on rollback, and publishes synchronously in
 * order only after the outermost SQLite transaction commits.
 */
export function installCommittedEventTracker(
  db: Database.Database,
): CommittedEventTracker {
  const observers: Array<(rows: readonly EventRow[]) => void> = [];
  let pending: EventRow[] = [];
  let depth = 0;

  const flush = (): void => {
    const batch = pending;
    pending = [];
    if (batch.length === 0) return;
    for (const observer of observers) observer(batch);
  };

  const rawTransaction = db.transaction.bind(db);
  const wrapRunner = <T extends (...args: never[]) => unknown>(
    runner: T,
  ): T => {
    const wrapped = ((...args: Parameters<T>) => {
      const isOuter = !db.inTransaction;
      try {
        const result = runner(...args);
        if (isOuter && !db.inTransaction && depth === 0) {
          flush();
        }
        return result;
      } catch (error) {
        if (isOuter && !db.inTransaction && depth === 0) {
          pending = [];
        }
        throw error;
      }
    }) as T;
    return wrapped;
  };

  db.transaction = (<F extends (...args: never[]) => unknown>(fn: F) => {
    const inner = rawTransaction((...args: Parameters<F>) => {
      const checkpoint = pending.length;
      depth += 1;
      try {
        return fn(...args);
      } catch (error) {
        pending.length = checkpoint;
        throw error;
      } finally {
        depth -= 1;
      }
    });
    const invoke = wrapRunner(inner) as unknown as Database.Transaction<F>;
    invoke.default = wrapRunner((...args: Parameters<F>) =>
      inner.default(...args),
    ) as unknown as Database.Transaction<F>["default"];
    invoke.deferred = wrapRunner((...args: Parameters<F>) =>
      inner.deferred(...args),
    ) as unknown as Database.Transaction<F>["deferred"];
    invoke.immediate = wrapRunner((...args: Parameters<F>) =>
      inner.immediate(...args),
    ) as unknown as Database.Transaction<F>["immediate"];
    invoke.exclusive = wrapRunner((...args: Parameters<F>) =>
      inner.exclusive(...args),
    ) as unknown as Database.Transaction<F>["exclusive"];
    return invoke;
  }) as typeof db.transaction;

  return {
    record(row: EventRow): void {
      pending.push(row);
    },
    onCommitted(observer: (rows: readonly EventRow[]) => void): void {
      observers.push(observer);
    },
  };
}
