import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { buildCollaborationSystemMessage } from "../collaboration-message.ts";
import type { CollaborationDeliveryStatus } from "../shared/delivery-status.ts";
import type { InsertDeliveryMessageInput } from "./internal.ts";
import type { LinkOutboxStore } from "./link-outbox.ts";
import type {
  CollaborationDeliveryRow,
  CollaborationDeliveryStatusChange,
  CollaborationMessageRow,
  CollaborationProjectionRow,
  EventRow,
  LinkInboundAssociation,
  LinkRemoteRole,
  SystemDeliveryInput,
  TaskRow,
} from "./types.ts";

function canTransitionDeliveryStatus(
  current: CollaborationDeliveryStatus | null,
  next: Exclude<CollaborationDeliveryStatus, "queued">,
): boolean {
  if (current === "queued") return true;
  return current === "delivered" && next === "failed";
}

export interface DeliveriesStoreDeps {
  writeOutbox<T>(fn: () => T): T;
  enqueueOutboxInTransaction: LinkOutboxStore["enqueueOutboxInTransaction"];
  requireLiveTask(taskId: string): TaskRow;
  saveEvent(
    taskId: string,
    type: string,
    data?: Record<string, unknown>,
    opts?: { from_ref?: string },
  ): EventRow;
  broadcastDeliveryStatus(
    ids: readonly string[],
    options?: { suppressFailureNotice?: boolean },
  ): void;
}

export class DeliveriesStore {
  private readonly db: Database.Database;
  private readonly deps: DeliveriesStoreDeps;

  constructor(db: Database.Database, deps: DeliveriesStoreDeps) {
    this.db = db;
    this.deps = deps;
  }

  transitionDeliveryStatusInTransaction(
    deliveryId: string,
    expected: "queued" | "delivered",
    next: Exclude<CollaborationDeliveryStatus, "queued">,
    changedAt: number,
    failureReason?: string | null,
  ): boolean {
    if (!canTransitionDeliveryStatus(expected, next)) {
      throw new Error(`invalid_delivery_transition:${expected}->${next}`);
    }
    const delivery = this.db
      .prepare(
        `SELECT source_remote_role, source_remote_host, source_entry_id
         FROM deliveries WHERE id = ? AND status = ?`,
      )
      .get(deliveryId, expected) as
      | {
          source_remote_role: LinkRemoteRole | null;
          source_remote_host: string | null;
          source_entry_id: string | null;
        }
      | undefined;
    if (!delivery) return false;
    const result =
      next === "delivered"
        ? this.db
            .prepare(
              `UPDATE deliveries
               SET status = 'delivered', delivered_at = ?, failed_at = NULL,
                   failure_reason = NULL
               WHERE id = ? AND status = ?`,
            )
            .run(changedAt, deliveryId, expected)
        : this.db
            .prepare(
              `UPDATE deliveries
               SET status = 'failed', delivered_at = NULL,
                   failed_at = ?, failure_reason = ?
               WHERE id = ? AND status = ?`,
            )
            .run(changedAt, failureReason ?? "failed", deliveryId, expected);
    if (result.changes !== 1) return false;
    if (
      delivery.source_remote_role !== null &&
      delivery.source_remote_host !== null &&
      delivery.source_entry_id !== null
    ) {
      this.deps.enqueueOutboxInTransaction({
        entryId: randomUUID(),
        remoteRole: delivery.source_remote_role,
        remoteHost: delivery.source_remote_host,
        category: "receipt",
        dataJson: JSON.stringify({
          originalEntryId: delivery.source_entry_id,
          status: next,
          ...(next === "failed"
            ? { failureReason: failureReason ?? "failed" }
            : {}),
        }),
        deliveryId: null,
        createdAt: changedAt,
      });
    }
    return true;
  }

  loadDeliveryStatusChanges(
    ids: readonly string[],
    options: { suppressFailureNotice?: boolean } = {},
  ): CollaborationDeliveryStatusChange[] {
    const changes: CollaborationDeliveryStatusChange[] = [];
    for (let index = 0; index < ids.length; index += 400) {
      const chunk = ids.slice(index, index + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT d.id AS delivery_id, d.message_id, d.recipient_task_id,
                  d.status, d.delivered_at, d.failure_reason,
                  d.source_remote_role, m.source_task_id
           FROM deliveries d JOIN messages m ON m.id = d.message_id
           WHERE d.id IN (${placeholders}) AND m.source_actor <> 'system'`,
        )
        .all(...chunk) as Array<{
        delivery_id: string;
        message_id: string;
        recipient_task_id: string;
        status: CollaborationDeliveryStatus;
        delivered_at: number | null;
        failure_reason: string | null;
        source_remote_role: LinkRemoteRole | null;
        source_task_id: string;
      }>;
      for (const row of rows) {
        changes.push({
          deliveryId: row.delivery_id,
          messageId: row.message_id,
          sourceTaskId: row.source_task_id,
          recipientTaskId: row.recipient_task_id,
          status: row.status,
          deliveredAt: row.delivered_at,
          failureReason: row.failure_reason,
          suppressFailureNotice: options.suppressFailureNotice === true,
          sourceRemoteRole: row.source_remote_role,
        });
      }
    }
    return changes;
  }

  enqueueTargetCollaboration(
    input: {
      sourceTaskId: string;
      targetTaskId: string;
      body: string;
      id?: string;
      deliveryId?: string;
      sourceLabel?: string;
      inbound?: LinkInboundAssociation;
    },
    record?: (result: { messageId: string; deliveryId: string }) => void,
  ): { messageId: string; deliveryId: string } {
    const messageId = input.id ?? randomUUID();
    const deliveryId = input.deliveryId ?? randomUUID();
    const createdAt = Date.now();
    this.db.transaction(() => {
      this.deps.requireLiveTask(input.targetTaskId);
      this.createTargetOnlyDelivery({
        id: messageId,
        deliveryId,
        sourceTaskId: input.sourceTaskId,
        directTargetTaskId: input.targetTaskId,
        actor: "agent",
        body: input.body,
        idempotencyKey: `${messageId}:${input.targetTaskId}`,
        createdAt,
        inbound: input.inbound,
        sourceLabel: input.sourceLabel,
      });
      record?.({ messageId, deliveryId });
    })();
    return { messageId, deliveryId };
  }

  enqueueReportDelivery(input: {
    id: string;
    deliveryId: string;
    idempotencyKey: string;
    sourceTaskId: string;
    targetTaskId: string;
    body: string;
    sourceLabel?: string;
    inbound?: LinkInboundAssociation;
  }): boolean {
    return this.db.transaction(() => {
      const duplicate = this.db
        .prepare(
          "SELECT status FROM deliveries WHERE idempotency_key = ? LIMIT 1",
        )
        .get(input.idempotencyKey) as { status: string } | undefined;
      if (duplicate) return duplicate.status === "queued";
      this.deps.requireLiveTask(input.targetTaskId);
      this.createTargetOnlyDelivery({
        id: input.id,
        deliveryId: input.deliveryId,
        sourceTaskId: input.sourceTaskId,
        directTargetTaskId: input.targetTaskId,
        actor: "agent",
        body: input.body,
        idempotencyKey: input.idempotencyKey,
        createdAt: Date.now(),
        inbound: input.inbound,
        sourceLabel: input.sourceLabel,
      });
      return true;
    })();
  }

  recordCallerSend(input: {
    id: string;
    sourceTaskId: string;
    directTargetTaskId: string;
    sourceLabel: string;
    targetLabel: string;
    body: string;
    deliveryId?: string;
  }): void {
    const createdAt = Date.now();
    this.db.transaction(() => {
      this.deps.requireLiveTask(input.sourceTaskId);
      if (input.deliveryId === undefined) {
        this.db
          .prepare(
            `INSERT INTO messages
             (id, source_task_id, direct_target_task_id, source_actor, body, created_at)
             VALUES (?, ?, ?, 'agent', ?, ?)`,
          )
          .run(
            input.id,
            input.sourceTaskId,
            input.directTargetTaskId,
            input.body,
            createdAt,
          );
        this.db
          .prepare(
            `INSERT INTO deliveries
             (id, message_id, recipient_task_id, idempotency_key, status, queued_at)
             VALUES (?, ?, ?, ?, 'queued', ?)`,
          )
          .run(
            randomUUID(),
            input.id,
            input.directTargetTaskId,
            `${input.id}:${input.directTargetTaskId}`,
            createdAt,
          );
      }
      this.db
        .prepare(
          `INSERT INTO message_projections
           (message_id, task_id, role, created_at)
           VALUES (?, ?, 'source', ?)`,
        )
        .run(input.id, input.sourceTaskId, createdAt);
      this.deps.saveEvent(
        input.sourceTaskId,
        "system_message",
        {
          ...buildCollaborationSystemMessage({
            messageId: input.id,
            sourceTaskId: input.sourceTaskId,
            sourceLabel: input.sourceLabel,
            targetTaskId: input.directTargetTaskId,
            targetLabel: input.targetLabel,
            role: "source",
            body: input.body,
          }),
          ...(input.deliveryId === undefined
            ? { deliveryStatus: "queued" }
            : {}),
        },
        { from_ref: `msg:${input.id}` },
      );
    })();
  }

  /**
   * Queue one runtime message for a recipient's next drain. The author side is a
   * task id (possibly deleted) or the recipient's requester, so a removal
   * notice remains representable; only the recipient is projected and stored.
   * No event is written: the receiver's row appears when the drain hands it
   * over, exactly like a collaboration message.
   */
  createSystemDelivery(input: SystemDeliveryInput): {
    message: CollaborationMessageRow;
    delivery: CollaborationDeliveryRow;
  } {
    if (input.fromTaskId === input.recipientTaskId) {
      throw new Error("System delivery source and target must differ");
    }
    this.deps.requireLiveTask(input.recipientTaskId);
    const createdAt = input.createdAt ?? Date.now();
    return this.db.transaction(() => {
      this.createTargetOnlyDelivery({
        id: input.messageId,
        deliveryId: input.deliveryId,
        sourceTaskId: input.fromTaskId,
        directTargetTaskId: input.recipientTaskId,
        actor: "system",
        body: input.body,
        idempotencyKey: `${input.messageId}:${input.recipientTaskId}`,
        createdAt,
      });
      return {
        message: this.getCollaborationMessage(input.messageId)!,
        delivery: this.getCollaborationDelivery(input.deliveryId)!,
      };
    })();
  }

  /**
   * The audit event type of the runtime message that queued `messageId`, if any.
   * The delivery row carries no kind — it is one row shape for every message —
   * so the row written at drain recovers it from the audit event the producer
   * wrote on the same task when it queued the message. Both use
   * `from_ref: "system"`, and the producer stores the message id in that event.
   *
   * `types` are the caller's candidate kinds, so storage binds them
   * instead of naming collaboration vocabulary. Three properties matter here:
   * the `(task_id, type, created_at)` index bounds the scan to those types,
   * `from_ref = 'system'` keeps the audit origin the producer states, and the
   * JSON is parsed here rather than by `json_extract` — one malformed `data`
   * blob in an unrelated row must not fail the drain that calls this, because a
   * throw there loses a batch already claimed as delivered.
   *
   * The rows stream and the match ends the scan, so the work follows the rows
   * actually read rather than materializing every candidate first. There is
   * deliberately no ordering: a message id addresses exactly one audit event,
   * so no candidate is more authoritative than another.
   */
  getRuntimeMessageKind(
    taskId: string,
    messageId: string,
    types: readonly string[],
  ): string | null {
    if (types.length === 0) return null;
    const placeholders = types.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT type, data FROM events
         WHERE task_id = ? AND from_ref = 'system' AND type IN (${placeholders})`,
      )
      .iterate(taskId, ...types) as IterableIterator<{
      type: string;
      data: string;
    }>;
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.data);
      } catch {
        continue; // A malformed audit row is not this delivery's message.
      }
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as { messageId?: unknown }).messageId === messageId
      ) {
        return row.type;
      }
    }
    return null;
  }

  private createTargetOnlyDelivery(input: {
    id: string;
    deliveryId: string;
    sourceTaskId: string;
    directTargetTaskId: string;
    actor: "agent" | "system";
    body: string;
    idempotencyKey: string;
    createdAt: number;
    inbound?: LinkInboundAssociation;
    sourceLabel?: string;
  }): void {
    this.insertDeliveryMessage({
      id: input.id,
      deliveryId: input.deliveryId,
      sourceTaskId: input.sourceTaskId,
      recipientTaskId: input.directTargetTaskId,
      sourceActor: input.actor,
      body: input.body,
      sourceLabel: input.sourceLabel,
      idempotencyKey: input.idempotencyKey,
      createdAt: input.createdAt,
      status: "queued",
      inbound: input.inbound,
      projection: "target",
    });
  }

  insertDeliveryMessage(input: InsertDeliveryMessageInput): void {
    this.db
      .prepare(
        `INSERT INTO messages
         (id, source_task_id, direct_target_task_id, source_actor, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sourceTaskId,
        input.recipientTaskId,
        input.sourceActor,
        input.body,
        input.createdAt,
      );
    if (input.projection) {
      this.db
        .prepare(
          `INSERT INTO message_projections
           (message_id, task_id, role, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.projection === "source"
            ? input.sourceTaskId
            : input.recipientTaskId,
          input.projection,
          input.createdAt,
        );
    }
    this.db
      .prepare(
        `INSERT INTO deliveries
           (id, message_id, recipient_task_id, idempotency_key, status, queued_at,
            delivered_at, failed_at, failure_reason,
            source_remote_role, source_remote_host, source_entry_id, source_label,
            source_category)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.deliveryId,
        input.id,
        input.recipientTaskId,
        input.idempotencyKey,
        input.status,
        input.createdAt,
        null,
        input.status === "failed" ? input.createdAt : null,
        input.failureReason ?? null,
        input.inbound?.remoteRole ?? null,
        input.inbound?.remoteHost ?? null,
        input.inbound?.entryId ?? null,
        input.sourceLabel ?? null,
        input.inbound?.category ?? null,
      );
  }

  getCollaborationMessage(id: string): CollaborationMessageRow | undefined {
    return this.db
      .prepare(
        `SELECT m.*,
                EXISTS (
                  SELECT 1 FROM message_projections p
                  WHERE p.message_id = m.id AND p.role = 'source'
                ) AS has_source_projection
         FROM messages m WHERE m.id = ?`,
      )
      .get(id) as CollaborationMessageRow | undefined;
  }

  listCollaborationProjections(
    messageId: string,
  ): Array<Pick<CollaborationProjectionRow, "task_id" | "role">> {
    return this.db
      .prepare(
        `SELECT task_id, role FROM message_projections
         WHERE message_id = ?
         ORDER BY CASE role
           WHEN 'source' THEN 0
           WHEN 'target' THEN 1
           ELSE 2
         END, task_id`,
      )
      .all(messageId) as Array<
      Pick<CollaborationProjectionRow, "task_id" | "role">
    >;
  }

  getCollaborationDelivery(id: string): CollaborationDeliveryRow | undefined {
    return this.db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) as
      CollaborationDeliveryRow | undefined;
  }

  /** Delivery rows for a set of messages, keyed by message id. */
  getCollaborationDeliveriesForMessages(
    messageIds: readonly string[],
  ): Map<string, CollaborationDeliveryRow> {
    const result = new Map<string, CollaborationDeliveryRow>();
    for (let index = 0; index < messageIds.length; index += 400) {
      const chunk = messageIds.slice(index, index + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM deliveries WHERE message_id IN (${placeholders})`,
        )
        .all(...chunk) as CollaborationDeliveryRow[];
      for (const row of rows) result.set(row.message_id, row);
    }
    return result;
  }

  /** Whether an agent dispatch from this task to a direct child is still queued. */
  hasQueuedDispatchToChild(sourceTaskId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM deliveries d
           JOIN messages m ON m.id = d.message_id
           JOIN tasks t ON t.id = d.recipient_task_id
           WHERE m.source_task_id = ? AND m.source_actor = 'agent'
             AND t.parent_id = m.source_task_id AND d.status = 'queued'
           LIMIT 1`,
        )
        .get(sourceTaskId) !== undefined
    );
  }

  /** Read-only queued count; lets a caller skip busy-turn churn entirely. */
  countQueuedDeliveries(recipientTaskId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM deliveries d
         WHERE d.recipient_task_id = ? AND d.status = 'queued'
           AND NOT EXISTS (
             SELECT 1 FROM outbox o WHERE o.delivery_id = d.id
           )`,
      )
      .get(recipientTaskId) as { count: number };
    return row.count;
  }

  /**
   * Atomically hand over every currently queued Delivery for one target task:
   * the rows become `delivered` now, because the caller passes them to the
   * recipient's agent in the same synchronous step.
   */
  claimQueuedDeliveries(recipientTaskId: string): CollaborationDeliveryRow[] {
    const deliveredAt = Date.now();
    const claimed = this.deps.writeOutbox(() => {
      const ids = this.db
        .prepare(
          `SELECT d.id FROM deliveries d
           WHERE d.recipient_task_id = ? AND d.status = 'queued'
             AND NOT EXISTS (
               SELECT 1 FROM outbox o WHERE o.delivery_id = d.id
             )
           ORDER BY d.queued_at, d.rowid`,
        )
        .all(recipientTaskId) as Array<{ id: string }>;
      const rows: CollaborationDeliveryRow[] = [];
      for (const { id } of ids) {
        if (
          !this.transitionDeliveryStatusInTransaction(
            id,
            "queued",
            "delivered",
            deliveredAt,
          )
        ) {
          continue;
        }
        const delivery = this.getCollaborationDelivery(id);
        if (delivery) rows.push(delivery);
      }
      return rows;
    });
    this.deps.broadcastDeliveryStatus(claimed.map((delivery) => delivery.id));
    return claimed;
  }

  /**
   * The agent refused a handed-over batch before accepting it (a request-level
   * rejection), so those rows were never actually delivered.
   */
  failRejectedDeliveries(
    ids: string[],
    failureReason: string,
    failedAt = Date.now(),
  ): void {
    const changed = this.deps.writeOutbox(() => {
      const changedIds: string[] = [];
      for (const id of ids) {
        if (
          this.transitionDeliveryStatusInTransaction(
            id,
            "delivered",
            "failed",
            failedAt,
            failureReason,
          )
        ) {
          changedIds.push(id);
        }
      }
      return changedIds;
    });
    this.deps.broadcastDeliveryStatus(changed);
  }

  /** Fail every Delivery still queued for one target; returns the failed rows. */
  failQueuedDeliveries(
    recipientTaskId: string,
    failureReason: string,
    failedAt = Date.now(),
  ): CollaborationDeliveryRow[] {
    const failed = this.deps.writeOutbox(() => {
      const ids = this.db
        .prepare(
          `SELECT id FROM deliveries
           WHERE recipient_task_id = ? AND status = 'queued'
             AND NOT EXISTS (
               SELECT 1 FROM outbox o WHERE o.delivery_id = deliveries.id
             )
           ORDER BY queued_at, rowid`,
        )
        .all(recipientTaskId) as Array<{ id: string }>;
      const rows: CollaborationDeliveryRow[] = [];
      for (const { id } of ids) {
        if (
          !this.transitionDeliveryStatusInTransaction(
            id,
            "queued",
            "failed",
            failedAt,
            failureReason,
          )
        ) {
          continue;
        }
        const delivery = this.getCollaborationDelivery(id);
        if (delivery) rows.push(delivery);
      }
      return rows;
    });
    this.deps.broadcastDeliveryStatus(failed.map((delivery) => delivery.id));
    return failed;
  }

  failOutstandingDeliveriesForTaskClear(
    taskId: string,
  ): Array<{ id: string; messageId: string }> {
    const failedAt = Date.now();
    const failed = this.deps.writeOutbox(() => {
      const rows = this.db
        .prepare(
          `SELECT id, message_id FROM deliveries
           WHERE recipient_task_id = ? AND status = 'queued'
             AND NOT EXISTS (
               SELECT 1 FROM outbox o WHERE o.delivery_id = deliveries.id
             )`,
        )
        .all(taskId) as Array<{ id: string; message_id: string }>;
      return rows.filter((row) =>
        this.transitionDeliveryStatusInTransaction(
          row.id,
          "queued",
          "failed",
          failedAt,
          "cleared_before_delivery",
        ),
      );
    });
    const ids = failed.map((row) => row.id);
    this.deps.broadcastDeliveryStatus(ids);
    return failed.map((row) => ({ id: row.id, messageId: row.message_id }));
  }

  /** Preserve the fact while recording that a deleted target cannot receive it. */
  failOutstandingDeliveriesForDeletedTask(taskId: string): string[] {
    const failedAt = Date.now();
    const ids = this.db
      .prepare(
        `SELECT id FROM deliveries
         WHERE recipient_task_id = ? AND status = 'queued'
           AND NOT EXISTS (
             SELECT 1 FROM outbox o WHERE o.delivery_id = deliveries.id
           )`,
      )
      .all(taskId) as Array<{ id: string }>;
    return ids
      .filter(({ id }) =>
        this.transitionDeliveryStatusInTransaction(
          id,
          "queued",
          "failed",
          failedAt,
          "target_deleted",
        ),
      )
      .map(({ id }) => id);
  }

  /** Delivery ids a deletion failed, for the post-commit mark broadcast. */
  failedDeliveryIdsForRecipient(
    recipientTaskId: string,
    failureReason: string,
  ): string[] {
    return (
      this.db
        .prepare(
          `SELECT id FROM deliveries
           WHERE recipient_task_id = ? AND failure_reason = ?`,
        )
        .all(recipientTaskId, failureReason) as Array<{ id: string }>
    ).map((row) => row.id);
  }
}
