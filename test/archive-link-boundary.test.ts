import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ExecutionAuthority } from "../src/execution-authority.ts";
import { Store } from "../src/store/index.ts";
import { TaskStateManager } from "../src/task-state.ts";
import { SingleAgentEnvironment, TaskManager } from "../src/task/index.ts";

function makeTaskManager(store: Store, dir: string): TaskManager {
  return new TaskManager({
    store,
    defaultCwd: dir,
    dataDir: dir,
    state: new TaskStateManager(),
    authority: new ExecutionAuthority(),
    agents: new SingleAgentEnvironment("pi"),
  });
}

function createLocalTask(store: Store, dir: string, title: string): string {
  const id = randomUUID();
  store.createTask(id, dir, "auto", "pi", `session-${id}`, undefined, {
    title,
  });
  return id;
}

function seedExternalChild(
  store: Store,
  dir: string,
  opts: { childId: string; parentId: string; title: string },
): void {
  store.createExternalParentTask({
    id: opts.childId,
    cwd: dir,
    source: "agent",
    agentId: "pi",
    agentSessionId: `session-${opts.childId}`,
    externalParentId: opts.parentId,
    remoteHost: "hub",
    title: opts.title,
    creationAnchor: { kind: "task_created", title: "Task created", body: "" },
  });
}

describe("external archive link accounting", () => {
  it("archives through TaskManager and link with one parent notification in both account shapes [behavior proof]", async () => {
    const ownerDir = mkdtempSync(join(tmpdir(), "webagent-r5-owner-"));
    const hubDir = mkdtempSync(join(tmpdir(), "webagent-r5-hub-"));
    const owner = new Store(ownerDir);
    const hub = new Store(hubDir);
    owner.ensureRootTask(ownerDir);
    hub.ensureRootTask(hubDir);
    const ownerTasks = makeTaskManager(owner, ownerDir);
    try {
      for (const withQueuedMessage of [true, false]) {
        const parentId = createLocalTask(
          hub,
          hubDir,
          withQueuedMessage ? "Queued Parent" : "No Queue Parent",
        );
        const childId = randomUUID();
        seedExternalChild(owner, ownerDir, {
          childId,
          parentId,
          title: withQueuedMessage ? "Queued Child" : "Account Child",
        });
        hub.recordRemoteChild(parentId, childId, "owner");

        let parentDeliveryId: string | null = null;
        if (withQueuedMessage) {
          const outbound = hub.enqueueLinkMessage({
            remoteRole: "child",
            remoteHost: "owner",
            sourceTaskId: parentId,
            targetTaskId: childId,
            sourceLabel: "Parent",
            targetLabel: "Child",
            body: "queued before archive",
          });
          parentDeliveryId = outbound.delivery_id;
          owner.applyLinkPushOperation({
            remoteRole: "parent",
            remoteHost: "hub",
            envelope: {
              id: outbound.entry_id,
              category: "message",
              data: JSON.parse(outbound.data_json),
            },
          });
          const ownerDelivery = owner["db"]
            .prepare("SELECT id FROM deliveries WHERE source_entry_id = ?")
            .get(outbound.entry_id) as { id: string };
          assert.equal(
            owner.getCollaborationDelivery(ownerDelivery.id)?.status,
            "queued",
          );
        }

        (ownerTasks as any).obligations.arm(parentId, childId, "external");
        const beforeArchivePos =
          owner.listOutbox("parent", "hub", 0).at(-1)?.pos ?? 0;
        const archived = ownerTasks.archiveTask(childId);
        assert.equal(archived?.status, "archived");
        assert.equal(owner.getExternalParentLink(childId), undefined);
        assert.equal(
          ownerTasks.hasOpenObligation(parentId, childId),
          false,
          "TaskManager explicitly closes the account after commit",
        );

        const ownerRows = owner.listOutbox("parent", "hub", beforeArchivePos);
        const relation = ownerRows.find((row) => row.category === "relation");
        assert.ok(relation);
        assert.equal(
          (JSON.parse(relation.data_json) as { accountOpen: boolean })
            .accountOpen,
          !withQueuedMessage,
        );
        assert.equal(
          ownerRows.filter((row) => row.category === "receipt").length,
          withQueuedMessage ? 1 : 0,
        );

        let applied = hub.getOutboxCursor("child", "owner");
        for (const row of ownerRows) {
          const result = hub.applyLinkFeedOperation({
            remoteRole: "child",
            remoteHost: "owner",
            expectedApplied: applied,
            nextApplied: row.pos,
            envelope: {
              id: row.entry_id,
              category: row.category,
              data: JSON.parse(row.data_json),
            },
          });
          assert.equal(result.committed, true);
          applied = row.pos;
        }
        assert.equal(hub.getRemoteChild("owner", childId), undefined);
        if (parentDeliveryId) {
          const ownerDelivery = owner["db"]
            .prepare(
              "SELECT id FROM deliveries WHERE source_entry_id IS NOT NULL AND recipient_task_id = ?",
            )
            .get(childId) as { id: string };
          assert.equal(
            owner.getCollaborationDelivery(ownerDelivery.id)?.status,
            "failed",
          );
          assert.equal(
            owner.getCollaborationDelivery(ownerDelivery.id)?.failure_reason,
            "link_mismatch",
          );
          const delivery = hub.getCollaborationDelivery(parentDeliveryId);
          assert.ok(delivery);
          assert.equal(delivery.status, "failed");
          assert.equal(delivery.failure_reason, "link_mismatch");
        }
        const notices = hub
          .getEvents(parentId)
          .filter((event) => event.type === "task_outcome_notice");
        assert.equal(notices.length, 1);
      }
    } finally {
      ownerTasks.dispose();
      owner.close();
      hub.close();
      rmSync(ownerDir, { recursive: true, force: true });
      rmSync(hubDir, { recursive: true, force: true });
    }
  });
});
