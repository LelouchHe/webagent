import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.ts";
import { generateShareToken } from "../src/tokens.ts";

describe("shares store", () => {
  let tmpDir: string;
  let store: Store;
  const taskId = "sess-a";

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "webagent-shares-"));
    store = new Store(tmpDir);
    store.createTask(taskId, "/tmp", "auto", "test-agent");
  });

  afterEach(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("insertSharePreview creates a preview row (shared_at NULL)", () => {
    const tok = generateShareToken();
    const row = store.insertSharePreview({
      token: tok,
      taskId,
      snapshotSeq: 10,
    });
    assert.equal(row.token, tok);
    assert.equal(row.shared_at, null);
    assert.equal(row.share_snapshot_seq, 10);
  });

  it("writes created_at at millisecond precision from the caller", () => {
    // The schema default must not produce a seconds-aligned value; the writer
    // passes `Date.now()`. Wait out the first 20ms of a second so a
    // seconds-aligned default would land strictly below `before`.
    const secondStart = Math.floor(Date.now() / 1000) * 1000;
    while (Date.now() - secondStart < 20) {
      // spin into a usable window
    }
    const before = Date.now();
    const row = store.insertSharePreview({
      token: generateShareToken(),
      taskId,
      snapshotSeq: 1,
    });
    const after = Date.now();
    assert.ok(Number.isInteger(row.created_at));
    assert.ok(row.created_at <= after);
    if (Math.floor(before / 1000) === Math.floor(after / 1000)) {
      assert.ok(
        row.created_at >= before,
        `created_at ${row.created_at} looks seconds-aligned (before ${before})`,
      );
    }

    // The shares DDL no longer computes a default timestamp at all.
    const db = (
      store as unknown as {
        db: {
          prepare: (sql: string) => {
            get: () => { sql: string } | undefined;
          };
        };
      }
    ).db;
    const ddl = db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'shares'")
      .get()?.sql;
    assert.ok(ddl !== undefined);
    assert.ok(!ddl.includes("strftime"), ddl);
  });

  it("partial unique index: second preview insert throws", () => {
    store.insertSharePreview({
      token: generateShareToken(),
      taskId,
      snapshotSeq: 1,
    });
    assert.throws(
      () =>
        store.insertSharePreview({
          token: generateShareToken(),
          taskId,
          snapshotSeq: 2,
        }),
      /UNIQUE/,
    );
  });

  it("findActivePreviewByTask returns NULL when none, row when exists", () => {
    assert.equal(store.findActivePreviewByTask(taskId), undefined);
    const tok = generateShareToken();
    store.insertSharePreview({ token: tok, taskId, snapshotSeq: 5 });
    const found = store.findActivePreviewByTask(taskId);
    assert.ok(found);
    assert.equal(found.token, tok);
  });

  it("after activateShare, partial unique index allows a new preview", () => {
    const tok1 = generateShareToken();
    store.insertSharePreview({ token: tok1, taskId, snapshotSeq: 1 });
    assert.equal(store.activateShare(tok1), true);
    // Now can insert another preview
    const tok2 = generateShareToken();
    store.insertSharePreview({ token: tok2, taskId, snapshotSeq: 2 });
    assert.equal(store.findActivePreviewByTask(taskId)!.token, tok2);
  });

  it("activateShare is idempotent (returns false second time)", () => {
    const tok = generateShareToken();
    store.insertSharePreview({ token: tok, taskId, snapshotSeq: 1 });
    assert.equal(store.activateShare(tok), true);
    assert.equal(store.activateShare(tok), false);
  });

  it("activateShare with displayName/ownerLabel updates row", () => {
    const tok = generateShareToken();
    store.insertSharePreview({ token: tok, taskId, snapshotSeq: 1 });
    store.activateShare(tok, { displayName: "Alice", ownerLabel: "demo" });
    const row = store.getShareByToken(tok)!;
    assert.equal(row.display_name, "Alice");
    assert.equal(row.owner_label, "demo");
    assert.notEqual(row.shared_at, null);
  });

  it("revokeShare hard-deletes the row; second call is a no-op", () => {
    const tok = generateShareToken();
    store.insertSharePreview({ token: tok, taskId, snapshotSeq: 1 });
    store.activateShare(tok);
    assert.equal(store.revokeShare(tok), true);
    assert.equal(store.revokeShare(tok), false);
    assert.equal(store.getShareByToken(tok), undefined);
  });

  it("touchShareAccessed only writes once", () => {
    const tok = generateShareToken();
    store.insertSharePreview({ token: tok, taskId, snapshotSeq: 1 });
    store.activateShare(tok);
    assert.equal(store.touchShareAccessed(tok), true);
    assert.equal(store.touchShareAccessed(tok), false);
    assert.notEqual(store.getShareByToken(tok)!.last_accessed_at, null);
  });

  it("listOwnerShares excludes hard-deleted (revoked) shares and includes task title", () => {
    const t1 = generateShareToken();
    const t2 = generateShareToken();
    const t3 = generateShareToken();
    store.updateTaskTitle(taskId, "Demo title");
    store.insertSharePreview({ token: t1, taskId, snapshotSeq: 1 });
    store.activateShare(t1);
    store.createTask("sess-b", "/tmp", "auto", "test-agent");
    store.insertSharePreview({
      token: t2,
      taskId: "sess-b",
      snapshotSeq: 1,
    });

    store.activateShare(t2);
    store.revokeShare(t2);
    store.insertSharePreview({
      token: t3,
      taskId: "sess-b",
      snapshotSeq: 1,
    });
    const rows = store.listOwnerShares();
    assert.equal(rows.length, 2);
    const t1Row = rows.find((r) => r.token === t1)!;
    assert.equal(t1Row.task_title, "Demo title");
  });

  it("listOwnerShares returns every share globally", () => {
    const ownToken = generateShareToken();
    store.insertSharePreview({
      token: ownToken,
      taskId,
      snapshotSeq: 0,
    });

    const other = new Store(tmpDir);
    other.createTask(
      "other-task",
      "/tmp",
      "auto",
      "other-agent",
      "other-agent-id",
    );
    const otherToken = generateShareToken();
    other.insertSharePreview({
      token: otherToken,
      taskId: "other-task",
      snapshotSeq: 0,
    });

    // The share list is an operator read: execution binding is never a gate.
    const tokens = store.listOwnerShares().map((share) => share.token);
    assert.deepEqual(tokens.sort(), [ownToken, otherToken].sort());
    assert.deepEqual(
      other
        .listOwnerShares()
        .map((share) => share.token)
        .sort(),
      tokens.sort(),
    );
    other.close();
  });

  it("pruneStalePreviews removes previews older than 24h", () => {
    const tok = generateShareToken();
    store.insertSharePreview({ token: tok, taskId, snapshotSeq: 1 });
    // Simulate a 25h-old row by direct UPDATE
    const old = Date.now() - 25 * 60 * 60 * 1000;
    (
      store as unknown as {
        db: { prepare: (s: string) => { run: (...a: unknown[]) => void } };
      }
    ).db
      .prepare("UPDATE shares SET created_at = ? WHERE token = ?")
      .run(old, tok);
    assert.equal(store.pruneStalePreviews(), 1);
    assert.equal(store.getShareByToken(tok), undefined);
  });

  it("updateShareOwnerLabel patches only label, leaves revoked rows alone", () => {
    const t1 = generateShareToken();
    store.insertSharePreview({ token: t1, taskId, snapshotSeq: 1 });
    store.activateShare(t1);
    assert.equal(store.updateShareOwnerLabel(t1, "v1"), true);
    assert.equal(store.getShareByToken(t1)!.owner_label, "v1");
    store.revokeShare(t1);
    assert.equal(store.updateShareOwnerLabel(t1, "v2"), false);
  });

  describe("task lifecycle ↔ shares", () => {
    it("deleteTask with no shares hard-deletes task + events", () => {
      store.saveEvent(
        taskId,
        "user_message",
        { text: "hi" },
        { from_ref: "user" },
      );
      assert.equal(store.deleteTask(taskId).mode, "hard");
      assert.equal(store.getTask(taskId), undefined);
      assert.equal(store.getTaskIncludingDeleted(taskId), undefined);
      assert.equal(store.getEvents(taskId).length, 0);
      assert.equal(store.getCurrentExecutionBinding(taskId), undefined);
    });

    it("deleteTask with active share soft-deletes; events + viewer-side lookup keep working", () => {
      const tok = generateShareToken();
      store.saveEvent(
        taskId,
        "user_message",
        { text: "hi" },
        { from_ref: "user" },
      );
      store.insertSharePreview({ token: tok, taskId, snapshotSeq: 1 });
      store.activateShare(tok);

      assert.equal(store.deleteTask(taskId).mode, "soft");
      // Owner-facing lookup hides tombstone:
      assert.equal(store.getTask(taskId), undefined);
      // Only the (unbound) Root remains live.
      assert.deepEqual(
        store.listTasks().map((task) => task.id),
        [store.rootTaskId],
      );
      // Public viewer can still resolve task metadata:
      const tomb = store.getTaskIncludingDeleted(taskId)!;
      assert.notEqual(tomb, undefined);
      assert.notEqual(tomb.deleted_at, null);
      assert.equal(store.getEvents(taskId).length, 1);
      // The owner-side binding is retired and removed alongside the tombstone.
      assert.equal(store.getCurrentExecutionBinding(taskId), undefined);
      // Share row still live:
      assert.notEqual(store.getShareByToken(tok), undefined);
    });

    it("deleteTask drops preview shares but keeps published siblings", () => {
      const tPub = generateShareToken();
      const tPrev = generateShareToken();
      store.insertSharePreview({ token: tPub, taskId, snapshotSeq: 1 });
      store.activateShare(tPub);
      store.insertSharePreview({ token: tPrev, taskId, snapshotSeq: 2 });

      assert.equal(store.deleteTask(taskId).mode, "soft");
      assert.equal(store.getShareByToken(tPrev), undefined);
      assert.notEqual(store.getShareByToken(tPub), undefined);
    });

    it("reapTombstoneIfOrphaned hard-deletes once the last share is gone", () => {
      const t1 = generateShareToken();
      const t2 = generateShareToken();
      store.saveEvent(
        taskId,
        "user_message",
        { text: "hi" },
        { from_ref: "user" },
      );
      store.insertSharePreview({ token: t1, taskId, snapshotSeq: 1 });
      store.activateShare(t1);
      store.insertSharePreview({ token: t2, taskId, snapshotSeq: 2 });
      store.activateShare(t2);
      store.insertAttachment({
        id: "reaped-file",
        taskId,
        kind: "file",
        name: "reaped.txt",
        mime: "text/plain",
        size: 1,
        realpath: "/tmp/reaped.txt",
      });
      store.deleteTask(taskId);

      // First revoke: tombstone still has another share — reap is a no-op.
      store.revokeShare(t1);
      assert.equal(store.reapTombstoneIfOrphaned(taskId), false);
      assert.notEqual(store.getTaskIncludingDeleted(taskId), undefined);
      assert.equal(store.getEvents(taskId).length, 1);

      // Last revoke: reap finishes the hard-delete, cascading the rows that
      // hang off the task (attachments included).
      store.revokeShare(t2);
      assert.equal(store.reapTombstoneIfOrphaned(taskId), true);
      assert.equal(store.getTaskIncludingDeleted(taskId), undefined);
      assert.equal(store.getEvents(taskId).length, 0);
      assert.equal(store.getAttachment(taskId, "reaped-file"), undefined);

      // Repeating the reap is safe: the tombstone row is already gone.
      assert.equal(store.reapTombstoneIfOrphaned(taskId), false);
    });

    it("publishes the failed delivery mark after reaping the last share", () => {
      const sourceId = "share-source";
      store.createTask(sourceId, "/tmp", "auto", "test-agent");
      store.createCollaborationMessage({
        id: "reap-message",
        deliveryId: "reap-delivery",
        sourceTaskId: sourceId,
        directTargetTaskId: taskId,
        sourceActor: "user",
        body: "queued before the tombstone",
      });
      const changes: Array<{
        messageId: string;
        sourceTaskId: string;
        status: string;
      }> = [];
      store.onDeliveryStatusChanged((change) => {
        changes.push(change);
      });
      const token = generateShareToken();
      store.insertSharePreview({ token, taskId, snapshotSeq: 1 });
      store.activateShare(token);
      assert.equal(store.deleteTask(taskId).mode, "soft");
      assert.equal(
        store.getCollaborationDelivery("reap-delivery")?.status,
        "queued",
        "a soft delete keeps the delivery for the surviving share",
      );

      store.revokeShare(token);
      assert.equal(store.reapTombstoneIfOrphaned(taskId), true);
      const delivery = store.getCollaborationDelivery("reap-delivery");
      assert.equal(delivery?.status, "failed");
      assert.equal(delivery.failure_reason, "target_deleted");
      assert.deepEqual(changes, [
        {
          deliveryId: "reap-delivery",
          messageId: "reap-message",
          sourceTaskId: sourceId,
          recipientTaskId: taskId,
          status: "failed",
          deliveredAt: null,
          failureReason: "target_deleted",
          suppressFailureNotice: false,
          sourceRemoteRole: null,
        },
      ]);
    });

    it("rolls back the tombstone and receipt when reaping cannot publish a receipt", () => {
      const token = generateShareToken();
      store.insertSharePreview({ token, taskId, snapshotSeq: 1 });
      store.activateShare(token);
      store.enqueueTargetCollaboration({
        id: "reap-inbound",
        deliveryId: "reap-inbound-delivery",
        sourceTaskId: "external-parent",
        targetTaskId: taskId,
        body: "queued",
        inbound: {
          remoteRole: "parent",
          remoteHost: "hub",
          entryId: "reap-inbound-entry",
          category: "message",
        },
      });
      assert.equal(store.deleteTask(taskId).mode, "soft");
      store.revokeShare(token);
      store["db"].exec(`
        CREATE TRIGGER reject_reap_receipt
        BEFORE INSERT ON outbox
        BEGIN
          SELECT RAISE(ABORT, 'receipt_write_failed');
        END;
      `);

      assert.throws(
        () => store.reapTombstoneIfOrphaned(taskId),
        /receipt_write_failed/,
      );
      assert.ok(store.getTaskIncludingDeleted(taskId));
      assert.equal(
        store.getCollaborationDelivery("reap-inbound-delivery")?.status,
        "queued",
      );
      assert.equal(store.listOutbox("parent", "hub").length, 0);

      store["db"].exec("DROP TRIGGER reject_reap_receipt");
      assert.equal(store.reapTombstoneIfOrphaned(taskId), true);
      assert.equal(store.getTaskIncludingDeleted(taskId), undefined);
      assert.equal(
        store.getCollaborationDelivery("reap-inbound-delivery")?.status,
        "failed",
      );
    });

    it("reapTombstoneIfOrphaned is a no-op on a live (not-tombstoned) task", () => {
      const tok = generateShareToken();
      store.insertSharePreview({ token: tok, taskId, snapshotSeq: 1 });
      store.activateShare(tok);
      store.revokeShare(tok);
      assert.equal(store.reapTombstoneIfOrphaned(taskId), false);
      // Live task row untouched.
      assert.notEqual(store.getTask(taskId), undefined);
    });
  });
});

describe("owner_prefs store", () => {
  let tmpDir: string;
  let store: Store;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "webagent-prefs-"));
    store = new Store(tmpDir);
  });

  afterEach(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("getOwnerPref returns undefined for missing key", () => {
    assert.equal(store.getOwnerPref("missing"), undefined);
  });

  it("setOwnerPref writes and overwrites", () => {
    store.setOwnerPref("display_name", "Alice");
    assert.equal(store.getOwnerPref("display_name"), "Alice");
    store.setOwnerPref("display_name", "Bob");
    assert.equal(store.getOwnerPref("display_name"), "Bob");
  });
});
