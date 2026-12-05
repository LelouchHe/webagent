import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { LinkEnvelope } from "../src/shared/link-envelope.ts";
import { SyncOutbox } from "../src/shared/sync/index.ts";
import { Store } from "../src/store/index.ts";

describe("link outbox", () => {
  let dir: string;
  let store: Store;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "webagent-link-outbox-"));
    store = new Store(dir);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("never updates outbox rows after insert", () => {
    const deliveryId = createOutgoingDelivery(store, dir).deliveryId;
    store["db"].exec(`
      CREATE TRIGGER reject_outbox_update
      BEFORE UPDATE ON outbox
      BEGIN
        SELECT RAISE(ABORT, 'outbox_was_updated');
      END;
    `);
    const entry = store.enqueueOutbox({
      remoteRole: "child",
      remoteHost: "owner",
      category: "message",
      deliveryId,
      data: { body: "work" },
    });
    const effects = applyReceipt(
      store,
      "child",
      "owner",
      entry.entry_id,
      "delivered",
    );
    assert.deepEqual(effects.pushCursorPos, [entry.pos]);
    assert.equal(store.getOutboxPushCursor("child", "owner"), entry.pos);
  });

  it("advances the push cursor for 202 and advances monotonically", () => {
    const deliveryId = createOutgoingDelivery(store, dir).deliveryId;
    const entry = store.enqueueOutbox({
      remoteRole: "child",
      remoteHost: "owner",
      category: "message",
      deliveryId,
      data: { body: "work" },
    });
    assert.equal(
      store.advanceOutboxPushCursor("child", "owner", entry.entry_id),
      entry.pos,
    );
    assert.equal(
      store.advanceOutboxPushCursor("child", "owner", entry.entry_id),
      null,
    );
    assert.equal(store.getOutboxPushCursor("child", "owner"), entry.pos);
  });

  it("does not advance on a credential failure or after a late result", () => {
    const deliveryId = createOutgoingDelivery(store, dir).deliveryId;
    const entry = store.enqueueOutbox({
      remoteRole: "child",
      remoteHost: "owner",
      category: "message",
      deliveryId,
      data: { body: "work" },
    });
    assert.equal(store.getOutboxPushCursor("child", "owner"), 0);
    assert.equal(
      store.advanceOutboxPushCursor("child", "owner", entry.entry_id),
      entry.pos,
    );
    assert.equal(
      store.advanceOutboxPushCursor("child", "owner", entry.entry_id),
      null,
    );
    assert.equal(store.getOutboxPushCursor("child", "owner"), entry.pos);
  });

  it("advances on authenticated rejection and fails the delivery", () => {
    const deliveryId = createOutgoingDelivery(store, dir).deliveryId;
    const entry = store.enqueueOutbox({
      remoteRole: "child",
      remoteHost: "owner",
      category: "message",
      deliveryId,
      data: { body: "work" },
    });
    const effects = store.rejectOutboxHead(
      "child",
      "owner",
      entry.entry_id,
      "link_rejected",
    );
    assert.deepEqual(effects.deliveryStatusIds, [deliveryId]);
    assert.deepEqual(effects.pushCursorPos, [entry.pos]);
    assert.equal(
      store.getCollaborationDelivery(deliveryId)?.failure_reason,
      "link_rejected",
    );
  });

  it("advances a receipt head on 202 and sends the next entry", async () => {
    const receipt = store.enqueueOutbox({
      remoteRole: "child",
      remoteHost: "owner",
      category: "receipt",
      data: {
        originalEntryId: randomUUID(),
        status: "delivered",
      },
    });
    const deliveryId = createOutgoingDelivery(store, dir).deliveryId;
    const next = store.enqueueOutbox({
      remoteRole: "child",
      remoteHost: "owner",
      category: "message",
      deliveryId,
      data: { body: "after receipt" },
    });
    const sent: string[] = [];
    const outbox = new SyncOutbox<{ kind: string }>({
      port: {
        next: () => {
          const row = store
            .listOutbox(
              "child",
              "owner",
              store.getOutboxPushCursor("child", "owner"),
              1,
            )
            .at(0);
          if (!row) return undefined;
          return {
            id: row.entry_id,
            position: row.pos,
            request: { kind: row.category },
          };
        },
        finish: (entry, result) => {
          if (result.kind !== "success" || result.status !== 202) return false;
          return (
            store.advanceOutboxPushCursor("child", "owner", entry.id) !== null
          );
        },
      },
      transport: {
        send: async (operationId) => {
          sent.push(operationId!);
          return { status: 202, body: { accepted: true } };
        },
      },
      timer: {
        setTimeout: () => 1,
        clearTimeout: () => {},
      },
      timeoutMs: 1_000,
      retryDelay: () => 0,
    });
    outbox.start();
    await waitUntil(() => sent.length === 2);
    assert.deepEqual(sent, [receipt.entry_id, next.entry_id]);
    assert.equal(store.getOutboxPushCursor("child", "owner"), next.pos);
    outbox.stop();
  });

  it("retains a rejected receipt as a link fault", () => {
    const receipt = store.enqueueOutbox({
      remoteRole: "child",
      remoteHost: "owner",
      category: "receipt",
      data: {
        originalEntryId: randomUUID(),
        status: "delivered",
      },
    });
    assert.throws(
      () =>
        store.rejectOutboxHead(
          "child",
          "owner",
          receipt.entry_id,
          "authenticated_rejection",
        ),
      /receipt_rejected_link_fault/,
    );
    assert.equal(store.getOutboxPushCursor("child", "owner"), 0);
    assert.equal(store.getOutbox(receipt.entry_id)?.entry_id, receipt.entry_id);
  });

  it("assigns pos and prev by authenticated link direction", () => {
    const firstDelivery = createOutgoingDelivery(store, dir).deliveryId;
    const oppositeDelivery = createOutgoingDelivery(
      store,
      dir,
      "opposite-source",
      "opposite-target",
    ).deliveryId;
    const first = store.enqueueOutbox({
      id: "first",
      remoteRole: "parent",
      remoteHost: "same-name",
      category: "message",
      deliveryId: firstDelivery,
      data: { body: "one" },
    });
    store.createTask("report-source", dir, "auto", "mock", "report-session");
    const second = store.enqueueLinkReport({
      id: "second",
      deliveryId: "second-delivery",
      remoteRole: "parent",
      remoteHost: "same-name",
      sourceTaskId: "report-source",
      targetTaskId: "external-parent",
      sourceLabel: "Report source",
      body: "two",
    });
    const oppositeDirection = store.enqueueOutbox({
      id: "opposite",
      remoteRole: "child",
      remoteHost: "same-name",
      category: "message",
      deliveryId: oppositeDelivery,
      data: { body: "three" },
    });

    assert.equal(first.pos, 1);
    assert.equal(first.prev, 0);
    assert.equal(second.pos, 2);
    assert.equal(second.prev, first.pos);
    assert.deepEqual([oppositeDirection.pos, oppositeDirection.prev], [3, 0]);
    assert.deepEqual(
      store.listOutbox("parent", "same-name").map((row) => row.entry_id),
      ["first", "second"],
    );
  });

  it("stores message business state on the sender delivery, not the outbox row", () => {
    const { deliveryId } = createOutgoingDelivery(store, dir);
    const entry = store.enqueueOutbox({
      id: "original",
      remoteRole: "child",
      remoteHost: "owner",
      category: "message",
      deliveryId,
      data: { body: "work" },
    });
    assert.equal(entry.delivery_id, deliveryId);

    const delivered = applyReceipt(
      store,
      "child",
      "owner",
      entry.entry_id,
      "delivered",
    );
    const duplicate = applyReceipt(
      store,
      "child",
      "owner",
      entry.entry_id,
      "delivered",
    );
    const failed = applyReceipt(
      store,
      "child",
      "owner",
      entry.entry_id,
      "failed",
    );
    const lateDelivered = applyReceipt(
      store,
      "child",
      "owner",
      entry.entry_id,
      "delivered",
    );

    assert.deepEqual(delivered.deliveryStatusIds, [deliveryId]);
    assert.deepEqual(duplicate.deliveryStatusIds, []);
    assert.deepEqual(failed.deliveryStatusIds, [deliveryId]);
    assert.deepEqual(lateDelivered.deliveryStatusIds, []);
    assert.equal(store.getOutbox(entry.entry_id)?.delivery_id, deliveryId);
    assert.equal(store.getOutboxPushCursor("child", "owner"), entry.pos);
    assert.equal(store.getOutbox(entry.entry_id)?.delivery_id, deliveryId);
    assert.deepEqual(
      {
        status: store.getCollaborationDelivery(deliveryId)?.status,
        reason: store.getCollaborationDelivery(deliveryId)?.failure_reason,
      },
      { status: "failed", reason: "target_deleted" },
    );
  });

  it("stores report business state on its delivery with no target projection", () => {
    store.createTask("report-source", dir, "auto", "mock", "report-session");
    store.createTask(
      "external-parent",
      dir,
      "auto",
      "mock",
      "external-parent-session",
    );
    const entry = store.enqueueLinkReport({
      id: "report",
      deliveryId: "report-delivery",
      remoteRole: "child",
      remoteHost: "owner",
      sourceTaskId: "report-source",
      targetTaskId: "external-parent",
      sourceLabel: "Report source",
      body: "done",
    });
    assert.equal(entry.delivery_id, "report-delivery");
    assert.equal(
      store.getCollaborationDelivery("report-delivery")?.status,
      "queued",
    );
    assert.deepEqual(
      store
        .listCollaborationProjections("report")
        .map((projection) => projection.role),
      ["source"],
    );
    assert.equal(store.countQueuedDeliveries("external-parent"), 0);
    assert.deepEqual(store.claimQueuedDeliveries("external-parent"), []);
    const delivered = applyReceipt(
      store,
      "child",
      "owner",
      "report",
      "delivered",
    );
    assert.deepEqual(delivered.deliveryStatusIds, ["report-delivery"]);
    assert.equal(
      store.getCollaborationDelivery("report-delivery")?.status,
      "delivered",
    );
  });

  it("persists push op replay and conflict from the canonical envelope", () => {
    store.createExternalParentTask({
      id: "target",
      cwd: dir,
      source: "host",
      agentId: "mock",
      agentSessionId: "s-target",
      externalParentId: "source",
      remoteHost: "hub",
      title: "Target",
      creationAnchor: {},
    });
    const envelope = linkMessageEnvelope("source", "target");
    const first = store.applyLinkPushOperation({
      remoteRole: "parent",
      remoteHost: "hub",
      envelope,
    });
    const replay = store.applyLinkPushOperation({
      remoteRole: "parent",
      remoteHost: "hub",
      envelope,
    });
    assert.equal(first.drainTaskIds[0], "target");
    assert.deepEqual(replay, {
      drainTaskIds: [],
      deliveryStatusIds: [],
      outboxEntryIds: [],
      pushCursorPos: [],
      localResyncTaskIds: [],
    });
    assert.throws(
      () =>
        store.applyLinkPushOperation({
          remoteRole: "parent",
          remoteHost: "hub",
          envelope: {
            ...envelope,
            data: { ...envelope.data, body: "changed" },
          },
        }),
      /link_inbound_op_conflict/,
    );
    assert.throws(
      () =>
        store.applyLinkPushOperation({
          remoteRole: "parent",
          remoteHost: "hub",
          envelope: { ...envelope, category: "report" },
        }),
      /link_inbound_op_conflict/,
    );

    const report: LinkEnvelope = {
      id: randomUUID(),
      category: "report",
      data: envelope.data,
    };
    assert.equal(
      store.applyLinkPushOperation({
        remoteRole: "parent",
        remoteHost: "hub",
        envelope: report,
      }).drainTaskIds.length,
      1,
    );
    assert.equal(
      store.applyLinkPushOperation({
        remoteRole: "parent",
        remoteHost: "hub",
        envelope: report,
      }).drainTaskIds.length,
      0,
    );
    assert.throws(
      () =>
        store.applyLinkPushOperation({
          remoteRole: "parent",
          remoteHost: "hub",
          envelope: {
            ...report,
            data: { ...report.data, body: "changed report" },
          },
        }),
      /link_inbound_op_conflict/,
    );
  });

  it("advances feed progress with one precise apply and rolls it back", () => {
    const envelope = linkMessageEnvelope("source", "missing");
    store["db"].exec(`
      CREATE TRIGGER reject_feed_cursor
      BEFORE INSERT ON outbox_cursors
      BEGIN
        SELECT RAISE(ABORT, 'cursor_write_failed');
      END;
    `);
    assert.throws(
      () =>
        store.applyLinkFeedOperation({
          remoteRole: "child",
          remoteHost: "owner",
          expectedApplied: 0,
          nextApplied: 8,
          envelope,
        }),
      /cursor_write_failed/,
    );
    assert.equal(store.getOutboxCursor("child", "owner"), 0);
    assert.equal(store.getCollaborationMessage(envelope.id), undefined);
    assert.equal(store.getCollaborationDelivery(envelope.id), undefined);
    assert.equal(store.listOutbox("child", "owner").length, 0);
    store["db"].exec("DROP TRIGGER reject_feed_cursor");

    const applied = store.applyLinkFeedOperation({
      remoteRole: "child",
      remoteHost: "owner",
      expectedApplied: 0,
      nextApplied: 8,
      envelope,
    });
    assert.equal(applied.committed, true);
    assert.equal(applied.effects.outboxEntryIds.length, 1);
    assert.equal(store.getOutboxCursor("child", "owner"), 8);
    assert.equal(
      store.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner",
        expectedApplied: 0,
        nextApplied: 9,
        envelope,
      }).committed,
      false,
    );
  });

  it("rolls back a message receipt's delivery and handoff on a state-write failure", () => {
    const { deliveryId } = createOutgoingDelivery(store, dir);
    const entry = store.enqueueOutbox({
      id: randomUUID(),
      remoteRole: "child",
      remoteHost: "owner",
      category: "message",
      deliveryId,
      data: { body: "work" },
    });
    store["db"].exec(`
      CREATE TRIGGER reject_delivery_receipt
      BEFORE UPDATE ON deliveries
      BEGIN
        SELECT RAISE(ABORT, 'delivery_state_write_failed');
      END;
    `);
    assert.throws(
      () => applyReceipt(store, "child", "owner", entry.entry_id, "delivered"),
      /delivery_state_write_failed/,
    );
    assert.equal(store.getOutboxPushCursor("child", "owner"), 0);
    assert.equal(store.getCollaborationDelivery(deliveryId)?.status, "queued");
  });

  it("rolls back handoff when an outbox association has no delivery", () => {
    const deliveryId = createOutgoingDelivery(
      store,
      dir,
      "sql-source",
      "sql-target",
    ).deliveryId;
    const entry = store.enqueueOutbox({
      id: randomUUID(),
      remoteRole: "child",
      remoteHost: "owner",
      category: "message",
      deliveryId,
      data: { body: "work" },
    });
    store["db"].pragma("foreign_keys = OFF");
    store["db"].prepare("DELETE FROM deliveries WHERE id = ?").run(deliveryId);
    store["db"].pragma("foreign_keys = ON");
    assert.throws(
      () => applyReceipt(store, "child", "owner", entry.entry_id, "delivered"),
      /link_delivery_missing/,
    );
    assert.equal(store.getOutboxPushCursor("child", "owner"), 0);
  });
  it("writes inbound claim and rejection receipts atomically", () => {
    store.createTask("target", dir, "auto", "mock", "target-session");
    const { deliveryId } = enqueueInbound(store, "incoming");
    installReceiptRejectTrigger(store);
    assert.throws(
      () => store.claimQueuedDeliveries("target"),
      /receipt_write_failed/,
    );
    assert.equal(store.getCollaborationDelivery(deliveryId)?.status, "queued");
    store["db"].exec("DROP TRIGGER reject_link_receipt");

    store.claimQueuedDeliveries("target");
    installReceiptRejectTrigger(store);
    assert.throws(() => {
      store.failRejectedDeliveries([deliveryId], "acp_rejected");
    }, /receipt_write_failed/);
    assert.equal(
      store.getCollaborationDelivery(deliveryId)?.status,
      "delivered",
    );
    assert.equal(
      store.getCollaborationDelivery(deliveryId)?.delivered_at !== null,
      true,
    );
  });

  it("rolls back clear, delete, and archive with their rejected receipts", () => {
    const root = store.ensureRootTask(dir).id;
    for (const taskId of ["clear", "delete", "archive"]) {
      store.createTask(taskId, dir, "auto", "mock", `${taskId}-session`, root);
      enqueueInbound(store, taskId, taskId);
      installReceiptRejectTrigger(store);
      assert.throws(
        () =>
          taskId === "clear"
            ? store.failOutstandingDeliveriesForTaskClear(taskId)
            : taskId === "delete"
              ? store.deleteTask(taskId)
              : store.archiveTask(taskId),
        /receipt_write_failed/,
      );
      assert.ok(store.getTask(taskId));
      assert.equal(
        store.getCollaborationDelivery(`${taskId}-delivery`)?.status,
        "queued",
      );
      store["db"].exec("DROP TRIGGER reject_link_receipt");
    }
  });

  it("rolls back recovery failure and empty-task GC receipts", () => {
    const root = store.ensureRootTask(dir).id;
    for (const taskId of ["recovery", "gc"]) {
      store.createTask(taskId, dir, "auto", "mock", `${taskId}-session`, root);
      enqueueInbound(store, taskId, taskId);
      installReceiptRejectTrigger(store);
      assert.throws(() => {
        if (taskId === "recovery") {
          store.failQueuedDeliveries(taskId, "resume_failed");
        } else {
          store["db"]
            .prepare("UPDATE tasks SET created_at = 0 WHERE id = ?")
            .run(taskId);
          store.deleteEmptyTasks(1);
        }
      }, /receipt_write_failed/);
      assert.ok(store.getTask(taskId));
      assert.equal(
        store.getCollaborationDelivery(`${taskId}-delivery`)?.status,
        "queued",
      );
      store["db"].exec("DROP TRIGGER reject_link_receipt");
    }
  });

  it("keeps an offline outbound report sendable across archive", () => {
    const root = store.ensureRootTask(dir).id;
    store.createTask(
      "archive-parent",
      dir,
      "auto",
      "mock",
      "archive-parent-session",
      root,
    );
    store.createTask(
      "report-source",
      dir,
      "auto",
      "mock",
      "report-source-session",
      "archive-parent",
    );
    const entry = store.enqueueLinkReport({
      remoteRole: "child",
      remoteHost: "owner",
      sourceTaskId: "report-source",
      targetTaskId: "external-parent",
      sourceLabel: "Report",
      body: "done",
    });
    const deliveryId = entry.delivery_id;
    assert.ok(deliveryId);

    assert.equal(store.archiveTask("archive-parent")?.status, "archived");
    assert.equal(store.getCollaborationDelivery(deliveryId)?.status, "queued");
    assert.equal(store.getOutbox(entry.entry_id)?.entry_id, entry.entry_id);

    const effects = applyReceipt(
      store,
      "child",
      "owner",
      entry.entry_id,
      "delivered",
    );
    assert.deepEqual(effects.deliveryStatusIds, [deliveryId]);
    assert.equal(
      store.getCollaborationDelivery(deliveryId)?.status,
      "delivered",
    );
  });

  it("does not fail outbox-owned deliveries from local lifecycle cleanup", () => {
    const root = store.ensureRootTask(dir).id;
    store.createTask(
      "report-source",
      dir,
      "auto",
      "mock",
      "report-source-session",
      root,
    );
    for (const action of ["clear", "resume", "gc", "delete"] as const) {
      const taskId = `${action}-target`;
      store.createTask(taskId, dir, "auto", "mock", `${taskId}-session`, root);
      const delivery = store.createCollaborationMessage({
        id: `${action}-message`,
        deliveryId: `${action}-delivery`,
        sourceTaskId: "report-source",
        directTargetTaskId: taskId,
        sourceActor: "agent",
        body: "report",
      });
      store.enqueueOutbox({
        id: `${action}-entry`,
        remoteRole: "child",
        remoteHost: "owner",
        category: "report",
        deliveryId: delivery.delivery.id,
        data: { body: "report" },
      });

      if (action === "clear") {
        store.failOutstandingDeliveriesForTaskClear(taskId);
      } else if (action === "resume") {
        store.failQueuedDeliveries(taskId, "resume_failed");
      } else if (action === "gc") {
        store["db"]
          .prepare("UPDATE tasks SET created_at = 0 WHERE id = ?")
          .run(taskId);
        store.deleteEmptyTasks(1);
      } else {
        store.deleteTask(taskId);
      }
      assert.equal(
        store.getCollaborationDelivery(`${action}-delivery`)?.status,
        "queued",
      );
    }
  });

  it("does not cascade an outbox row or inbound association with deletion", () => {
    const root = store.ensureRootTask(dir).id;
    store.createTask("target", dir, "auto", "mock", "target-session", root);
    store.createTask("report-source", dir, "auto", "mock", "report-session");
    const outbound = store.enqueueLinkReport({
      id: "durable",
      remoteRole: "child",
      remoteHost: "owner",
      sourceTaskId: "report-source",
      targetTaskId: "external-parent",
      sourceLabel: "Report",
      body: "queued",
    });
    const { deliveryId } = enqueueInbound(store, "durable-inbound", "target");
    store.deleteTask("target");

    assert.equal(
      store.getOutbox(outbound.entry_id)?.entry_id,
      outbound.entry_id,
    );
    const delivery = store.getCollaborationDelivery(deliveryId);
    assert.ok(delivery);
    assert.equal(delivery.status, "failed");
    assert.equal(delivery.source_remote_host, "hub");
    assert.equal(delivery.source_entry_id, "durable-inbound-entry");
  });

  it("rejects dangling and category-mismatched outbox deliveries atomically", () => {
    const before = store.listOutbox("child", "owner", 0, 100).length;
    assert.throws(
      () =>
        store.enqueueOutbox({
          remoteRole: "child",
          remoteHost: "owner",
          category: "message",
          deliveryId: "missing",
          data: { body: "work" },
        }),
      /link_delivery_missing/,
    );
    assert.equal(store.listOutbox("child", "owner").length, before);
    const deliveryId = createOutgoingDelivery(store, dir).deliveryId;
    assert.throws(
      () =>
        store.enqueueOutbox({
          remoteRole: "child",
          remoteHost: "owner",
          category: "receipt",
          deliveryId,
          data: { originalEntryId: randomUUID(), status: "delivered" },
        } as never),
      /link_receipt_has_delivery/,
    );

    const firstDelivery = createOutgoingDelivery(
      store,
      dir,
      "rollback-source",
      "rollback-target",
    ).deliveryId;
    const first = store.enqueueOutbox({
      id: randomUUID(),
      remoteRole: "child",
      remoteHost: "rollback",
      category: "message",
      deliveryId: firstDelivery,
      data: { body: "first" },
    });

    const secondDelivery = createOutgoingDelivery(
      store,
      dir,
      "rollback-source",
      "rollback-target-2",
    ).deliveryId;
    store["db"].exec(`
      CREATE TRIGGER reject_second_outbox
      BEFORE INSERT ON outbox
      WHEN NEW.entry_id = 'blocked-entry'
      BEGIN
        SELECT RAISE(ABORT, 'outbox_insert_failed');
      END;
    `);
    assert.throws(
      () =>
        store.enqueueOutbox({
          id: "blocked-entry",
          remoteRole: "child",
          remoteHost: "rollback",
          category: "message",
          deliveryId: secondDelivery,
          data: { body: "second" },
        }),
      /outbox_insert_failed/,
    );
    const rows = store.listOutbox("child", "rollback");
    assert.deepEqual(
      rows.map((row) => [row.entry_id, row.pos, row.prev]),
      [[first.entry_id, first.pos, 0]],
    );
  });

  it("rejects attaching an inbound delivery as outbound", () => {
    store.createTask("target", dir, "auto", "mock", "target-session");
    const inbound = enqueueInbound(store, "inbound-only");
    assert.throws(
      () =>
        store.enqueueOutbox({
          remoteRole: "child",
          remoteHost: "owner",
          category: "message",
          deliveryId: inbound.deliveryId,
          data: { body: "wrong direction" },
        }),
      /link_inbound_delivery_cannot_be_outbound/,
    );
    assert.equal(store.listOutbox("child", "owner").length, 0);
  });

  it("enforces outbox delivery pairing with SQL FK and CHECK constraints", () => {
    const sqlDeliveryId = createOutgoingDelivery(
      store,
      dir,
      "sql-source",
      "sql-target",
    ).deliveryId;
    const insert = store["db"].prepare(
      `INSERT INTO outbox
         (pos, entry_id, remote_role, remote_host, prev, category,
          data_json, delivery_id, created_at)
       VALUES (?, ?, 'child', 'owner', 0, ?, '{}', ?, 1)`,
    );
    assert.throws(
      () => insert.run(10, "missing-fk", "message", "missing-delivery"),
      /FOREIGN KEY constraint failed/,
    );
    assert.throws(
      () => insert.run(11, "receipt-with-delivery", "receipt", sqlDeliveryId),
      /CHECK constraint failed/,
    );
    assert.throws(
      () => insert.run(12, "message-without-delivery", "message", null),
      /CHECK constraint failed/,
    );
    insert.run(13, "valid-reference", "message", sqlDeliveryId);
    assert.throws(() => {
      store["db"]
        .prepare("DELETE FROM deliveries WHERE id = ?")
        .run(sqlDeliveryId);
    }, /FOREIGN KEY constraint failed/);
  });

  it("syncs owner-side remote child renames over link relation fact (child_title): double offline rename delivers latest title, wrong peer / removed edge ignored, never deletes edge, null column falls back to creation title [behavior proof][regression guard]", () => {
    const ownerDir = mkdtempSync(join(tmpdir(), "webagent-title-owner-"));
    const hubDir = mkdtempSync(join(tmpdir(), "webagent-title-hub-"));
    const ownerStore = new Store(ownerDir);
    const hubStore = new Store(hubDir);
    try {
      ownerStore.ensureRootTask(ownerDir);
      const hubRoot = hubStore.ensureRootTask(hubDir);
      const parentId = hubRoot.id;
      const childId = "remote-child-title-1";

      ownerStore.createExternalParentTask({
        id: childId,
        cwd: ownerDir,
        source: "host",
        agentId: "mock",
        agentSessionId: `s-${childId}`,
        externalParentId: parentId,
        remoteHost: "hub",
        title: "Initial Title",
        creationAnchor: {
          kind: "task_created",
          taskId: childId,
          taskTitle: "Initial Title",
          agentId: "mock",
          cwd: ownerDir,
          model: null,
          thinking: null,
        },
      });
      hubStore.recordRemoteChild(
        parentId,
        childId,
        "owner",
        {
          data: {
            kind: "task_created",
            taskId: childId,
            taskTitle: "Initial Title",
            agentId: "mock",
            host: "owner",
            cwd: ownerDir,
            model: null,
            thinking: null,
          },
          fromRef: "user",
        },
        "Initial Title",
      );
      assert.equal(
        hubStore.getRemoteChildTitle(parentId, childId),
        "Initial Title",
      );

      // Same-machine rename on owner adds nothing to outbox.
      ownerStore.createTask(
        "owner-local-1",
        ownerDir,
        "auto",
        "mock",
        "s-owner-local-1",
        ownerStore.rootTaskId,
        { title: "Local Original" },
      );
      ownerStore.updateTaskTitle("owner-local-1", "Local Renamed");
      assert.equal(ownerStore.listOutbox("parent", "hub", 0).length, 0);

      // Rename R1 twice while hub link is down -> two ordered child_title relation facts queued.
      ownerStore.updateTaskTitle(childId, "First Rename");
      ownerStore.updateTaskTitle(childId, "Second Rename");
      const outbox = ownerStore.listOutbox("parent", "hub", 0);
      assert.equal(outbox.length, 2);
      assert.equal(outbox[0]?.category, "relation");
      assert.deepEqual(JSON.parse(outbox[0].data_json), {
        kind: "child_title",
        parentTaskId: parentId,
        childTaskId: childId,
        title: "First Rename",
      });
      assert.deepEqual(JSON.parse(outbox[1].data_json), {
        kind: "child_title",
        parentTaskId: parentId,
        childTaskId: childId,
        title: "Second Rename",
      });

      // Wrong peer applying child_title does not update title or remove edge.
      hubStore.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "other-peer",
        expectedApplied: 0,
        nextApplied: 1,
        envelope: {
          id: randomUUID(),
          category: "relation",
          data: {
            kind: "child_title",
            parentTaskId: parentId,
            childTaskId: childId,
            title: "Spoofed Title",
          },
        },
      });
      assert.equal(
        hubStore.getRemoteChildTitle(parentId, childId),
        "Initial Title",
      );

      // Reconnect: apply both ordered facts on hub -> hub shows latest title, edge intact!
      for (const row of outbox) {
        hubStore.applyLinkFeedOperation({
          remoteRole: "child",
          remoteHost: "owner",
          expectedApplied: row.pos - 1,
          nextApplied: row.pos,
          envelope: {
            id: row.entry_id,
            category: "relation",
            data: JSON.parse(row.data_json),
          },
        });
      }
      assert.equal(
        hubStore.getRemoteChildTitle(parentId, childId),
        "Second Rename",
      );
      assert.equal(
        hubStore.listRemoteChildren().length,
        1,
        "child_title must never remove the remote child edge",
      );

      // Existing DB with null remote_tasks.title falls back to creation record's taskTitle.
      hubStore["db"]
        .prepare(
          "UPDATE remote_tasks SET title = NULL WHERE remote_task_id = ?",
        )
        .run(childId);
      assert.equal(
        hubStore.getRemoteChildTitle(parentId, childId),
        "Initial Title",
        "null remote_tasks.title must fall back to creation record",
      );

      // Removed edge -> child_title is ignored cleanly.
      hubStore.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner",
        expectedApplied: 2,
        nextApplied: 3,
        envelope: {
          id: randomUUID(),
          category: "relation",
          data: {
            kind: "child_left",
            parentTaskId: parentId,
            childTaskId: childId,
            accountOpen: false,
          },
        },
      });
      assert.equal(hubStore.listRemoteChildren().length, 0);
      hubStore.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner",
        expectedApplied: 3,
        nextApplied: 4,
        envelope: {
          id: randomUUID(),
          category: "relation",
          data: {
            kind: "child_title",
            parentTaskId: parentId,
            childTaskId: childId,
            title: "After Edge Removed",
          },
        },
      });
      assert.equal(hubStore.listRemoteChildren().length, 0);
    } finally {
      hubStore.close();
      ownerStore.close();
      rmSync(ownerDir, { recursive: true, force: true });
      rmSync(hubDir, { recursive: true, force: true });
    }
  });
});

function createOutgoingDelivery(
  store: Store,
  dir: string,
  sourceId = "source",
  targetId = "outbox-target",
): { deliveryId: string } {
  if (!store.getTask(sourceId)) {
    store.createTask(sourceId, dir, "auto", "mock", `${sourceId}-session`);
  }
  if (!store.getTask(targetId)) {
    store.createTask(targetId, dir, "auto", "mock", `${targetId}-session`);
  }
  const created = store.createCollaborationMessage({
    id: randomUUID(),
    deliveryId: randomUUID(),
    sourceTaskId: sourceId,
    directTargetTaskId: targetId,
    sourceActor: "agent",
    body: "work",
  });
  return { deliveryId: created.delivery.id };
}

function enqueueInbound(
  store: Store,
  name: string,
  targetTaskId = "target",
): { deliveryId: string } {
  const deliveryId = `${name}-delivery`;
  store.enqueueTargetCollaboration({
    id: name,
    deliveryId,
    sourceTaskId: `${name}-source`,
    targetTaskId,
    body: "work",
    inbound: {
      remoteRole: "parent",
      remoteHost: "hub",
      entryId: `${name}-entry`,
      category: "message",
    },
  });
  return { deliveryId };
}

function linkMessageEnvelope(
  sourceTaskId: string,
  targetTaskId: string,
): Extract<LinkEnvelope, { category: "message" }> {
  return {
    id: randomUUID(),
    category: "message",
    data: {
      sourceTaskId,
      targetTaskId,
      sourceLabel: "Source",
      body: "work",
    },
  };
}

function applyReceipt(
  store: Store,
  remoteRole: "parent" | "child",
  remoteHost: string,
  entryId: string,
  status: "delivered" | "failed",
) {
  return store.applyLinkPushOperation({
    remoteRole,
    remoteHost,
    envelope: {
      id: randomUUID(),
      category: "receipt",
      data: {
        originalEntryId: entryId,
        ...(status === "failed"
          ? { status, failureReason: "target_deleted" }
          : { status }),
      },
    },
  });
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 1_000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("condition timed out");
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
  }
}

function installReceiptRejectTrigger(store: Store): void {
  store["db"].exec(`
    CREATE TRIGGER reject_link_receipt
    BEFORE INSERT ON outbox
    BEGIN
      SELECT RAISE(ABORT, 'receipt_write_failed');
    END;
  `);
}
